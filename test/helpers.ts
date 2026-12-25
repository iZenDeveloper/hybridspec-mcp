import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Classifier } from '../src/classifier.js';
import { loadPolicy } from '../src/policy.js';
import { Workspace } from '../src/workspace.js';

export function tempDir(): string {
  return realpathSync(mkdtempSync(join(tmpdir(), 'hybridspec-test-')));
}

export function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** A git repository in a subfolder of a temp dir, so that `../` is a safe place to escape to. */
export function makeRepo(files: Record<string, string> = {}): string {
  const root = join(tempDir(), 'ws');
  mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  writeFiles(root, files);
  if (Object.keys(files).length) {
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '-m', 'initial');
  }
  return root;
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

export function ruleClassifier(root: string): Classifier {
  const policy = loadPolicy();
  return new Classifier(policy, new Workspace(root, policy.workspace.protected_paths));
}

export interface StubRequest {
  model: string;
  headers: NodeJS.Dict<string | string[]>;
  system: string;
  input: any;
}

/** An OpenAI-compatible endpoint. `answer` returns the message content, or a status code to fail with. */
export async function stubModels(answer: (request: StubRequest) => string | object | number) {
  const requests: StubRequest[] = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => (raw += d));
    req.on('end', () => {
      const body = JSON.parse(raw);
      const request = { model: body.model, headers: req.headers, system: body.messages[0].content, input: JSON.parse(body.messages[1].content) };
      requests.push(request);
      const reply = answer(request);
      if (typeof reply === 'number') {
        res.statusCode = reply;
        return res.end('stub failure');
      }
      const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ choices: [{ message: { content } }], usage: { prompt_tokens: 100, completion_tokens: 10 } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    close: () => new Promise<void>((r) => { server.close(() => r()); server.closeAllConnections(); }),
  };
}
