/**
 * A small POSIX/bash parser. It does not execute or expand anything; it turns a command line into the
 * list of simple commands that could run, including those hidden in substitutions and heredocs.
 *
 * It is deliberately strict: any construct it does not model throws ShellParseError, and the classifier
 * treats that as IRREVERSIBLE.
 */

export class ShellParseError extends Error {}

export interface Word {
  /** Text after quote removal. Expansions are left in as written, e.g. `$HOME`. */
  text: string;
  /** True when the final value is only known at run time (variables, substitutions, globs, braces). */
  dynamic: boolean;
  /** True when the unknown part is unquoted, so it may expand to several words. */
  splits: boolean;
}

export interface Redirect {
  op: '>' | '>>' | '<' | '<>' | '>&' | '<&' | '<<' | '<<<';
  target: Word;
}

export interface SimpleCommand {
  assignments: { name: string; value: Word }[];
  words: Word[];
  redirects: Redirect[];
}

/** `scope` marks a subshell, which has its own working directory. */
export type Node = { kind: 'command'; command: SimpleCommand } | { kind: 'scope'; body: Node[] };

const KEYWORD_PREFIXES = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', 'time']);
const KEYWORD_CLOSERS = new Set(['fi', 'done', '}']);
const UNSUPPORTED = new Set(['case', 'esac', 'function', 'select', 'coproc', '((']);
const MAX_DEPTH = 12;

export function parseShell(source: string, depth = 0): Node[] {
  if (depth > MAX_DEPTH) throw new ShellParseError('nested too deeply');
  if (source.includes('\0')) throw new ShellParseError('NUL byte in command');
  return new Parser(source, depth).parse();
}

class Parser {
  private i = 0;
  private heredocs: { redirect: Redirect; delimiter: string; stripTabs: boolean; literal: boolean; cmd: SimpleCommand }[] = [];
  /** Substitutions found while reading words; they run as well, each in its own subshell. */
  private substitutions: Node[] = [];

  constructor(
    private readonly s: string,
    private readonly depth: number,
  ) {}

  parse(): Node[] {
    const nodes = this.list(false);
    if (this.i < this.s.length) throw new ShellParseError(`unexpected "${this.s[this.i]}"`);
    if (this.heredocs.length) throw new ShellParseError('unterminated heredoc');
    return nodes;
  }

  private list(insideParens: boolean): Node[] {
    const out: Node[] = [];
    for (;;) {
      this.blanks();
      if (this.i >= this.s.length) {
        if (insideParens) throw new ShellParseError('unclosed "("');
        return out;
      }
      const c = this.s[this.i]!;
      if (c === ')') {
        if (insideParens) return out;
        throw new ShellParseError('unexpected ")"');
      }
      if (c === '\n') {
        this.i++;
        this.readHeredocs(out);
        continue;
      }
      if (c === '|' || c === '&' || c === ';') {
        if (this.s.startsWith(';;', this.i)) throw new ShellParseError('unsupported ";;"');
        const two = this.s.slice(this.i, this.i + 2);
        this.i += two === '||' || two === '&&' || two === '|&' ? 2 : 1;
        continue;
      }
      if (c === '(') {
        if (this.s[this.i + 1] === '(') throw new ShellParseError('unsupported "(("');
        this.i++;
        const body = this.list(true);
        this.i++;
        // Redirections after a subshell apply to the whole group.
        const tail = this.command();
        if (tail.words.length) throw new ShellParseError('unexpected word after ")"');
        out.push({ kind: 'scope', body }, ...this.takeSubstitutions(), { kind: 'command', command: tail });
        continue;
      }
      const command = this.command();
      out.push(...this.takeSubstitutions(), { kind: 'command', command });
    }
  }

