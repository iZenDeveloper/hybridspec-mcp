import { execFileSync } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

export type PathCheck = { ok: true; path: string } | { ok: false; reason: string };

/** The directory the agent may write to, and the rules about what inside it is off limits. */
export class Workspace {
  readonly root: string;
  /** Absolute git directory, or null when the workspace is not inside a git work tree. */
  readonly gitDir: string | null;
  private readonly protectedPaths: { glob: string; regex: RegExp }[];

  constructor(root: string, protectedPaths: string[] = [], protectedFiles: string[] = []) {
    this.root = realpathSync(resolve(root));
    this.gitDir = findGitDir(this.root);
    this.protectedPaths = protectedPaths.map((glob) => ({ glob, regex: globToRegExp(glob) }));
    for (const file of protectedFiles) {
      const rel = this.relative(realish(resolve(root, file)));
      if (rel !== null) this.protectedPaths.push({ glob: rel, regex: globToRegExp(rel) });
    }
  }

  /** Path relative to the root, or null when it is outside. */
  relative(absolute: string): string | null {
    const rel = relative(this.root, absolute);
    return rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? null : rel;
  }

  contains(path: string, cwd = this.root): boolean {
    return this.relative(realish(resolvePath(path, cwd))) !== null;
  }

  checkWrite(path: string, cwd = this.root): PathCheck {
    if (path === '') return { ok: false, reason: 'writes to an empty path' };
    const literal = resolvePath(path, cwd);
    const real = realish(literal);
    const rel = this.relative(real);
    if (rel === null) return { ok: false, reason: `writes outside the workspace: ${path}` };
    for (const candidate of new Set([rel, this.relative(literal) ?? rel])) {
      const hit = this.protectedPaths.find((p) => p.regex.test(candidate.split(sep).join('/')));
      if (hit) return { ok: false, reason: `writes to a protected path: ${path} (${hit.glob})` };
    }
    // A checkpoint of this repository does not see files inside a nested one.
    for (let dir = dirname(real); this.relative(dir); dir = dirname(dir)) {
      if (existsSync(join(dir, '.git'))) return { ok: false, reason: `writes inside a nested git repository: ${path}` };
    }
    return { ok: true, path: real };
  }

  isDirectory(path: string, cwd = this.root): boolean {
    try {
      return statSync(resolvePath(path, cwd)).isDirectory();
    } catch {
      return false;
    }
  }
}

function resolvePath(path: string, cwd: string): string {
  if (path === '~' || path.startsWith('~/')) return join(homedir(), path.slice(1));
  // ~user expands to someone else's home, which is never the workspace.
  if (path.startsWith('~')) return join(sep, path);
  return resolve(cwd, path);
}

/** realpath that also works for paths that do not exist yet: the deepest existing parent is resolved. */
function realish(path: string): string {
  const missing: string[] = [];
  let current = path;
  for (;;) {
    try {
      return join(realpathSync(current), ...missing);
    } catch {
      // A dangling symlink would be followed on write, and where it leads cannot be vouched for.
      if (isSymlink(current)) return join(sep, '(dangling symlink)', basename(current));
      const parent = dirname(current);
      if (parent === current) return path;
      missing.unshift(basename(current));
      current = parent;
    }
  }
}

function isSymlink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function findGitDir(root: string): string | null {
  try {
    const out = execFileSync('git', ['rev-parse', '--is-inside-work-tree', '--absolute-git-dir'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\n');
    return out[0] === 'true' ? out[1]! : null;
  } catch {
    return null;
  }
}

/** Supports `*`, `**` and `?`. `dir/**` also matches `dir` itself. Case-insensitive, as macOS disks are. */
function globToRegExp(glob: string): RegExp {
  let out = '';
  for (let i = 0; i < glob.length; i++) {
    const rest = glob.slice(i);
    if (rest === '/**') {
      out += '(/.*)?';
      break;
    }
    if (rest.startsWith('**/')) {
      out += '(.*/)?';
      i += 2;
    } else if (rest.startsWith('**')) {
      out += '.*';
      i += 1;
    } else if (glob[i] === '*') out += '[^/]*';
    else if (glob[i] === '?') out += '[^/]';
    else out += glob[i]!.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp(`^${out}$`, 'i');
}
