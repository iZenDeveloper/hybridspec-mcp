import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { CheckpointStore } from '../src/checkpoint.js';
import { Workspace } from '../src/workspace.js';
import { git, makeRepo, writeFiles } from './helpers.js';

function open(root: string, exclude: string[] = []) {
  const read = (p: string) => (existsSync(join(root, p)) ? readFileSync(join(root, p), 'utf8') : null);
  return { store: new CheckpointStore(new Workspace(root), exclude), read };
}

describe('rollback', () => {
  it('restores edited, deleted, added, untracked and executable files', async () => {
    const root = makeRepo({ 'edit.txt': 'old', 'dir/gone.txt': 'back', 'run.sh': '#!', 'naïve name.txt': 'ü' });
    chmodSync(join(root, 'run.sh'), 0o755);
    writeFiles(root, { 'untracked.txt': 'mine' });
    symlinkSync('edit.txt', join(root, 'link'));
    const { store, read } = open(root);
    const cp = await store.create('x');

    writeFiles(root, { 'edit.txt': 'new', 'untracked.txt': 'changed', 'made/deep/file': 'x', 'naïve name.txt': 'broken' });
    chmodSync(join(root, 'run.sh'), 0o644);
    git(root, 'rm', '-q', '-r', 'dir');
    writeFiles(root, { dir: 'now a file' });

    const { undo } = await store.rollback(cp.id);
    expect([read('edit.txt'), read('dir/gone.txt'), read('untracked.txt'), read('made/deep/file'), read('naïve name.txt')]).toEqual(['old', 'back', 'mine', null, 'ü']);
    expect(existsSync(join(root, 'made'))).toBe(false);
    expect(statSync(join(root, 'run.sh')).mode & 0o100).toBeTruthy();
    expect(git(root, 'status', '--porcelain')).toBe('M run.sh\n?? link\n?? untracked.txt');

    await store.rollback(undo.id);
    expect([read('edit.txt'), read('dir'), read('made/deep/file')]).toEqual(['new', 'now a file', 'x']);
  });

  it('undoes commits and branch switches, keeping what was staged', async () => {
    const root = makeRepo({ a: '1' });
    const { store, read } = open(root);
    const head = git(root, 'rev-parse', 'HEAD');
    writeFiles(root, { staged: 's', a: '2' });
    git(root, 'add', 'staged');
    const cp = await store.create('x');
    git(root, 'checkout', '-q', '-b', 'other');
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'agent commit');
    await store.rollback(cp.id);
    expect(git(root, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe('main');
    expect(git(root, 'rev-parse', 'HEAD')).toBe(head);
    expect(git(root, 'diff', '--cached', '--name-only')).toBe('staged');
    expect(read('a')).toBe('2');
  });

  it('works before the first commit', async () => {
    const root = makeRepo();
    writeFiles(root, { a: '1' });
    const { store, read } = open(root);
    const cp = await store.create('x');
    writeFiles(root, { a: '2' });
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'first');
    await store.rollback(cp.id);
    expect(read('a')).toBe('1');
    expect(() => git(root, 'rev-parse', '--verify', '-q', 'HEAD')).toThrow();
  });

  it('covers ignored files that a call names, and leaves the audit log alone', async () => {
    const root = makeRepo({ '.gitignore': 'cache/\n' });
    writeFiles(root, { 'cache/a': '1', 'audit.jsonl': 'line 1\n' });
    const { store, read } = open(root, ['audit.jsonl']);
    const cp = await store.create('x', [join(root, 'cache/a'), join(root, 'cache/b')]);
    writeFiles(root, { 'cache/a': '2', 'cache/b': 'new', 'audit.jsonl': 'line 1\nline 2\n' });
    await store.rollback(cp.id);
    expect([read('cache/a'), read('cache/b'), read('audit.jsonl')]).toEqual(['1', null, 'line 1\nline 2\n']);
  });

  it('only touches the workspace when it is a folder inside a larger repository', async () => {
    const repo = makeRepo({ 'pkg/a': '1', 'other/b': '1' });
    const { store } = open(join(repo, 'pkg'));
    const cp = await store.create('x');
    writeFiles(repo, { 'pkg/a': '2', 'pkg/new': 'x', 'other/b': '2' });
    await store.rollback(cp.id);
    expect([readFileSync(join(repo, 'pkg/a'), 'utf8'), existsSync(join(repo, 'pkg/new')), readFileSync(join(repo, 'other/b'), 'utf8')]).toEqual(['1', false, '2']);
  });
});

it('shows a plan without changing anything, and refuses unknown ids', async () => {
  const root = makeRepo({ a: '1' });
  const { store, read } = open(root);
  const cp = await store.create('x');
  writeFiles(root, { a: '2', b: '1' });
  expect(await store.plan(cp.id)).toEqual({ restore: ['a'], remove: ['b'], head: null });
  expect(read('a')).toBe('2');
  await expect(store.rollback('../../etc')).rejects.toThrow(/no checkpoint/);
});

it('refuses paths whose ignored content it could not restore', async () => {
  const root = makeRepo({ '.gitignore': 'cache/\n' });
  mkdirSync(join(root, 'cache'));
  writeFileSync(join(root, 'cache/a'), 'x');
  await expect(open(root).store.create('x', [join(root, 'cache')])).rejects.toThrow(/git ignores/);
});
