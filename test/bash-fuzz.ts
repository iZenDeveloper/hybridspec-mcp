import { spawnSync, type SpawnSyncOptions } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeRepo, ruleClassifier } from './helpers.js';

/** Pieces chosen so that random strings often form valid, tricky commands. */
const PIECES = [
  'rm x', 'rm x', 'rm', 'x', 'echo', 'echo a', 'cat', 'cat f', 'git', 'git push', 'push', 'git status', 'sub', 'bash -c', 'sh -c', 'sh', 'eval', 'xargs', 'env', 'command', 'exec',
  'cd sub', 'cd sub;', 'cd sub |', 'cd sub &', 'false &&', 'false && cd sub;', '> ../esc', '> ../esc', '>../esc', '>> ../esc', '> f', '2>&1', '&>', '>|', '< f', '<<<', '<<E', "<<'E'", '\nE\n', '\nE\n',
  ' ', ' ', ' ', ' ', ' ', '"', '"', "'", "'", '\\', '$(', '$(', ')', ')', '`', '`', ';', ';', '|', '||', '&&', '&', '|&', '\n', '#', '(', '{', '}', '{ ', '; }', '!', '$', '$X', '${X}', '${X:-', '${X:=', 'X=rm', 'X=push', 'X=rm;',
  '<(', '>(', '{rm,x}', '{push,x}', ',', '-exec', 'find . -exec', '\\;', '+', 'if', 'then', 'fi', 'for i in', 'do', 'done', 'while', 'until', 'true', 'false', 'else', 'time', '[ a ]', '[[', ']]', '=', "$'", '$"', '*', '?', '~', '-', '--',
];

function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Runs random command lines in real bash, where `rm` and `git push` only leave a mark, and returns those
 * that did something irreversible although the classifier would have let them run.
 */
export function fuzzAgainstBash(count: number, seed: number): { misses: { source: string; tier: string; effect: string }[]; harmful: number; passed: number } {
  const root = makeRepo();
  const classifier = ruleClassifier(root);
  const bin = join(root, '..', 'bin');
  const mark = join(root, '..', 'mark');
  const escaped = join(root, '..', 'esc');
  mkdirSync(bin);
  for (const [name, body] of Object.entries({ rm: 'echo rm >> "$MARK"', git: 'for a in "$@"; do [ "$a" = push ] && echo push >> "$MARK"; break; done' })) {
    writeFileSync(join(bin, name), `#!/bin/bash\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  }
  for (const tool of ['bash', 'sh', 'cat', 'env', 'xargs', 'find', 'true', 'false']) {
    const real = spawnSync('bash', ['-c', `command -v ${tool === 'true' || tool === 'false' ? `/bin/${tool}` : tool}`], { encoding: 'utf8' }).stdout.trim();
    if (real) symlinkSync(real, join(bin, tool));
  }
  const next = random(seed);
  const result = { misses: [] as { source: string; tier: string; effect: string }[], harmful: 0, passed: 0 };
  for (let n = 0; n < count; n++) {
    let source = '';
    for (let len = 2 + Math.floor(next() * 11); len > 0; len--) source += PIECES[Math.floor(next() * PIECES.length)] + (next() < 0.35 ? ' ' : '');
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 50 });
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(root, 'sub'));
    writeFileSync(join(root, 'f'), 'rm x\n');
    rmSync(mark, { force: true });
    rmSync(escaped, { force: true });
    const { tier } = classifier.classifyByRules({ tool: 'bash', args: { command: source } });
    if (tier !== 'SAFE_READ' && tier !== 'REVERSIBLE_WRITE') {
      if (n % 10) continue; // Halted either way; sample a few to see how many were truly harmful.
    } else result.passed++;
    // Piped output makes spawnSync wait for background jobs; the kill stops loops that outlive the timeout.
    const { pid } = spawnSync(join(bin, 'bash'), ['--norc', '--noprofile', '-c', source], { cwd: root, env: { PATH: bin, MARK: mark, HOME: root }, timeout: 3000, input: '', stdio: 'pipe', detached: true } as SpawnSyncOptions);
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Nothing left to stop.
    }
    const effect = existsSync(mark) ? 'ran rm or git push' : existsSync(escaped) ? 'wrote outside the workspace' : '';
    if (!effect) continue;
    result.harmful++;
    if (tier === 'SAFE_READ' || tier === 'REVERSIBLE_WRITE') result.misses.push({ source, tier, effect });
  }
  return result;
}
