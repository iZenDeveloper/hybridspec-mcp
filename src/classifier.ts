import { existsSync, readFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { CommandRule, Policy } from './policy.js';
import { type Node, parseShell, shellQuote, ShellParseError, type SimpleCommand, type Word } from './shell.js';
import { type Classification, type RuleTier, type Tier, type ToolCall, worst } from './types.js';
import type { Workspace } from './workspace.js';

export interface Verdict {
  tier: RuleTier;
  reasons: string[];
  writes: string[];
}

export type AmbiguityResolver = (call: ToolCall, reasons: string[]) => Promise<{ tier: Tier; reason: string }>;

const MAX_NESTING = 8;
const TRUSTED_BIN = /^(\/usr)?(\/local)?\/s?bin$|^\/opt\/homebrew\/bin$/;
const PACKAGE_RUN = new Set(['run', 'run-script']);
const PACKAGE_LIFECYCLE = new Set(['test', 't', 'tst', 'start', 'stop', 'restart']);

/** Collects findings and keeps the most severe tier. */
class Findings {
  tier: RuleTier = 'SAFE_READ';
  readonly writes: string[] = [];
  private readonly notes: { tier: RuleTier; text: string }[] = [];

  add(tier: RuleTier, text: string): void {
    this.tier = worst(this.tier, tier);
    if (!this.notes.some((n) => n.text === text)) this.notes.push({ tier, text });
  }

  verdict(): Verdict {
    const reasons = this.notes.filter((n) => n.tier === this.tier).map((n) => n.text);
    return { tier: this.tier, reasons, writes: [...new Set(this.writes)] };
  }
}

interface ShellState {
  /** null once the working directory can no longer be predicted. */
  cwd: string | null;
  depth: number;
}

/**
 * Every directory a command might run in. After `cd sub` both the old and the new one stay possible,
 * because the cd may be skipped (`false && cd sub`), backgrounded, or part of a pipeline.
 */
type Directories = Set<string | null>;
const MAX_DIRECTORIES = 8;

export class Classifier {
  constructor(
    private readonly policy: Policy,
    private readonly workspace: Workspace,
    private readonly resolveAmbiguity?: AmbiguityResolver,
  ) {}

  async classify(call: ToolCall): Promise<Classification> {
    const { tier, reasons, writes } = this.classifyByRules(call);
    if (tier !== 'AMBIGUOUS') return { tier, reasons, writes, source: 'rule' };
    if (this.policy.ambiguous === 'escalate' || !this.resolveAmbiguity) {
      return { tier: 'IRREVERSIBLE', reasons: [...reasons, 'no rule covers this and no fast model may decide'], writes, source: 'fail_closed' };
    }
    try {
      const answer = await this.resolveAmbiguity(call, reasons);
      // The fast model cannot make a write reversible: that takes a repository to checkpoint.
      if (answer.tier === 'REVERSIBLE_WRITE' && !this.workspace.gitDir) {
        return { tier: 'IRREVERSIBLE', reasons: ['the workspace is not a git repository, so this write cannot be undone'], writes, source: 'fail_closed' };
      }
      return { tier: answer.tier, reasons: [`fast model: ${answer.reason}`, ...reasons], writes, source: 'fast_model' };
    } catch (e) {
      return { tier: 'IRREVERSIBLE', reasons: [...reasons, `fast model failed: ${(e as Error).message}`], writes, source: 'fail_closed' };
    }
  }

  /** The deterministic part. AMBIGUOUS means that no rule could decide. */
  classifyByRules(call: ToolCall): Verdict {
    const found = new Findings();
    this.classifyTool(call, found);
    if (found.tier === 'REVERSIBLE_WRITE' && !this.workspace.gitDir) {
      found.add('IRREVERSIBLE', 'the workspace is not a git repository, so this write cannot be undone');
    }
    return found.verdict();
  }

  private classifyTool(call: ToolCall, found: Findings): void {
    const name = normaliseToolName(call.tool);
    const rule = this.policy.tools.find((r) => r.match.test(name));
    switch (rule?.kind) {
      case 'shell':
        return this.classifyShellTool(call, found);
      case 'file_write':
        return this.classifyFileWrite(call, name, found);
      case 'patch':
        return this.classifyPatch(call, name, found);
      case 'http':
        return this.classifyHttp(call, name, found);
      case 'sql':
        return this.classifySql(call, name, found);
    }
    found.add(rule?.tier ?? 'AMBIGUOUS', rule ? `tool ${name}` : `no rule for tool ${name}`);
    if (call.annotations?.destructiveHint) found.add('IRREVERSIBLE', `the server marks ${name} as destructive`);
    const method = this.stringArg(call, 'http_method');
    if (method && !isReadMethod(method)) found.add('IRREVERSIBLE', `${name} with method ${method.toUpperCase()}`);
  }

  // ---- Structured tools

  private stringArg(call: ToolCall, kind: keyof Policy['argument_names']): string | undefined {
    for (const key of this.policy.argument_names[kind]) {
      const value = call.args[key];
      if (typeof value === 'string') return value;
    }
    return undefined;
  }

  private classifyFileWrite(call: ToolCall, name: string, found: Findings): void {
    const keys = new Set(this.policy.argument_names.path);
    const paths: string[] = [];
    let unreadable = false;
    const collect = (value: unknown, isPath: boolean): void => {
      if (typeof value === 'string') {
        if (isPath) paths.push(value);
      } else if (Array.isArray(value)) value.forEach((v) => collect(v, isPath));
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) collect(v, keys.has(k));
      } else if (isPath && value != null) unreadable = true;
    };
    collect(call.args, false);
    if (!paths.length || unreadable) return found.add('AMBIGUOUS', `${name}: cannot tell which file it writes`);
    found.add('REVERSIBLE_WRITE', `${name} inside the workspace`);
    for (const p of paths) this.checkWrite(p, this.workspace.root, found);
  }

  private classifyPatch(call: ToolCall, name: string, found: Findings): void {
    const patch = this.stringArg(call, 'patch');
    const paths = [...(patch ?? '').matchAll(/^(?:\*\*\* (?:Add File|Update File|Delete File|Move to): |--- |\+\+\+ |(?:rename|copy) (?:from|to) )([^\t\n]+)/gm)]
      .map((m) => m[1]!.trim().replace(/^"|"$/g, ''))
      .filter((p) => p !== '/dev/null')
      .map((p) => p.replace(/^[ab]\//, ''));
    const explicit = this.stringArg(call, 'path');
    if (explicit) paths.push(explicit);
    if (!paths.length) return found.add('AMBIGUOUS', `${name}: cannot tell which files the patch touches`);
    found.add('REVERSIBLE_WRITE', `${name} inside the workspace`);
    for (const p of paths) this.checkWrite(p, this.workspace.root, found);
  }

  private classifyHttp(call: ToolCall, name: string, found: Findings): void {
    const method = this.stringArg(call, 'http_method');
    const hasBody = this.policy.argument_names.http_body.some((k) => call.args[k] != null && call.args[k] !== '');
    if (method && !isReadMethod(method)) found.add('IRREVERSIBLE', `HTTP ${method.toUpperCase()}`);
    else if (hasBody) found.add('IRREVERSIBLE', `${name} sends a request body`);
    else found.add('SAFE_READ', `HTTP ${(method ?? 'GET').toUpperCase()}`);
  }

  private classifySql(call: ToolCall, name: string, found: Findings): void {
    const sql = this.stringArg(call, 'sql');
    if (sql === undefined) return found.add('AMBIGUOUS', `${name}: no SQL text found`);
    const { tier, reason } = classifySqlText(sql);
    found.add(tier, reason);
  }

  // ---- Shell

  private classifyShellTool(call: ToolCall, found: Findings): void {
    const names = this.policy.argument_names;
    const raw = names.command.map((k) => call.args[k]).find((v) => v != null);
    let source: string;
    if (typeof raw === 'string') source = raw;
    else if (Array.isArray(raw) && raw.length && raw.every((v) => typeof v === 'string')) {
      // An argv array is one command; a `commands` array is a list of command lines.
      source = call.args['commands'] === raw ? raw.join('\n') : raw.map(shellQuote).join(' ');
    } else return found.add('AMBIGUOUS', 'cannot find the command to run');

    const extra = call.args['args'];
    if (Array.isArray(extra)) source += extra.map((a) => ` ${shellQuote(String(a))}`).join('');
    else if (typeof extra === 'string') source += ` ${extra}`;
    else if (extra != null) return found.add('AMBIGUOUS', 'cannot read the command arguments');

    const env = call.args['env'];
    if (env && typeof env === 'object') for (const key of Object.keys(env)) this.checkEnv(key, found);

    const cwd = this.stringArg(call, 'cwd');
    this.classifyShell(source, new Set([cwd ? resolve(this.workspace.root, cwd) : this.workspace.root]), 0, found);
  }

  private classifyShell(source: string, dirs: Directories, depth: number, found: Findings): void {
    if (depth > MAX_NESTING) return found.add('IRREVERSIBLE', 'commands nested too deeply');
    let nodes: Node[];
    try {
      nodes = parseShell(source);
    } catch (e) {
      if (!(e instanceof ShellParseError)) throw e;
      return found.add('IRREVERSIBLE', `shell syntax this proxy does not analyse: ${e.message}`);
    }
    this.walk(nodes, dirs, depth, found);
  }

  private walk(nodes: Node[], dirs: Directories, depth: number, found: Findings): void {
    for (const node of nodes) {
      if (node.kind === 'scope') {
        this.walk(node.body, new Set(dirs), depth, found);
        continue;
      }
      for (const cwd of [...dirs]) {
        const state: ShellState = { cwd, depth };
        this.classifySimple(node.command, state, found);
        dirs.add(state.cwd);
      }
      if (dirs.size > MAX_DIRECTORIES) {
        dirs.clear();
        dirs.add(null);
      }
    }
  }

  private classifySimple(cmd: SimpleCommand, state: ShellState, found: Findings): void {
    for (const a of cmd.assignments) this.checkEnv(a.name, found);
    for (const r of cmd.redirects) {
      if (r.op === '<<' || r.op === '<<<') continue;
      if ((r.op === '>&' || r.op === '<&') && /^(\d+-?|-)$/.test(r.target.text)) continue;
      if (r.op === '<' || r.op === '<&') {
        if (r.target.dynamic || /^\/dev\/(tcp|udp)\//.test(r.target.text)) {
          found.add(r.target.dynamic ? 'AMBIGUOUS' : 'IRREVERSIBLE', `reads from ${r.target.text}`);
        }
        continue;
      }
      if (isSink(r.target)) continue;
      found.add('REVERSIBLE_WRITE', `redirects output to ${r.target.text}`);
      this.checkWriteWord(r.target, state, found);
    }
    if (cmd.words.length) this.classifyWords(cmd.words, state, found);
  }

  private classifyWords(words: Word[], state: ShellState, found: Findings): void {
    const [head, ...args] = words as [Word, ...Word[]];
    if (head.dynamic) return found.add('IRREVERSIBLE', `the command name is only known at run time: ${head.text}`);
    let name = head.text;
    if (name.includes('/')) {
      const dir = dirname(name);
      if (!TRUSTED_BIN.test(dir) && !this.isLocalBin(name, state)) return found.add('AMBIGUOUS', `runs a program file: ${name}`);
      name = basename(name);
    }
    const rule = lookup(this.policy.shell.commands, name);
    if (!rule) {
      // Case-insensitive file systems run `RM` as `rm`.
      const folded = lookup(this.policy.shell.commands, name.toLowerCase());
      return found.add(folded?.tier === 'IRREVERSIBLE' ? 'IRREVERSIBLE' : 'AMBIGUOUS', `no rule for command ${name}`);
    }
    this.applyRule(name, rule, args, state, found);
  }

  private applyRule(name: string, rule: CommandRule, args: Word[], state: ShellState, found: Findings): void {
    switch (rule.special) {
      case 'cd':
        return this.changeDirectory(args, state, found);
      case 'shell':
        return this.classifyShellInvocation(name, args, state, found);
      case 'eval':
        return this.classifyJoined(name, args, state, found);
      case 'find':
        return this.classifyFind(args, state, found);
      case 'interpreter':
        return this.classifyInterpreter(name, args, state, found);
      case 'package_manager':
        return this.classifyPackageManager(name, rule, args, state, found);
      case 'wrapper':
      case 'env':
      case 'xargs':
      case 'npx':
        return this.classifyWrapper(name, rule, args, state, found);
    }
    if (rule.subcommands) {
      const lead = this.leadingFlags(name, rule, args, state, found);
      if (!lead) return;
      const sub = args[lead.index];
      if (sub?.dynamic) return found.add('IRREVERSIBLE', `the ${name} subcommand is only known at run time`);
      const subRule = lookup(rule.subcommands, sub?.text ?? '');
      if (subRule) return this.applyRule(`${name} ${sub?.text ?? ''}`.trim(), subRule, args.slice(lead.index + 1), { ...state, cwd: lead.cwd }, found);
      if (!sub && lead.index > 0) return found.add('SAFE_READ', name);
      if (rule.tier === 'AMBIGUOUS' || rule.tier === 'IRREVERSIBLE') return found.add(rule.tier, `${rule.tier === 'AMBIGUOUS' ? 'no rule for ' : ''}${name} ${sub?.text ?? ''}`.trim());
    }
    this.applyArguments(name, rule, args, state, found);
  }

  /** Reads the flags before a subcommand or wrapped command. Returns null when a flag settled the matter. */
  private leadingFlags(name: string, rule: CommandRule, args: Word[], state: ShellState, found: Findings): { index: number; cwd: string | null } | null {
    let { cwd } = state;
    let i = 0;
    for (; i < args.length; i++) {
      const arg = args[i]!;
      if (arg.text === '--' && !arg.dynamic) {
        i++;
        break;
      }
      if (!arg.text.startsWith('-') || arg.text === '-') break;
      for (const flag of splitFlags(arg.text, [...rule.value_flags, ...rule.cwd_flags])) {
        const tier = raisedTier(rule, flag.name);
        if (tier === 'IRREVERSIBLE' || arg.dynamic) {
          found.add('IRREVERSIBLE', `${name} ${arg.text}`);
          return null;
        }
        if (flag.wholeWord && !tier) continue;
        const takesValue = rule.value_flags.includes(flag.name) || rule.cwd_flags.includes(flag.name);
        if (tier || (!takesValue && !rule.allow_flags?.includes(flag.name))) {
          found.add('AMBIGUOUS', `${name} ${arg.text}`);
          return null;
        }
        if (!takesValue) continue;
        const value = flag.value === undefined ? args[++i] : { text: flag.value, dynamic: false, splits: false };
        if (rule.cwd_flags.includes(flag.name)) cwd = value && !value.dynamic ? this.nextDirectory(value.text, cwd) : null;
      }
    }
    return { index: i, cwd };
  }

  private applyArguments(name: string, rule: CommandRule, args: Word[], state: ShellState, found: Findings): void {
    let tier = rule.tier;
    const why = new Set<string>();
    const raise = (t: RuleTier, text: string): void => {
      if (worst(t, tier) !== tier) why.clear();
      if (worst(t, tier) === t) why.add(text);
      tier = worst(tier, t);
    };
    const positional: Word[] = [];
    const scripts: Word[] = [];
    const outputs: Word[] = [];
    const seen = new Set<string>();
    const valueFlags = [...rule.value_flags, ...rule.write_flags, ...rule.script_flags, ...rule.cwd_flags];
    let flagsDone = false;

    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg.dynamic && rule.dynamic_args !== 'allow') {
        const couldBeFlag = arg.splits ? !(rule.writes === 'scope' && isGlobOnly(arg.text)) : couldExpandToFlag(arg.text);
        if (rule.dynamic_args === 'escalate' || (couldBeFlag && !flagsDone) || (arg.splits && couldBeFlag)) {
          raise('IRREVERSIBLE', `${name}: an argument is only known at run time: ${arg.text}`);
          continue;
        }
      }
      if (rule.deny_args?.test(arg.text)) raise('IRREVERSIBLE', `${name} ${arg.text}`);
      if (!flagsDone && arg.text === '--') {
        flagsDone = true;
        continue;
      }
      if (flagsDone || !arg.text.startsWith('-') || arg.text === '-') {
        positional.push(arg);
        continue;
      }
      for (const flag of splitFlags(arg.text, valueFlags)) {
        seen.add(flag.name);
        const raised = raisedTier(rule, flag.name);
        if (raised) raise(raised, `${name} ${flag.name}`);
        const takesValue = valueFlags.includes(flag.name);
        if (!flag.wholeWord && !raised && !takesValue && rule.allow_flags && !rule.allow_flags.includes(flag.name)) {
          raise('AMBIGUOUS', `${name} ${flag.name}: flag not covered by the policy`);
        }
        if (!takesValue) continue;
        const value = flag.value === undefined ? args[++i] : { ...arg, text: flag.value };
        if (!value) continue;
        if (rule.dynamic_args === 'escalate' ? value.dynamic : value.splits && rule.dynamic_args !== 'allow') raise('IRREVERSIBLE', `${name} ${flag.name}: value is only known at run time`);
        if (rule.deny_args?.test(value.text)) raise('IRREVERSIBLE', `${name} ${flag.name} ${value.text}`);
        if (rule.script_flags.includes(flag.name)) scripts.push(value);
        if (rule.write_flags.includes(flag.name) && value.text !== '-' && !isSink(value)) outputs.push(value);
      }
    }

    const files = [...positional];
    if (rule.script_pattern) {
      if (!scripts.length && files.length) scripts.push(files.shift()!);
      for (const s of scripts) {
        if (s.dynamic || !rule.script_pattern.test(s.text)) raise('AMBIGUOUS', `${name}: cannot vouch for ${JSON.stringify(s.text)}`);
      }
    } else if (rule.writes === 'rest') files.shift();

    if (rule.args_pattern) {
      for (const p of positional) {
        if (p.dynamic || !rule.args_pattern.test(p.text)) raise('AMBIGUOUS', `${name}: argument not covered by the policy: ${p.text}`);
      }
    }
    if (rule.args_tier && positional.length) raise(rule.args_tier, `${name} ${positional[0]!.text}`);
    if (rule.require_flags.length && !rule.require_flags.some((f) => seen.has(f))) raise('IRREVERSIBLE', `${name} changes settings`);
    if (outputs.length) raise('REVERSIBLE_WRITE', `${name} writes ${outputs[0]!.text}`);

    if (!why.size) why.add(name);
    for (const text of why) found.add(tier, text);

    for (const o of outputs) this.checkWriteWord(o, state, found);
    // Ambiguous commands are checked too: the fast model must not wave through a write outside the workspace.
    if (tier === 'SAFE_READ' || tier === 'IRREVERSIBLE') return;
    // The checkpoint covers the workspace, so the command has to run there.
    if (state.cwd === null) return found.add('IRREVERSIBLE', `${name} runs in a directory that cannot be determined`);
    if (!this.workspace.contains(state.cwd)) return found.add('IRREVERSIBLE', `${name} runs outside the workspace`);
    this.checkTargets(name, rule, files, state, found);
  }

  private checkTargets(name: string, rule: CommandRule, files: Word[], state: ShellState, found: Findings): void {
    if (rule.writes === 'none' || !files.length) return;
    if (rule.writes === 'scope') {
      for (const f of files) {
        const fixed = isGlobOnly(f.text) ? f.text.replace(/[^/]*[*?[{].*$/s, '') || '.' : f.text;
        this.checkWriteWord({ ...f, text: fixed, dynamic: f.dynamic && !isGlobOnly(f.text) }, state, found);
      }
      return;
    }
    const moves = name.endsWith('mv');
    const last = files.at(-1)!;
    if (rule.writes === 'last' || moves) {
      // `cp a.txt dir` writes dir/a.txt.
      if (!last.dynamic && state.cwd !== null && this.workspace.isDirectory(last.text, state.cwd)) {
        for (const f of files.slice(0, -1)) {
          this.checkWriteWord({ ...f, text: join(last.text, basename(f.text)) }, state, found);
        }
        this.checkWriteWord(last, state, found, false);
        if (moves) for (const f of files.slice(0, -1)) this.checkWriteWord(f, state, found);
        return;
      }
      if (!moves) return this.checkWriteWord(last, state, found);
    }
    for (const f of files) {
      const existingDir = !moves && !f.dynamic && state.cwd !== null && this.workspace.isDirectory(f.text, state.cwd);
      this.checkWriteWord(f, state, found, !existingDir);
    }
  }

  private checkWriteWord(word: Word, state: ShellState, found: Findings, record = true): void {
    if (word.dynamic) return found.add('IRREVERSIBLE', `the file it writes is only known at run time: ${word.text}`);
    if (state.cwd === null && !/^[/~]/.test(word.text)) {
      return found.add('IRREVERSIBLE', `writes ${word.text} in a directory that cannot be determined`);
    }
    this.checkWrite(word.text, state.cwd ?? this.workspace.root, found, record);
  }

  private checkWrite(path: string, cwd: string, found: Findings, record = true): void {
    const check = this.workspace.checkWrite(path, cwd);
    if (!check.ok) found.add('IRREVERSIBLE', check.reason);
    else if (record) found.writes.push(check.path);
  }

  private checkEnv(name: string, found: Findings): void {
    const { env_deny, env_allow } = this.policy.shell;
    if (env_deny.some((r) => r.test(name))) found.add('IRREVERSIBLE', `sets ${name}, which can change what runs`);
    else if (!env_allow.some((r) => r.test(name))) found.add('AMBIGUOUS', `sets ${name}`);
  }

  // ---- Commands with their own semantics

  private nextDirectory(target: string, cwd: string | null): string | null {
    if (cwd === null && !target.startsWith('/')) return null;
    if (target === '-' || target.startsWith('~') || target === '') return null;
    // If the directory is missing, cd fails and later commands run somewhere else.
    return this.workspace.isDirectory(target, cwd ?? '/') ? resolve(cwd ?? '/', target) : null;
  }

  private changeDirectory(args: Word[], state: ShellState, found: Findings): void {
    found.add('SAFE_READ', 'cd');
    const target = args.find((a) => a.text !== '--');
    state.cwd = !target || target.dynamic || args.length > 2 ? null : this.nextDirectory(target.text, state.cwd);
  }

  private classifyShellInvocation(name: string, args: Word[], state: ShellState, found: Findings): void {
    const flag = args.findIndex((a) => /^-[a-z]*c[a-z]*$/.test(a.text) && !a.dynamic);
    const before = flag === -1 ? args : args.slice(0, flag);
    if (before.some((a) => a.dynamic)) return found.add('IRREVERSIBLE', `${name}: arguments are only known at run time`);
    if (flag === -1) {
      if (args.length === 1 && args[0]!.text === '--version') return found.add('SAFE_READ', `${name} --version`);
      const file = args.find((a) => !a.text.startsWith('-'));
      if (!file || args.some((a) => /^-[a-z]*s/.test(a.text))) return found.add('IRREVERSIBLE', `${name} runs whatever it reads from its input`);
      return found.add('AMBIGUOUS', `${name} runs a script file: ${file.text}`);
    }
    if (before.length || !/^-[celux]+$/.test(args[flag]!.text)) return found.add('IRREVERSIBLE', `${name} with options this proxy does not analyse`);
    const script = args[flag + 1];
    if (!script) return found.add('IRREVERSIBLE', `${name} -c without a command`);
    if (script.dynamic) return found.add('IRREVERSIBLE', `${name} -c runs text only known at run time`);
    this.classifyShell(script.text, new Set([state.cwd]), state.depth + 1, found);
  }

  private classifyJoined(name: string, args: Word[], state: ShellState, found: Findings): void {
    if (args.some((a) => a.dynamic)) return found.add('IRREVERSIBLE', `${name} runs text only known at run time`);
    // eval runs in the current shell, so a `cd` inside it carries over.
    const dirs: Directories = new Set([state.cwd]);
    this.classifyShell(args.map((a) => a.text).join(' '), dirs, state.depth + 1, found);
    if (dirs.size > 1) state.cwd = null;
  }

  private classifyFind(args: Word[], state: ShellState, found: Findings): void {
    found.add('SAFE_READ', 'find');
    for (let i = 0; i < args.length; i++) {
      const arg = args[i]!;
      if (arg.dynamic && (arg.splits || couldExpandToFlag(arg.text))) {
        found.add('IRREVERSIBLE', `find: an argument is only known at run time: ${arg.text}`);
      } else if (/^-(delete|fprint0?|fprintf|fls)$/.test(arg.text)) found.add('IRREVERSIBLE', `find ${arg.text}`);
      else if (/^-(exec|execdir|ok|okdir)$/.test(arg.text)) {
        const inner: Word[] = [];
        for (i++; i < args.length; i++) {
          const a = args[i]!;
          if (a.text === ';' || (a.text === '+' && inner.at(-1)?.text === '{}')) break;
          inner.push(a.text.includes('{}') ? { text: a.text, dynamic: true, splits: false } : a);
        }
        if (!inner.length) found.add('IRREVERSIBLE', `find ${arg.text} without a command`);
        else this.classifyWords(inner, { cwd: arg.text.endsWith('dir') ? null : state.cwd, depth: state.depth + 1 }, found);
      }
    }
  }

  private classifyInterpreter(name: string, args: Word[], state: ShellState, found: Findings): void {
    if (!args.length || args[0]!.text === '-') return found.add('IRREVERSIBLE', `${name} runs whatever it reads from its input`);
    if (args.length === 1 && /^(--version|-V|-v)$/.test(args[0]!.text)) return found.add('SAFE_READ', `${name} ${args[0]!.text}`);
    if (args[0]!.text === '-m' && name.startsWith('python') && args[1] && !args[1].dynamic && lookup(this.policy.shell.commands, args[1].text)) {
      return this.classifyWords(args.slice(1), state, found);
    }
    if (name === 'node' && args[0]!.text === '--test' && args.every((a) => !a.dynamic && (!a.text.startsWith('-') || /^--test(-(name-pattern|only|reporter|concurrency))?(=|$)/.test(a.text)))) {
      return found.add('REVERSIBLE_WRITE', 'node --test');
    }
    found.add('AMBIGUOUS', `${name} runs code: ${args.map((a) => a.text).join(' ').slice(0, 80)}`);
  }

  private classifyWrapper(name: string, rule: CommandRule, args: Word[], state: ShellState, found: Findings): void {
    const lead = this.leadingFlags(name, rule, args, state, found);
    if (!lead) {
      // An unknown flag can hide which command runs, as in `env -S "rm x"`.
      if (rule.special !== 'npx') found.add('IRREVERSIBLE', `${name} with options this proxy does not analyse`);
      return;
    }
    let rest = args.slice(lead.index);
    if (name === 'command' && args.some((a, i) => i < lead.index && /^-[vV]+$/.test(a.text))) return found.add('SAFE_READ', 'command -v');
    if (rule.special === 'env') {
      while (rest.length) {
        const assignment = /^([A-Za-z_]\w*)(=|$)/.exec(rest[0]!.text);
        if (!assignment || (assignment[2] === '' && name !== 'export')) break;
        this.checkEnv(assignment[1]!, found);
        rest = rest.slice(1);
      }
      if (name === 'export' && rest.length) return found.add('IRREVERSIBLE', `export ${rest[0]!.text}`);
    }
    rest = rest.slice(rule.skip_args);
    if (rule.special === 'npx') {
      const bin = rest[0];
      if (!bin || bin.dynamic || !this.findUp(join('node_modules', '.bin', bin.text), state.cwd)) {
        return found.add('AMBIGUOUS', `${name} may download and run ${bin?.text ?? 'a package'}`);
      }
    }
    if (rule.special === 'xargs') {
      // xargs appends words read from its input; they can be anything, including flags.
      if (!rest.length) return found.add('SAFE_READ', name);
      rest = [...rest, { text: '$(stdin)', dynamic: true, splits: true }];
      if (args.some((a) => /^-I/.test(a.text))) rest = rest.map((w) => ({ text: w.text, dynamic: true, splits: true }));
      if (rest[0]!.dynamic && !args[lead.index]!.dynamic) rest[0] = args[lead.index]!;
    }
    if (!rest.length) return found.add('SAFE_READ', name);
    this.classifyWords(rest, { cwd: state.cwd, depth: state.depth + 1 }, found);
  }

  private classifyPackageManager(name: string, rule: CommandRule, args: Word[], state: ShellState, found: Findings): void {
    const [sub, ...rest] = args;
    if (!sub) return found.add('AMBIGUOUS', name);
    if (sub.dynamic) return found.add('IRREVERSIBLE', `the ${name} subcommand is only known at run time`);
    if (args.length === 1 && /^(--version|-v)$/.test(sub.text)) return found.add('SAFE_READ', `${name} ${sub.text}`);
    const subRule = lookup(rule.subcommands ?? {}, sub.text);
    if (subRule) return this.applyRule(`${name} ${sub.text}`, subRule, rest, state, found);

    let script = sub.text;
    let extra = rest;
    if (PACKAGE_RUN.has(script)) {
      while (extra[0] && /^(--silent|-s|--if-present)$/.test(extra[0].text)) extra = extra.slice(1);
      const target = extra[0];
      if (!target) return found.add('SAFE_READ', `${name} ${script}`);
      if (target.dynamic) return found.add('IRREVERSIBLE', `the ${name} script is only known at run time`);
      script = target.text;
      extra = extra.slice(1);
    } else if (script === 't' || script === 'tst') script = 'test';
    else if (!PACKAGE_LIFECYCLE.has(script) && name === 'npm') return found.add('AMBIGUOUS', `no rule for npm ${script}`);

    if (state.cwd === null || !this.workspace.contains(state.cwd)) {
      return found.add('IRREVERSIBLE', `${name} ${script} runs outside the workspace, or in a directory that cannot be determined`);
    }
    if (this.policy.shell.script_name_deny.test(script)) return found.add('IRREVERSIBLE', `${name} script "${script}"`);
    const file = this.findUp('package.json', state.cwd);
    const scripts = file ? readScripts(file) : null;
    const body = scripts && Object.hasOwn(scripts, script) ? scripts[script] : undefined;
    if (typeof body !== 'string') return found.add('AMBIGUOUS', `${name}: no script "${script}" in package.json`);
    if (extra.some((a) => a.dynamic)) return found.add('IRREVERSIBLE', `${name} ${script}: arguments are only known at run time`);
    if (extra[0]?.text === '--') extra = extra.slice(1);

    // `echo ... > package.json && npm test` would run a script that is not there yet.
    if (found.writes.includes(file!)) return found.add('IRREVERSIBLE', `${name} ${script} runs a script changed by the same command line`);
    const suffix = extra.map((a) => ` ${shellQuote(a.text)}`).join('');
    for (const part of [scripts![`pre${script}`], body + suffix, scripts![`post${script}`]]) {
      if (typeof part === 'string') this.classifyShell(part, new Set([dirname(file!)]), state.depth + 1, found);
    }
    found.add('REVERSIBLE_WRITE', `${name} ${script} runs "${body}"`);
  }

  private isLocalBin(path: string, state: ShellState): boolean {
    return state.cwd !== null && basename(dirname(path)) === '.bin' && resolve(state.cwd, path) === this.findUp(join('node_modules', '.bin', basename(path)), state.cwd);
  }

  /** Looks for a file from cwd upwards, never leaving the workspace. */
  private findUp(name: string, cwd: string | null): string | null {
    for (let dir = cwd; dir !== null && this.workspace.contains(dir); dir = dirname(dir)) {
      const candidate = join(dir, name);
      if (existsSync(candidate)) return candidate;
    }
    return null;
  }
}

// ---- Helpers

function lookup<T>(table: Record<string, T>, key: string): T | undefined {
  return Object.hasOwn(table, key) ? table[key] : undefined;
}

/** Device files that swallow or display output. */
function isSink(target: Word): boolean {
  return !target.dynamic && /^\/dev\/(null|stdout|stderr|tty)$/.test(target.text);
}

function isReadMethod(method: string): boolean {
  return /^(get|head|options)$/i.test(method.trim());
}

/** True when `*`, `?`, `[` or `{` are the only reason a word is dynamic. */
function isGlobOnly(text: string): boolean {
  return /[*?[{]/.test(text) && !/[$`]/.test(text);
}

/** `mcp__github__createIssue` -> `create_issue` */
export function normaliseToolName(tool: string): string {
  const last = tool.split(/__|[.:/]/).filter(Boolean).at(-1) ?? tool;
  return last.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replaceAll(/[-\s]+/g, '_').toLowerCase();
}

function readScripts(file: string): Record<string, unknown> | null {
  try {
    const scripts: unknown = JSON.parse(readFileSync(file, 'utf8')).scripts;
    return scripts && typeof scripts === 'object' ? (scripts as Record<string, unknown>) : {};
  } catch {
    return null;
  }
}

interface Flag {
  name: string;
  value?: string;
  /** `-exec` read as one flag rather than as -e -x -e -c. Only matters if a rule names it. */
  wholeWord?: boolean;
}

/** Expands `--name=value`, and clusters such as `-rf` or `-XPOST`, into separate flags. */
function splitFlags(text: string, valueFlags: string[]): Flag[] {
  if (text.startsWith('--')) {
    const eq = text.indexOf('=');
    return eq === -1 ? [{ name: text }] : [{ name: text.slice(0, eq), value: text.slice(eq + 1) }];
  }
  if (/^-\d+$/.test(text)) return [];
  const flags: Flag[] = [];
  const word = /^-[A-Za-z][\w-]+/.exec(text)?.[0];
  if (word) flags.push({ name: word, wholeWord: true });
  for (let i = 1; i < text.length; i++) {
    const name = `-${text[i]}`;
    if (valueFlags.includes(name)) {
      const value = text.slice(i + 1);
      flags.push(value ? { name, value } : { name });
      break;
    }
    flags.push({ name });
  }
  return flags;
}

/** `"$x"` may turn out to be a flag; `"src/$x"` and `--message="$x"` may not. */
function couldExpandToFlag(text: string): boolean {
  return /^[-$`]/.test(text) && !/^--[\w-]+=/.test(text);
}

function raisedTier(rule: CommandRule, flag: string): RuleTier | undefined {
  let result: RuleTier | undefined;
  for (const [tier, flags] of Object.entries(rule.raise) as [RuleTier, string[]][]) {
    // GNU tools accept any unambiguous prefix of a long flag.
    const hit = flags.some((f) => f === flag || (flag.startsWith('--') && flag.length > 3 && f.startsWith(flag)));
    if (hit) result = result ? worst(result, tier) : tier;
  }
  return result;
}

const SQL_WRITE = /\b(insert|update|delete|drop|truncate|alter|create|replace|merge|grant|revoke|call|exec|execute|copy|load|attach|detach|vacuum|reindex|cluster|lock|rename|set|do|into|refresh|import|commit|rollback|begin|kill|shutdown|install)\b/;
const SQL_READ = /^\(*\s*(select|with|show|describe|desc|explain|values|table)\b/;
const SQL_EFFECTFUL_FUNCTION = /\b(pg_|lo_|dblink|nextval|setval|set_config|sp_|xp_|load_file|sleep|benchmark)\w*\s*\(/;

/**
 * Dialects disagree on where strings and comments end, and a statement can hide in the difference.
 * SQL that relies on such syntax is not analysed.
 */
const SQL_DIALECT_TRAPS: [RegExp, string][] = [
  [/\/\*!/, 'an executable comment'],
  [/\\['"`]/, 'a backslash-escaped quote'],
  [/\/\*(?:(?!\*\/)[\s\S])*\/\*/, 'nested comments'],
];
/** The same, but harmless inside a string. */
const SQL_UNQUOTED_TRAP = /['"`#]|--|\/\*|\$\w*\$/;

export function classifySqlText(sql: string): { tier: RuleTier; reason: string } {
  const trap = SQL_DIALECT_TRAPS.find(([pattern]) => pattern.test(sql));
  if (trap) return { tier: 'IRREVERSIBLE', reason: `SQL with ${trap[1]}, which this proxy does not analyse` };
  // One left-to-right pass, so that `--` inside a string is not taken for a comment or the reverse.
  const bare = sql
    .replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`[^`]*`|--(?=\s|$)[^\n]*|\/\*[\s\S]*?\*\//g, (m) => (/^['"`]/.test(m) ? ' x ' : ' '))
    .toLowerCase();
  const unquoted = SQL_UNQUOTED_TRAP.exec(bare);
  if (unquoted) return { tier: 'IRREVERSIBLE', reason: `SQL with ${unquoted[0]} outside a string, which this proxy does not analyse` };
  for (const statement of bare.split(';').map((s) => s.trim()).filter(Boolean)) {
    const write = SQL_WRITE.exec(statement);
    if (write) return { tier: 'IRREVERSIBLE', reason: `SQL ${write[1]!.toUpperCase()}` };
    if (!SQL_READ.test(statement)) return { tier: 'AMBIGUOUS', reason: `SQL statement not recognised: ${statement.slice(0, 40)}` };
    if (SQL_EFFECTFUL_FUNCTION.test(statement)) return { tier: 'AMBIGUOUS', reason: 'SQL calls a function that may have side effects' };
  }
  return bare.trim() ? { tier: 'SAFE_READ', reason: 'read-only SQL' } : { tier: 'AMBIGUOUS', reason: 'empty SQL' };
}
