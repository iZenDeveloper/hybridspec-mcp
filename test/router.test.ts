import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { redact, redactValue } from '../src/logger.js';
import { parseVerdict, Router } from '../src/router.js';
import { stubModels } from './helpers.js';

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

describe('Router', () => {
  it('sends each role to its own endpoint, model and key, and tracks tokens and latency', async () => {
    const stub = await stubModels(({ model }) => (model === 'f' ? { tier: 'SAFE_READ', reason: 'x' } : { decision: 'approve', reason: 'x' }));
    close = stub.close;
    const router = Router.fromEnv({ FAST_MODEL: 'f', FAST_BASE_URL: stub.url, STRONG_MODEL: 's', STRONG_BASE_URL: `${stub.url}/`, STRONG_API_KEY: 'k' });
    await router.classify({ tool: 't', args: {} }, []);
    await router.review({ call: { tool: 't', args: {} }, reasons: [], history: [], diff: '', unverifiedWrites: [] });
    expect(stub.requests.map((r) => [r.model, r.headers['authorization']])).toEqual([['f', undefined], ['s', 'Bearer k']]);
    for (const role of ['fast', 'strong'] as const) {
      expect(router.stats[role]).toMatchObject({ calls: 1, failures: 0, prompt: 100, completion: 10 });
      expect(router.stats[role].latencyMs).toBeGreaterThan(0);
    }
  });

  it('retries server errors but not client errors', async () => {
    let n = 0;
    const stub = await stubModels(() => (n++ === 0 ? 503 : { tier: 'SAFE_READ', reason: 'x' }));
    close = stub.close;
    const router = new Router({ fast: { model: 'f', baseUrl: stub.url } });
    await router.classify({ tool: 't', args: {} }, []);
    expect(n).toBe(2);
  });

  it('refuses a model without a valid URL', () => {
    expect(() => Router.fromEnv({ FAST_MODEL: 'f' })).toThrow(/FAST_BASE_URL/);
    expect(Router.fromEnv({}).has('strong')).toBe(false);
  });
});

describe('parseVerdict', () => {
  const schema = z.object({ ok: z.boolean() });
  it.each<[string, unknown]>([
    ['{"ok":true}', { ok: true }], ['```json\n{"ok":true}\n```', { ok: true }], ['<think>{"ok":true}</think>{"ok":false}', { ok: false }], ['Verdict: {"ok":false}.', { ok: false }],
    ['{"ok":true}{"ok":false}', undefined], ['{"note":"{\\"ok\\":true}"}', undefined], ['{"ok":"yes"}', undefined], ['', undefined], ['{', undefined],
  ])('%s', (text, expected) => expect(parseVerdict(text, schema)).toEqual(expected));
});

describe('redaction', () => {
  it.each([
    ['API_KEY=abc123def456', 'abc123def456'], ['Authorization: Bearer abcdefghijkl', 'abcdefghijkl'], ['postgres://u:hunter2@db/x', 'hunter2'], ['password: "correct-horse"', 'correct-horse'],
    ['-----BEGIN RSA PRIVATE KEY-----\nMIIE\n-----END RSA PRIVATE KEY-----', 'MIIE'],
  ])('%s', (text, secret) => expect(redact(text)).not.toContain(secret));

  it('leaves ordinary code alone', () => {
    const code = 'function f(token: string) { const password = getPassword(); return tokens.length; }';
    expect(redact(code)).toBe(code);
  });

  it('hides values by key', () => {
    expect(redactValue({ url: 'x', auth: { password: 'pw', api_key: 'k' } })).toEqual({ url: 'x', auth: { password: '[REDACTED]', api_key: '[REDACTED]' } });
  });
});
