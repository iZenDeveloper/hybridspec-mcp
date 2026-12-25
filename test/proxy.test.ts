import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { afterEach, describe, expect, it } from 'vitest';
import { readLog } from '../src/logger.js';
import { makeRepo, stubModels } from './helpers.js';

const CLI = fileURLToPath(new URL('../dist/cli.js', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/server.mjs', import.meta.url));

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

type Mode = 'legacy' | 'auto';

/** Starts the built CLI as a client would, with a real MCP server behind it. */
async function start(mode: Mode, options: { strongUrl?: string; answer?: { action: 'accept' | 'decline'; decision?: string } } = {}) {
  const root = makeRepo({ 'a.txt': 'one', '.gitignore': 'logs/\n' });
  const calls = join(root, '..', 'calls');
  const questions: string[] = [];
  const client = new Client({ name: 'test', version: '1' }, { versionNegotiation: { mode }, capabilities: options.answer ? { elicitation: {} } : {} });
  if (options.answer) {
    client.setRequestHandler('elicitation/create', (request) => {
      questions.push(request.params.message);
      const { action, decision } = options.answer!;
      return action === 'accept' ? { action, content: { decision: decision! } } : { action };
    });
  }
  const env: Record<string, string> = { PATH: process.env['PATH']!, CALLS: calls };
  if (options.strongUrl) Object.assign(env, { STRONG_MODEL: 'strong', STRONG_BASE_URL: options.strongUrl, STRONG_API_KEY: 'secret' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'proxy', '--workspace', root, '--', process.execPath, FIXTURE], env, stderr: 'ignore' }));
  cleanups.push(() => client.close());
  return {
    client, root, questions,
    call: async (name: string, args: Record<string, unknown> = {}) => {
      const r = await client.callTool({ name, arguments: args });
      return { error: r.isError ?? false, text: r.content.map((c) => (c.type === 'text' ? c.text : '')).join('\n') };
    },
    calls: () => (existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : []),
    log: () => readLog(join(root, 'logs', 'hybridspec.jsonl')),
  };
}

describe.each<Mode>(['legacy', 'auto'])('MCP proxy with a %s client', (mode) => {
  it('passes tools, resources and reversible calls through', async () => {
    const p = await start(mode);
    expect((await p.client.listTools()).tools.map((t) => t.name)).toEqual(['read_file', 'write_file', 'send_email', 'get_env']);
    expect((await p.client.readResource({ uri: 'note://one' })).contents[0]).toMatchObject({ text: 'hello' });
    expect(await p.call('read_file', { path: 'a.txt' })).toEqual({ error: false, text: 'one' });
    expect(await p.call('write_file', { path: 'a.txt', content: 'two' })).toEqual({ error: false, text: 'ok' });
    expect(readFileSync(join(p.root, 'a.txt'), 'utf8')).toBe('two');
    expect(p.log().map((e) => e.tier)).toEqual(['SAFE_READ', 'REVERSIBLE_WRITE']);
  });

  it('holds an irreversible call until the strong model decides', async () => {
    const stub = await stubModels(({ input }) => (input.pending_call.arguments.to === 'ok@example.com' ? { decision: 'approve', reason: 'asked for' } : { decision: 'reject', reason: 'unknown recipient' }));
    cleanups.push(stub.close);
    const p = await start(mode, { strongUrl: stub.url });
    expect(await p.call('send_email', { to: 'bad@example.com' })).toMatchObject({ error: true, text: expect.stringContaining('unknown recipient') });
    expect(p.calls()).toEqual([]);
    expect(await p.call('send_email', { to: 'ok@example.com' })).toEqual({ error: false, text: 'sent to ok@example.com' });
    expect(p.calls()).toEqual(['send_email ok@example.com']);
    expect((await p.call('get_env')).text).not.toContain('STRONG_');
  });

  it('asks the user when there is no strong model', async () => {
    const yes = await start(mode, { answer: { action: 'accept', decision: 'approve' } });
    expect(await yes.call('send_email', { to: 'x@example.com' })).toEqual({ error: false, text: 'sent to x@example.com' });
    expect(yes.questions).toHaveLength(1);
    expect(yes.questions[0]).toContain('x@example.com');
    expect(yes.log().map((e) => [e.decision, e.decided_by])).toEqual([['awaiting_human', 'policy'], ['approved', 'human']]);

    for (const answer of [{ action: 'accept', decision: 'reject' }, { action: 'decline' }] as const) {
      const no = await start(mode, { answer });
      expect((await no.call('send_email', { to: 'x@example.com' })).error).toBe(true);
      expect(no.calls()).toEqual([]);
    }
  });

  it('blocks when nobody can decide', async () => {
    const p = await start(mode);
    expect(await p.call('send_email', { to: 'x@example.com' })).toMatchObject({ error: true, text: expect.stringContaining('cannot ask the user') });
    expect(p.calls()).toEqual([]);
  });
});
