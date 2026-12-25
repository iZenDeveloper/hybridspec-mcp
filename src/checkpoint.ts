import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import type { Workspace } from './workspace.js';

const run = promisify(execFile);
const MAX_SAVED_FILE = 5 * 1024 * 1024;
const KEEP = 200;

export class CheckpointError extends Error {}

export interface Checkpoint {
  id: string;
  created_at: string;
  label: string;
  /** Git tree of the working files (tracked and untracked, not ignored). */
  tree: string;
  head: string | null;
  branch: string | null;
  index_tree: string | null;
  /** Ignored files are invisible to git, so the ones a call writes are saved here. null: did not exist. */
  ignored: { path: string; content: string | null; mode: number }[];
}

export interface RollbackPlan {
  restore: string[];
  remove: string[];
  head: { from: string | null; to: string | null } | null;
}

/**
 * Snapshots the workspace as a git tree through a temporary index. Nothing the user sees changes: not
 * their index, not HEAD, not the working files. Unchanged files cost a stat call, not a copy.
 */
export class CheckpointStore {
  private readonly dir: string;
  private readonly root: string;
  private topLevel: string | undefined;

  constructor(
    private readonly workspace: Workspace,
    /** Files left out of snapshots, such as the audit log, so that a rollback cannot rewrite them. */
    private readonly exclude: string[] = [],
  ) {
    if (!workspace.gitDir) throw new CheckpointError('the workspace is not a git repository');
    this.root = workspace.root;
    this.dir = join(workspace.gitDir, 'hybridspec', 'checkpoints');
  }

  async create(label: string, writes: string[] = []): Promise<Checkpoint> {
    try {
      const [tree, head, branch, indexTree, ignored] = await Promise.all([
        this.snapshot(),
        this.tryGit(['rev-parse', '--verify', '-q', 'HEAD']),
        this.tryGit(['symbolic-ref', '-q', 'HEAD']),
        // Fails while a merge has conflicts; the files are still covered by `tree`.
        this.tryGit(['write-tree']),
        this.saveIgnored(writes),
      ]);
      const checkpoint: Checkpoint = {
        id: `${new Date().toISOString().replace(/\D/g, '').slice(0, 17)}-${randomBytes(2).toString('hex')}`,
        created_at: new Date().toISOString(),
        label: label.slice(0, 200),
        tree,
        head,
        branch,
        index_tree: indexTree,
        ignored,
      };
      mkdirSync(this.dir, { recursive: true });
      writeFileSync(join(this.dir, `${checkpoint.id}.json`), JSON.stringify(checkpoint), { mode: 0o600 });
      for (const old of this.ids().slice(0, -KEEP)) rmSync(join(this.dir, `${old}.json`), { force: true });
      return checkpoint;
    } catch (e) {
      if (e instanceof CheckpointError) throw e;
      throw new CheckpointError(`checkpoint failed: ${firstLine(e)}`);
    }
  }

  list(): Checkpoint[] {
    return this.ids().map((id) => this.load(id));
  }

  /** Changes to the workspace between two snapshots, as `git diff` output. */
  async diff(from: string, to: string): Promise<string> {
    return this.git(['diff-tree', '-r', '--stat', '-p', '--no-ext-diff', '--no-textconv', '--no-color', from, to, '--', '.']);
  }

  async plan(id: string): Promise<RollbackPlan> {
    return (await this.prepare(id)).plan;
  }

  /** Restores files, HEAD and the index. Returns a new checkpoint that undoes the rollback. */
  async rollback(id: string): Promise<{ plan: RollbackPlan; undo: Checkpoint }> {
    const { checkpoint, plan, undo } = await this.prepare(id);
    const top = await this.top();

    for (const file of plan.remove) removeFile(join(top, file), this.root);
    if (plan.restore.length) {
      await this.withIndex(async (env) => {
        await this.git(['read-tree', checkpoint.tree], { env });
        // git will not replace a directory that has taken a file's place, or the reverse.
        for (const file of plan.restore) rmSync(join(top, file), { force: true, recursive: true });
        await this.git(['checkout-index', '-f', '-z', '--stdin'], { env, cwd: top, input: plan.restore.join('\0') });
      }, false);
    }
    for (const f of checkpoint.ignored) {
      const path = join(this.root, f.path);
      if (f.content === null) removeFile(path, this.root);
      else {
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, Buffer.from(f.content, 'base64'), { mode: f.mode });
      }
    }