  private command(): SimpleCommand {
    const cmd: SimpleCommand = { assignments: [], words: [], redirects: [] };
    for (;;) {
      this.blanks();
      const c = this.s[this.i];
      if (c === undefined || c === '\n' || c === ';' || c === '|' || c === ')') break;
      if (c === '&' && this.s[this.i + 1] !== '>') break;
      if (c === '(') throw new ShellParseError('unsupported "(" (function definition or array)');
      if (this.redirect(cmd)) continue;

      const start = this.i;
      const word = this.word();
      const raw = this.s.slice(start, this.i);

      if (cmd.words.length === 0) {
        const assignment = /^([A-Za-z_]\w*)(\[[^\]]*\])?\+?=/.exec(raw);
        if (assignment) {
          if (this.s[this.i] === '(') throw new ShellParseError('unsupported array assignment');
          cmd.assignments.push({ name: assignment[1]!, value: word });
          continue;
        }
        if (cmd.assignments.length === 0) {
          if (UNSUPPORTED.has(raw)) throw new ShellParseError(`unsupported "${raw}"`);
          if (KEYWORD_PREFIXES.has(raw) || KEYWORD_CLOSERS.has(raw)) continue;
          if (raw === 'for') {
            this.forHeader();
            continue;
          }
        }
      }
      cmd.words.push(word);
    }
    return cmd;
  }

  /** `for x in a b c` runs nothing itself, but its words can hold substitutions. */
  private forHeader(): void {
    for (;;) {
      this.blanks();
      const c = this.s[this.i];
      if (c === undefined) throw new ShellParseError('unterminated "for"');
      if (c === ';' || c === '\n') return;
      if ('()|&<>'.includes(c)) throw new ShellParseError('unsupported "for" header');
      this.word();
    }
  }

  private redirect(cmd: SimpleCommand): boolean {
    const m = /^(\d+|\{\w+\})?(&>>|&>|<<<|<<-|<<|<>|<&|>>|>&|>\||>|<)/.exec(this.s.slice(this.i, this.i + 40));
    if (!m) return false;
    const op = m[2]!;
    // `<(cmd)` and `>(cmd)` are words, not redirections.
    if ((op === '<' || op === '>') && !m[1] && this.s[this.i + 1] === '(') return false;
    this.i += m[0].length;
    this.blanks();
    const start = this.i;
    const target = this.word();
    if (op === '<<' || op === '<<-') {
      const redirect: Redirect = { op: '<<', target };
      const literal = /['"\\]/.test(this.s.slice(start, this.i));
      this.heredocs.push({ redirect, delimiter: target.text, stripTabs: op === '<<-', literal, cmd });
      cmd.redirects.push(redirect);
      return true;
    }
    const normal: Record<string, Redirect['op']> = { '&>': '>', '&>>': '>>', '>|': '>' };
    cmd.redirects.push({ op: normal[op] ?? (op as Redirect['op']), target });
    return true;
  }

  private readHeredocs(out: Node[]): void {
    for (const doc of this.heredocs.splice(0)) {
      const lines: string[] = [];
      for (;;) {
        if (this.i >= this.s.length) throw new ShellParseError('unterminated heredoc');
        let end = this.s.indexOf('\n', this.i);
        if (end === -1) end = this.s.length;
        let line = this.s.slice(this.i, end);
        this.i = Math.min(end + 1, this.s.length);
        if (doc.stripTabs) line = line.replace(/^\t+/, '');
        if (line === doc.delimiter) break;
        lines.push(line);
      }
      const body = lines.join('\n');
      let dynamic = false;
      if (!doc.literal) {
        // An unquoted delimiter means the body is expanded like a double-quoted string.
        const inner = new Parser(body, this.depth + 1);
        dynamic = inner.expandAll();
        out.push(...inner.takeSubstitutions());
      }
      doc.redirect.target = { text: body, dynamic, splits: false };
    }
  }

  private takeSubstitutions(): Node[] {
    return this.substitutions.splice(0);
  }

  /** Scans the whole input as double-quoted text, collecting substitutions. */
  private expandAll(): boolean {
    let dynamic = false;
    while (this.i < this.s.length) {
      const c = this.s[this.i]!;
      if (c === '\\') this.i += 2;
      else if (c === '$' || c === '`') dynamic = this.expansion() || dynamic;
      else this.i++;
    }
    return dynamic;
  }

  private blanks(): void {
    for (;;) {
      const c = this.s[this.i];
      if (c === ' ' || c === '\t') this.i++;
      else if (c === '\\' && this.s[this.i + 1] === '\n') this.i += 2;
      else if (c === '#') {
        const end = this.s.indexOf('\n', this.i);
        this.i = end === -1 ? this.s.length : end;
      } else return;
    }
  }

  private word(): Word {
    let text = '';
    let dynamic = false;
    let splits = false;
    const start = this.i;
    while (this.i < this.s.length) {
      const c = this.s[this.i]!;
      if ((c === '<' || c === '>') && this.s[this.i + 1] === '(' && this.i === start) {
        this.i++;
        this.commandSubstitution();
        text += '<(...)';
        dynamic = true;
        continue;
      }
      if (' \t\n;|&<>()'.includes(c)) break;
      if (c === '\\') {
        if (this.i + 1 >= this.s.length) throw new ShellParseError('trailing backslash');
        if (this.s[this.i + 1] !== '\n') text += this.s[this.i + 1];
        this.i += 2;
      } else if (c === "'") {
        const end = this.s.indexOf("'", this.i + 1);
        if (end === -1) throw new ShellParseError('unterminated single quote');
        text += this.s.slice(this.i + 1, end);
        this.i = end + 1;
      } else if (c === '"') {
        const inner = this.doubleQuoted();
        text += inner.text;
        dynamic ||= inner.dynamic;
      } else if (c === '$' || c === '`') {
        const from = this.i;
        if (this.expansion()) dynamic = splits = true;
        text += this.s.slice(from, this.i);
      } else {
        // A lone `[` or `[[` is the test command, not a glob.
        const testCommand = c === '[' && this.i === start && /^\[{1,2}(\s|$)/.test(this.s.slice(this.i));
        if ('*?['.includes(c) && !testCommand && text !== '[') dynamic = splits = true;
        // `{}` alone is literal (find, xargs). Anything else in braces may expand to several words.
        if (c === '{' && !/^\{\}?(\s|$)/.test(this.s.slice(this.i))) dynamic = splits = true;
        text += c;
        this.i++;
      }
    }
    if (this.i === start) throw new ShellParseError('expected a word');
    return { text, dynamic, splits };
  }

  private doubleQuoted(): Word {
    let text = '';
    let dynamic = false;
    this.i++;
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined) throw new ShellParseError('unterminated double quote');
      if (c === '"') {
        this.i++;
        return { text, dynamic, splits: false };
      }
      if (c === '\\') {
        const next = this.s[this.i + 1];
        if (next === undefined) throw new ShellParseError('unterminated double quote');
        if (next !== '\n') text += '$`"\\'.includes(next) ? next : `\\${next}`;
        this.i += 2;
      } else if (c === '$' || c === '`') {
        const from = this.i;
        if (this.expansion()) dynamic = true;
        text += this.s.slice(from, this.i);
      } else {
        text += c;
        this.i++;
      }
    }
  }

  /** Consumes one `$...` or backtick expansion. Returns false for a literal dollar sign. */
  private expansion(): boolean {
    if (this.s[this.i] === '`') {
      let body = '';
      this.i++;
      for (;;) {
        const c = this.s[this.i];
        if (c === undefined) throw new ShellParseError('unterminated backtick');
        this.i++;
        if (c === '`') break;
        if (c === '\\' && '`\\$'.includes(this.s[this.i] ?? ' ')) body += this.s[this.i++];
        else body += c;
      }
      this.substitutions.push({ kind: 'scope', body: parseShell(body, this.depth + 1) });
      return true;
    }
    const next = this.s[this.i + 1];
    if (next === '(') {
      this.i++;
      this.commandSubstitution();
      return true;
    }
    if (next === '{') {
      this.i += 2;
      this.braceExpansion();
      return true;
    }
    // $'..' and $".." decode escapes we do not model, so their value counts as unknown.
    if (next === "'") {
      this.i += 2;
      while (this.s[this.i] !== "'") {
        if (this.i >= this.s.length) throw new ShellParseError('unterminated quote');
        this.i += this.s[this.i] === '\\' ? 2 : 1;
      }
      this.i++;
      return true;
    }
    const name = /^\$([A-Za-z_]\w*|[0-9@*#?$!-])/.exec(this.s.slice(this.i));
    if (name) {
      this.i += name[0].length;
      return true;
    }
    this.i++;
    return next === '"' || next === '[';
  }

  /** At `(` of `$(`, `<(` or `>(`. Leaves the cursor after the matching `)`. */
  private commandSubstitution(): void {
    if (this.depth >= MAX_DEPTH) throw new ShellParseError('nested too deeply');
    if (this.s.startsWith('((', this.i)) throw new ShellParseError('unsupported arithmetic expansion');
    this.i++;
    const inner = new Parser(this.s.slice(this.i), this.depth + 1);
    const body = inner.list(true);
    if (inner.heredocs.length) throw new ShellParseError('unterminated heredoc');
    this.i += inner.i + 1;
    this.substitutions.push({ kind: 'scope', body });
  }

  private braceExpansion(): void {
    for (;;) {
      const c = this.s[this.i];
      if (c === undefined) throw new ShellParseError('unterminated "${"');
      if (c === '}') {
        this.i++;
        return;
      }
      if (c === '\\') this.i += 2;
      else if (c === '$' || c === '`') this.expansion();
      else if (c === '"') this.doubleQuoted();
      else if (c === "'") throw new ShellParseError('unsupported quote inside "${"');
      // ${x@P} expands its value as a prompt string, which runs embedded substitutions.
      else if (c === '@' && this.s[this.i + 1] === 'P') throw new ShellParseError('unsupported "@P"');
      else this.i++;
    }
  }
}

/** Quotes a value so that it parses back to the same single word. */
export function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}
