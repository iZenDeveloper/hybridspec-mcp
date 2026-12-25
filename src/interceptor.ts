import { Classifier } from './classifier.js';
import { type Checkpoint, CheckpointStore } from './checkpoint.js';
import { type AuditLogger, type LogEntry, REDACTED, redact, redactValue } from './logger.js';
import type { Policy } from './policy.js';
import { type Completion, estimateTokens, ModelAnswerError, type ReviewRequest, type Router } from './router.js';
import type { Classification, DecisionKind, ToolCall, ToolOutcome } from './types.js';
import type { Workspace } from './workspace.js';

export interface InterceptorOptions {
  policy: Policy;
  workspace: Workspace;
  router: Router;
  logger: AuditLogger;
  /** What the user asked the agent to do. Helps the strong model judge whether a call belongs. */
  task?: string | undefined;
}

export interface CallContext {
  /** Whether the client can put a question to the user. */
  canAskHuman?: boolean;
  /** The user's answer, when this is the second pass of a call they were asked about. */
  humanAnswer?: 'approve' | 'reject';
}

export type Handled<T> =
  /** `notice` is for the agent: the call was changed, or a batch review found a problem. */
  | { kind: 'done'; result: T; notice?: string }
  | { kind: 'blocked'; message: string }
  | { kind: 'ask_human'; question: string };

type Execute<T> = (call: ToolCall) => Promise<{ result: T; outcome: ToolOutcome }>;

interface Decision {
  kind: 'approved' | 'modified' | 'rejected' | 'ask_human';
  by: LogEntry['decided_by'];
  reason: string;
  args?: Record<string, unknown>;
}

interface Tally {
  fast: number;
  strong: number;
  latency: number;
  lastModel: string | null;
}