    if (checkpoint.branch && checkpoint.branch !== undo.branch) await this.git(['symbolic-ref', '-m', 'hybridspec rollback', 'HEAD', checkpoint.branch]);
    const now = await this.tryGit(['rev-parse', '--verify', '-q', 'HEAD']);
    if (now !== checkpoint.head || (!checkpoint.branch && undo.branch)) {
      const detach = checkpoint.branch ? [] : ['--no-deref'];
      if (checkpoint.head) await this.git(['update-ref', '-m', 'hybridspec rollback', ...detach, 'HEAD', checkpoint.head]);
      else await this.git(['update-ref', '-d', 'HEAD']);
    }
    if (checkpoint.index_tree) {
      await this.git(['read-tree', checkpoint.index_tree]);
      await this.tryGit(['update-index', '-q', '--refresh']);
    }
    return { plan, undo };
  }

  private async prepare(id: string): Promise<{ checkpoint: Checkpoint; plan: RollbackPlan; undo: Checkpoint }> {
    const checkpoint = this.load(id);
    const undo = await this.create(`before rollback to ${id}`, checkpoint.ignored.map((f) => join(this.root, f.path)));
    const out = await this.git(['diff-tree', '-r', '-z', '--no-renames', '--name-status', checkpoint.tree, undo.tree, '--', '.']);
    const fields = out.split('\0').filter(Boolean);
    const plan: RollbackPlan = { restore: [], remove: [], head: null };
    for (let i = 0; i + 1 < fields.length; i += 2) (fields[i] === 'A' ? plan.remove : plan.restore).push(fields[i + 1]!);
    if (checkpoint.head !== undo.head || checkpoint.branch !== undo.branch) plan.head = { from: undo.head, to: checkpoint.head };
    return { checkpoint, plan, undo };
  }

  private ids(): string[] {
    if (!existsSync(this.dir)) return [];
    return readdirSync(this.dir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)).sort();
  }

  private load(id: string): Checkpoint {
    if (!/^[\w-]+$/.test(id) || !this.ids().includes(id)) throw new CheckpointError(`no checkpoint "${id}"`);
    return JSON.parse(readFileSync(join(this.dir, `${id}.json`), 'utf8')) as Checkpoint;
  }

  private async snapshot(): Promise<string> {
    return this.withIndex(async (env) => {
      await this.git(['add', '-A', '--', '.'], { env });
      // Dropped afterwards, because `git add` rejects an exclude pattern that names an ignored file.
      const excluded = this.exclude.map((f) => this.workspace.relative(resolve(this.root, f))).filter((rel): rel is string => !!rel);
      if (excluded.length) await this.git(['update-index', '--force-remove', '--', ...excluded], { env });
      return this.git(['write-tree'], { env });
    }, true);
  }

  private async saveIgnored(writes: string[]): Promise<Checkpoint['ignored']> {
    const paths = writes.map((w) => relative(this.root, w)).filter(Boolean);
    if (!paths.length) return [];
    // check-ignore exits with 1 when nothing matches.
    const ignored = new Set((await this.tryGit(['check-ignore', '-z', '--stdin'], paths.join('\0')))?.split('\0').filter(Boolean));
    const saved: Checkpoint['ignored'] = [];
    for (const path of paths) {
      const stat = lstatSync(join(this.root, path), { throwIfNoEntry: false });
      if (stat?.isDirectory()) {
        const hidden = await this.git(['ls-files', '-o', '-i', '--exclude-standard', '--directory', '--', path]);
        if (hidden) throw new CheckpointError(`${path} contains files git ignores, which a checkpoint cannot restore`);
      }
      if (!ignored.has(path)) continue;
      if (!stat) saved.push({ path, content: null, mode: 0 });
      else if (!stat.isFile() || stat.size > MAX_SAVED_FILE) throw new CheckpointError(`${path} is ignored by git and cannot be saved`);
      else saved.push({ path, content: readFileSync(join(this.root, path)).toString('base64'), mode: stat.mode & 0o777 });
    }
    return saved;
  }

  /** Runs `use` with a throwaway index, optionally starting from the real one to reuse its stat cache. */
  private async withIndex<T>(use: (env: Record<string, string>) => Promise<T>, copyReal: boolean): Promise<T> {
    mkdirSync(this.dir, { recursive: true });
    const index = join(dirname(this.dir), `index-${process.pid}-${randomBytes(4).toString('hex')}`);
    const real = join(this.workspace.gitDir!, 'index');
    try {
      if (copyReal && existsSync(real)) copyFileSync(real, index);
      return await use({ GIT_INDEX_FILE: index });
    } finally {
      rmSync(index, { force: true });
      rmSync(`${index}.lock`, { force: true });
    }
  }

  private async top(): Promise<string> {
    return (this.topLevel ??= await this.git(['rev-parse', '--show-toplevel']));
  }

  private async git(args: string[], options: { env?: Record<string, string>; cwd?: string; input?: string } = {}): Promise<string> {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')));
    const child = run('git', ['-c', 'core.quotePath=false', '-c', 'core.fsmonitor=false', ...args], {
      cwd: options.cwd ?? this.root,
      env: { ...env, ...options.env },
      maxBuffer: 256 * 1024 * 1024,
    });
    child.child.stdin?.on('error', () => {}); // git may exit before reading everything
    child.child.stdin?.end(options.input ?? '');
    const { stdout } = await child;
    return stdout.replace(/\n$/, '');
  }

  private async tryGit(args: string[], input?: string): Promise<string | null> {
    try {
      return await this.git(args, input === undefined ? {} : { input });
    } catch {
      return null;
    }
  }
}

function removeFile(path: string, root: string): void {
  try {
    rmSync(path, { force: true });
    for (let dir = dirname(path); dir !== root && dir.startsWith(root); dir = dirname(dir)) rmdirSync(dir);
  } catch {
    // The directory is not empty, or the path has become one: leave it.
  }
}

function firstLine(e: unknown): string {
  const err = e as Error & { stderr?: string };
  return (err.stderr || err.message).trim().split('\n')[0]!;
}
