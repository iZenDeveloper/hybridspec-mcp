import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DecisionKind, Tier } from './types.js';

export interface LogEntry {
  timestamp: string;
  tool_name: string;
  /** Redacted one-line description of the arguments. */
  summary: string;
  tier: Tier;
  tier_source: string;
  reasons: string[];
  /** Model the proxy consulted for this call, or null when rules were enough. */
  model_used: string | null;
  escalated: boolean;
  decision: DecisionKind;
  decided_by: 'policy' | 'strong_model' | 'human';
  decision_reason: string | null;
  checkpoint: string | null;
  tool_error: boolean;
  /** Whole call, including models and the tool itself. */
  latency_ms: number;
  model_latency_ms: number;
  fast_tokens: number;
  strong_tokens: number;
  /** Estimate: what one strong-model turn over the same context would have cost. */
  est_baseline_strong_tokens: number;
  est_tokens_saved: number;
}

export class AuditLogger {
  constructor(readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  append(entry: LogEntry): void {
    appendFileSync(this.path, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
  }
}

export function readLog(path: string): LogEntry[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').split('\n').flatMap((line) => {
    try {
      return line ? [JSON.parse(line) as LogEntry] : [];
    } catch {
      return []; // a line cut short by a crash
    }
  });
}

export interface Metrics {
  steps: number;
  byTier: Record<Tier, number>;
  offloaded: number;
  escalations: number;
  approved: number;
  modified: number;
  rejected: number;
  fastTokens: number;
  strongTokens: number;
  baselineTokens: number;
  reductionPct: number;
}

export function summarise(entries: LogEntry[]): Metrics {
  // A call waiting for a person is logged again once they answer; only its tokens count here.
  const steps = entries.filter((e) => e.decision !== 'awaiting_human');
  const count = (test: (e: LogEntry) => boolean): number => steps.filter(test).length;
  const sum = (key: 'fast_tokens' | 'strong_tokens' | 'est_baseline_strong_tokens'): number => entries.reduce((n, e) => n + e[key], 0);
  const strongTokens = sum('strong_tokens');
  const baselineTokens = sum('est_baseline_strong_tokens');
  return {
    steps: steps.length,
    byTier: {
      SAFE_READ: count((e) => e.tier === 'SAFE_READ'),
      REVERSIBLE_WRITE: count((e) => e.tier === 'REVERSIBLE_WRITE'),
      IRREVERSIBLE: count((e) => e.tier === 'IRREVERSIBLE'),
    },
    offloaded: count((e) => !e.escalated),
    escalations: count((e) => e.escalated),
    approved: count((e) => e.decision === 'approved'),
    modified: count((e) => e.decision === 'modified'),
    rejected: count((e) => e.decision === 'rejected'),
    fastTokens: sum('fast_tokens'),
    strongTokens,
    baselineTokens,
    reductionPct: baselineTokens ? (1 - strongTokens / baselineTokens) * 100 : 0,
  };
}

export const REDACTED = '[REDACTED]';

const SECRETS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(sk|pk|rk)[-_](live|test|proj|ant|or)?[-_]?[A-Za-z0-9_-]{16,}/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_\w{20,}|xox[abeoprs]-[\w-]{10,}|glpat-[\w-]{16,}|npm_[A-Za-z0-9]{30,})/g,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[\w-]{30,}/g,
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]*/g,
];

/** Removes common credential formats. Best effort: it cannot recognise every secret. */
export function redact(text: string): string {
  let out = text;
  for (const pattern of SECRETS) out = out.replace(pattern, REDACTED);
  return out
    .replace(/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, `$1 ${REDACTED}`)
    .replace(/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, `$1${REDACTED}@`)
    // A value counts as a secret if it is quoted or contains a digit; `token: string` in code is neither.
    .replace(/([\w-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[=:]\s*)(["'][^"'\s]{8,}["']|(?=[^\s"',;&]*\d)[^\s"',;&()]{8,})/gi, `$1${REDACTED}`);
}

const SECRET_KEY = /^(password|passwd|secret|token|authorization|cookie|private_?key|.*(api|access)[_-]?key|.*_(token|secret|password))$/i;

/** Redacts strings inside tool arguments, and whole values whose name says they are secret. */
export function redactValue(value: unknown, key = ''): unknown {
  if (typeof value === 'string') return SECRET_KEY.test(key) && value ? REDACTED : redact(value);
  if (Array.isArray(value)) return value.map((v) => redactValue(v, key));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactValue(v, k)]));
  return value;
}