export class Interceptor {
  private readonly o: InterceptorOptions;
  private readonly classifier: Classifier;
  readonly checkpoints: CheckpointStore | null;
  private readonly history: ReviewRequest['history'] = [];
  private step = 0;
  private contextTokens = 0;
  /** Tree the strong model last accepted; diffs sent for review start here. */
  private reviewedTree: string | null = null;
  private unverified: { summary: string; checkpoint: string }[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private tally: Tally = newTally();

  constructor(options: InterceptorOptions) {
    this.o = options;
    this.checkpoints = options.workspace.gitDir ? new CheckpointStore(options.workspace, [options.logger.path]) : null;
    const { router } = options;
    this.classifier = new Classifier(
      options.policy,
      options.workspace,
      router.has('fast')
        ? async (call, reasons) => {
            try {
              const answer = await router.classify({ ...call, args: redactValue(call.args) as ToolCall['args'] }, reasons);
              this.count('fast', answer.completion);
              return answer;
            } catch (e) {
              if (e instanceof ModelAnswerError) this.count('fast', e.completion);
              throw e;
            }
          }
        : undefined,
    );
  }

  /** Text the agent's own model carries on every turn, such as tool definitions. Only used for estimates. */
  addBaselineContext(text: string): void {
    this.contextTokens += estimateTokens(text);
  }

  async handle<T>(call: ToolCall, execute: Execute<T>, context: CallContext = {}): Promise<Handled<T>> {
    const quick = this.classifier.classifyByRules(call);
    if (quick.tier === 'SAFE_READ') {
      const started = performance.now();
      const done = await this.execute(call, execute);
      this.record(call, { ...quick, tier: 'SAFE_READ', source: 'rule' }, started, newTally(), { decision: 'executed', outcome: done.outcome });
      return finish(done);
    }
    // Everything else runs one at a time, so each checkpoint describes the state right before its call.
    const turn = this.queue.then(() => this.handleExclusive(call, execute, context));
    this.queue = turn.catch(() => {});
    return turn;
  }

  private async handleExclusive<T>(call: ToolCall, execute: Execute<T>, context: CallContext): Promise<Handled<T>> {
    const started = performance.now();
    const tally = (this.tally = newTally());
    // Classified again here: an earlier queued call may have changed package.json or the directory layout.
    let verdict = await this.classifier.classify(call);

    let checkpoint: Checkpoint | null = null;
    if (verdict.tier !== 'SAFE_READ' || verdict.source === 'fast_model') {
      try {
        checkpoint = (await this.checkpoints?.create(`${call.tool} ${describe(call)}`, verdict.writes)) ?? null;
        this.reviewedTree ??= checkpoint?.tree ?? null;
      } catch (e) {
        // A write that cannot be undone is not a reversible write.
        if (verdict.tier === 'REVERSIBLE_WRITE') {
          verdict = { ...verdict, tier: 'IRREVERSIBLE', source: 'fail_closed', reasons: [(e as Error).message, ...verdict.reasons] };
        }
      }
    }

    if (verdict.tier !== 'IRREVERSIBLE') {
      const done = await this.execute(call, execute);
      let notice: string | undefined;
      if (verdict.tier === 'REVERSIBLE_WRITE' && checkpoint) {
        this.unverified.push({ summary: `${call.tool} ${describe(call)}`, checkpoint: checkpoint.id });
        notice = await this.verifyBatch();
      }
      this.record(call, verdict, started, tally, { decision: 'executed', outcome: done.outcome, checkpoint });
      return finish(done, notice);
    }

    const decision = await this.escalate(call, verdict, checkpoint, context);
    const log = { checkpoint, reason: decision.reason, by: decision.by };
    if (decision.kind === 'ask_human') {
      this.record(call, verdict, started, tally, { ...log, decision: 'awaiting_human' });
      return { kind: 'ask_human', question: this.question(call, verdict, decision.reason) };
    }
    if (decision.kind === 'rejected') {
      this.record(call, verdict, started, tally, { ...log, decision: 'rejected' });
      const who = { strong_model: 'the reviewing model', human: 'the user', policy: 'policy' }[decision.by];
      return { kind: 'blocked', message: `Not executed: blocked by ${who}.\nWhy it needed approval: ${verdict.reasons.join('; ')}\nDecision: ${decision.reason}\nDo not retry this call unchanged or look for another way to get the same effect.` };
    }

    const approved = decision.args ? { ...call, args: decision.args } : call;
    // The reviewer has now seen everything up to this point.
    this.reviewedTree = checkpoint?.tree ?? this.reviewedTree;
    this.unverified = [];
    const done = await this.execute(approved, execute);
    this.record(approved, verdict, started, tally, { ...log, decision: decision.kind, outcome: done.outcome });
    return finish(done, decision.args ? `The reviewer changed this call before running it. It ran with: ${JSON.stringify(redactValue(decision.args))}\nReason: ${decision.reason}` : undefined);
  }

  private async escalate(call: ToolCall, verdict: Classification, checkpoint: Checkpoint | null, context: CallContext): Promise<Decision> {
    if (context.humanAnswer) {
      const approved = context.humanAnswer === 'approve';
      return { kind: approved ? 'approved' : 'rejected', by: 'human', reason: approved ? 'approved by the user' : 'the user declined' };
    }
    const { mode, human_fallback } = this.o.policy.escalation;
    let failure = 'policy requires human approval';
    if (mode === 'strong_model') {
      try {
        return await this.askStrongModel(call, verdict, checkpoint);
      } catch (e) {
        failure = `strong model review failed: ${(e as Error).message}`;
        if (!human_fallback) return { kind: 'rejected', by: 'policy', reason: failure };
      }
    }
    if (context.canAskHuman) return { kind: 'ask_human', by: 'policy', reason: failure };
    return { kind: 'rejected', by: 'policy', reason: `${failure}; and this client cannot ask the user` };
  }

  private async askStrongModel(call: ToolCall, verdict: Classification, checkpoint: Checkpoint | null): Promise<Decision> {
    const { router } = this.o;
    if (!router.has('strong')) throw new Error('STRONG_MODEL is not configured');
    try {
      const { review, completion } = await router.review({
        task: this.o.task,
        call: { ...call, args: redactValue(call.args) as ToolCall['args'] },
        reasons: verdict.reasons.map(redact),
        ...(await this.reviewContext(checkpoint?.tree ?? null)),
      });
      this.count('strong', completion);
      if (review.decision === 'approve') return { kind: 'approved', by: 'strong_model', reason: review.reason };
      if (review.decision === 'reject') return { kind: 'rejected', by: 'strong_model', reason: review.reason };
      const args = review.arguments!;
      if (JSON.stringify(args).includes(REDACTED)) throw new Error('the replacement call contains a redacted value');
      return { kind: 'modified', by: 'strong_model', reason: review.reason, args };
    } catch (e) {
      if (e instanceof ModelAnswerError) this.count('strong', e.completion);
      throw e;
    }
  }

  /** Optional periodic review of speculative writes, between escalations. */
  private async verifyBatch(): Promise<string | undefined> {
    const every = this.o.policy.batch_verify.every_n_writes;
    if (!every || this.unverified.length < every || !this.o.router.has('strong') || !this.checkpoints) return undefined;
    const batch = this.unverified;
    try {
      const now = await this.checkpoints.create('batch review');
      const { review, completion } = await this.o.router.reviewBatch({ task: this.o.task, ...(await this.reviewContext(now.tree)) });
      this.count('strong', completion);
      this.unverified = [];
      this.reviewedTree = now.tree;
      if (review.decision === 'approve') return undefined;
      return `A reviewer found a problem in the last ${batch.length} changes: ${review.reason}\nFix it before going on. The state before these changes is checkpoint ${batch[0]!.checkpoint}.`;
    } catch (e) {
      if (e instanceof ModelAnswerError) this.count('strong', e.completion);
      return undefined; // Still unverified, so the next review covers these writes.
    }
  }

  private async reviewContext(tree: string | null): Promise<Pick<ReviewRequest, 'history' | 'diff' | 'unverifiedWrites'>> {
    const { review_diff_chars: max, review_history_steps: steps } = this.o.policy.limits;
    let diff = '(no file changes since the last review)';
    if (!tree || !this.reviewedTree || !this.checkpoints) diff = '(unavailable: file changes could not be read)';
    else if (tree !== this.reviewedTree) {
      const full = redact(await this.checkpoints.diff(this.reviewedTree, tree));
      diff = full.length > max ? `${full.slice(0, max)}\n(truncated: ${full.length - max} more characters not shown)` : full;
    }
    return { history: this.history.slice(-steps), diff, unverifiedWrites: this.unverified.map((w) => w.summary) };
  }

  private question(call: ToolCall, verdict: Classification, why: string): string {
    const args = JSON.stringify(redactValue(call.args), null, 2);
    return `The agent wants to run "${call.tool}", which cannot be undone.\n\n${args.length > 2000 ? `${args.slice(0, 2000)}\n(cut: ${args.length - 2000} more characters)` : args}\n\nFlagged because: ${verdict.reasons.join('; ')}\nYou are asked because: ${why}`;
  }

  private async execute<T>(call: ToolCall, execute: Execute<T>): Promise<{ result?: T; outcome: ToolOutcome; thrown?: unknown }> {
    try {
      return await execute(call);
    } catch (thrown) {
      return { thrown, outcome: { text: (thrown as Error).message ?? String(thrown), isError: true } };
    }
  }

  private count(role: 'fast' | 'strong', c: Completion): void {
    this.tally[role] += c.usage.prompt + c.usage.completion;
    this.tally.latency += c.latencyMs;
    this.tally.lastModel = c.model;
  }

  private record(
    call: ToolCall,
    verdict: Classification,
    started: number,
    tally: Tally,
    d: { decision: DecisionKind; outcome?: ToolOutcome; checkpoint?: Checkpoint | null; reason?: string; by?: LogEntry['decided_by'] },
  ): void {
    const waiting = d.decision === 'awaiting_human';
    const callTokens = estimateTokens(call.tool + JSON.stringify(call.args));
    const baseline = waiting ? 0 : Math.min(this.contextTokens + callTokens, this.o.policy.limits.baseline_context_tokens);
    const summary = describe(call);
    const latency = performance.now() - started;
    if (!waiting) {
      this.contextTokens += callTokens + estimateTokens(d.outcome?.text ?? '');
      const outcome = d.decision === 'rejected' ? 'rejected, not run' : `${d.outcome?.isError ? 'error: ' : ''}${redact(d.outcome?.text ?? '').slice(0, 300)}`;
      this.history.push({ step: ++this.step, tool: call.tool, summary, tier: verdict.tier, outcome });
    }
    this.o.logger.append({
      timestamp: new Date().toISOString(),
      tool_name: call.tool,
      summary,
      tier: verdict.tier,
      tier_source: verdict.source,
      reasons: verdict.reasons.map(redact),
      model_used: tally.lastModel,
      escalated: verdict.tier === 'IRREVERSIBLE',
      decision: d.decision,
      decided_by: d.by ?? 'policy',
      decision_reason: d.reason ?? null,
      checkpoint: d.checkpoint?.id ?? null,
      tool_error: d.outcome?.isError ?? false,
      latency_ms: Math.round(latency),
      model_latency_ms: Math.round(tally.latency),
      fast_tokens: tally.fast,
      strong_tokens: tally.strong,
      est_baseline_strong_tokens: baseline,
      est_tokens_saved: baseline - tally.strong,
    });
  }
}

function finish<T>(done: { result?: T; thrown?: unknown }, notice?: string): Handled<T> {
  if ('thrown' in done) throw done.thrown;
  return { kind: 'done', result: done.result as T, ...(notice ? { notice } : {}) };
}

function newTally(): Tally {
  return { fast: 0, strong: 0, latency: 0, lastModel: null };
}

function describe(call: ToolCall): string {
  const values = redactValue(call.args) as Record<string, unknown>;
  const main = values['command'] ?? values['path'] ?? values['file_path'] ?? values['url'];
  const text = typeof main === 'string' ? main : JSON.stringify(values);
  return text.replaceAll(/\s+/g, ' ').slice(0, 200);
}
