import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { acceptedContent, type CallToolResult, type ClientCapabilities, CLIENT_CAPABILITIES_META_KEY, createRequestStateCodec, inputRequired, Server, type ServerCapabilities } from '@modelcontextprotocol/server';
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';
import type { Interceptor } from './interceptor.js';
import type { ToolCall } from './types.js';

const IDENTITY = { name: 'hybridspec-mcp', version: '0.1.0' };
const APPROVAL_TTL_SECONDS = 3600;

const approvalForm = z.object({
  decision: z.enum(['reject', 'approve']).describe('Run this call?'),
});

interface ApprovalState {
  id: string;
  call: string;
}

export interface Downstream {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export async function connectDownstream(target: Downstream): Promise<Client> {
  // 'auto' talks to both 2025-era and 2026-07-28 servers.
  const client = new Client(IDENTITY, { versionNegotiation: { mode: 'auto' } });
  const env = Object.fromEntries(
    // The tool server has no business seeing the reviewer's credentials.
    Object.entries(target.env).filter((e): e is [string, string] => e[1] !== undefined && !/^(FAST|STRONG)_(MODEL|BASE_URL|API_KEY)$/.test(e[0])),
  );
  await client.connect(new StdioClientTransport({ command: target.command, args: target.args, cwd: target.cwd, env }));
  return client;
}

/** Builds the MCP server the agent talks to. Tool calls go through the interceptor; the rest is passed on. */
export function createProxyServer(downstream: Client, interceptor: Interceptor, options: { toolTimeoutMs: number }): Server {
  const offered = downstream.getServerCapabilities() ?? {};
  const capabilities: ServerCapabilities = { tools: { listChanged: true } };
  if (offered.resources) capabilities.resources = { listChanged: true };
  if (offered.prompts) capabilities.prompts = { listChanged: true };
  if (offered.completions) capabilities.completions = {};

  const codec = createRequestStateCodec<ApprovalState>({ key: randomBytes(32), ttlSeconds: APPROVAL_TTL_SECONDS });
  const openQuestions = new Set<string>();
  const instructions = downstream.getInstructions();
  const server = new Server(IDENTITY, {
    capabilities,
    ...(instructions ? { instructions } : {}),
    requestState: { verify: codec.verify },
  });

  const annotations = new Map<string, ToolCall['annotations']>();
  let baselineAdded = false;
  const listTools = async () => {
    const list = await downstream.listTools();
    annotations.clear();
    for (const t of list.tools) annotations.set(t.name, t.annotations);
    if (!baselineAdded) interceptor.addBaselineContext(JSON.stringify(list.tools));
    baselineAdded = true;
    return list.tools;
  };
  server.setRequestHandler('tools/list', async () => ({ tools: await listTools() }));

  server.setRequestHandler('tools/call', async (request, ctx) => {
    const { name, arguments: args = {} } = request.params;
    // A client may call a tool without listing first, and the hints are needed either way.
    if (!annotations.has(name)) await listTools();
    const call: ToolCall = { tool: name, args };
    const hints = annotations.get(name);
    if (hints) call.annotations = hints;

    // 2026-07-28 clients state their capabilities on every request, older ones once at the start.
    const envelope = ctx.mcpReq.envelope as { [CLIENT_CAPABILITIES_META_KEY]?: ClientCapabilities } | undefined;
    const clientCapabilities = envelope?.[CLIENT_CAPABILITIES_META_KEY] ?? server.getClientCapabilities();
    const fingerprint = createHash('sha256').update(JSON.stringify([name, args])).digest('hex');
    const state = ctx.mcpReq.requestState<ApprovalState>();
    let humanAnswer: 'approve' | 'reject' | undefined;
    if (state) {
      // An approval is for one call with these exact arguments, and works once.
      const valid = state.call === fingerprint && openQuestions.delete(state.id);
      if (!valid) return blocked('Not executed: this approval does not belong to this call, or was already used.');
      humanAnswer = acceptedContent(ctx.mcpReq.inputResponses, 'approval', approvalForm)?.decision ?? 'reject';
    }

    const handled = await interceptor.handle<CallToolResult>(
      call,
      async (approved) => {
        const result = await downstream.callTool(
          { name: approved.tool, arguments: approved.args },
          { signal: ctx.mcpReq.signal, timeout: options.toolTimeoutMs },
        );
        return { result, outcome: { text: textOf(result), isError: result.isError ?? false } };
      },
      { canAskHuman: Boolean(clientCapabilities?.elicitation), ...(humanAnswer ? { humanAnswer } : {}) },
    );

    if (handled.kind === 'blocked') return blocked(handled.message);
    if (handled.kind === 'ask_human') {
      const id = randomUUID();
      openQuestions.add(id);
      return inputRequired({
        inputRequests: { approval: inputRequired.elicit({ message: handled.question, requestedSchema: approvalForm }) },
        requestState: await codec.mint({ id, call: fingerprint }),
      });
    }
    if (!handled.notice) return handled.result;
    return { ...handled.result, content: [...handled.result.content, { type: 'text' as const, text: `[hybridspec] ${handled.notice}` }] };
  });

  // Reading resources and prompts has no side effects in MCP, so these go straight through.
  if (offered.resources) {
    server.setRequestHandler('resources/list', (r) => downstream.request({ method: 'resources/list', params: r.params }));
    server.setRequestHandler('resources/templates/list', (r) => downstream.request({ method: 'resources/templates/list', params: r.params }));
    server.setRequestHandler('resources/read', (r) => downstream.request({ method: 'resources/read', params: r.params }));
    downstream.setNotificationHandler('notifications/resources/list_changed', () => server.sendResourceListChanged());
  }
  if (offered.prompts) {
    server.setRequestHandler('prompts/list', (r) => downstream.request({ method: 'prompts/list', params: r.params }));
    server.setRequestHandler('prompts/get', (r) => downstream.request({ method: 'prompts/get', params: r.params }));
    downstream.setNotificationHandler('notifications/prompts/list_changed', () => server.sendPromptListChanged());
  }
  if (offered.completions) {
    server.setRequestHandler('completion/complete', (r) => downstream.request({ method: 'completion/complete', params: r.params }));
  }
  downstream.setNotificationHandler('notifications/tools/list_changed', () => {
    annotations.clear();
    return server.sendToolListChanged();
  });
  return server;
}

/** Runs until the client or the downstream server goes away. */
export async function serveProxy(downstream: Client, interceptor: Interceptor, options: { toolTimeoutMs: number }): Promise<void> {
  const handle = serveStdio(() => createProxyServer(downstream, interceptor, options), {
    onerror: (e) => process.stderr.write(`hybridspec: ${e.message}\n`),
  });
  await new Promise<void>((resolve) => {
    downstream.onclose = () => {
      process.stderr.write('hybridspec: the tool server has exited\n');
      resolve();
    };
    process.stdin.once('end', resolve);
    process.stdin.once('close', resolve);
    process.once('SIGINT', resolve);
    process.once('SIGTERM', resolve);
  });
  delete downstream.onclose;
  await handle.close();
  await downstream.close();
}

function blocked(message: string): CallToolResult {
  return { content: [{ type: 'text', text: message }], isError: true };
}

function textOf(result: CallToolResult): string {
  return result.content.map((c) => (c.type === 'text' ? c.text : `[${c.type}]`)).join('\n');
}
