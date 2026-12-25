// A small MCP server used as the downstream side in proxy.test.ts.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { McpServer } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const text = (t) => ({ content: [{ type: 'text', text: t }] });
serveStdio(() => {
  const server = new McpServer({ name: 'fixture', version: '1.0.0' });
  const record = (name) => appendFileSync(process.env.CALLS, `${name}\n`);
  server.registerTool('read_file', { inputSchema: z.object({ path: z.string() }) }, ({ path }) => { record('read_file'); return text(readFileSync(path, 'utf8')); });
  server.registerTool('write_file', { inputSchema: z.object({ path: z.string(), content: z.string() }), annotations: { destructiveHint: true } }, ({ path, content }) => { record('write_file'); writeFileSync(path, content); return text('ok'); });
  server.registerTool('send_email', { inputSchema: z.object({ to: z.string() }) }, ({ to }) => { record(`send_email ${to}`); return text(`sent to ${to}`); });
  server.registerTool('get_env', { inputSchema: z.object({}) }, () => text(Object.keys(process.env).join(' ')));
  server.registerResource('note', 'note://one', {}, () => ({ contents: [{ uri: 'note://one', text: 'hello' }] }));
  return server;
});
