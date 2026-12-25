# HybridSpec-MCP

A proxy that sits between a coding agent and its MCP tools. Safe and undoable tool calls run at once. Calls that cannot be undone stop until a stronger model, or you, approves them.

The idea is to let a cheap model drive the agent and spend frontier-model tokens only where a mistake is permanent. It is inspired by [HybridSpec-CUA](https://arxiv.org/abs/2612.00870) and is not affiliated with its authors.

| Tier | Examples | What happens |
| --- | --- | --- |
| `SAFE_READ` | `read_file`, `grep`, `git diff`, HTTP GET | Runs immediately |
| `REVERSIBLE_WRITE` | `write_file`, `mkdir`, `npm test`, `git commit` | Takes a git checkpoint, then runs |
| `IRREVERSIBLE` | `rm`, `git push`, deploys, `DROP TABLE`, HTTP POST, sending messages | Halts. `STRONG_MODEL` sees the call, recent steps and the diff, then approves, modifies or rejects |

## Try it

```sh
npm install
npm run demo     # 10-step task in a throwaway repository; needs no API key
npm test
```

Running the proxy needs Node.js 20.12 or later. The test suite needs Node.js 22.12 or later, because the current Vitest does.

The demo's agent steps and both models are scripted. The classification, checkpoints, tests, `git push` (to a local repository) and deploy (a file copy) really happen. `npm run demo -- --live` uses the models from `.env` for the decisions.

## Set up

1. Build: `npm install && npm run build`
2. Copy `.env.example` to `.env` and fill in the two models. Any OpenAI-compatible endpoint works. Both are optional:
   - Without `STRONG_MODEL`, irreversible calls are put to you if your MCP client supports elicitation, and blocked otherwise.
   - Without `FAST_MODEL`, calls that no rule covers count as irreversible.
3. Add `logs/` to the `.gitignore` of the project the agent works on. The audit log is written there.

### In an MCP client

Put the proxy in front of the server you already use. Everything after `--` is that server's normal command.

```json
{
  "mcpServers": {
    "filesystem": {
      "command": "node",
      "args": [
        "/path/to/hybridspec-mcp/dist/cli.js", "proxy",
        "--workspace", "/path/to/project",
        "--env-file", "/path/to/hybridspec-mcp/.env",
        "--",
        "npx", "-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"
      ]
    }
  }
}
```

**Only calls that go through the proxy are checked.** If your agent has its own built-in shell or file tools, turn them off or it can go around the proxy. Wrap each MCP server separately.

`--task "what you asked for"` gives the reviewer your intent. Without it, the strong model has to judge from the agent's steps alone.

### With LiteLLM

As the model gateway, point both roles at LiteLLM and use the model names from its `model_list`:

```sh
FAST_MODEL=your-cheap-model
FAST_BASE_URL=http://localhost:4000/v1
FAST_API_KEY=sk-...
STRONG_MODEL=your-frontier-model
STRONG_BASE_URL=http://localhost:4000/v1
STRONG_API_KEY=sk-...
```

As the MCP gateway, register the proxy as a stdio server in LiteLLM's `config.yaml`. LiteLLM starts stdio servers only when `LITELLM_ENABLE_MCP_STDIO=true` is set in its environment.

```yaml
mcp_servers:
  filesystem:
    transport: "stdio"
    command: "node"
    args: ["/path/to/hybridspec-mcp/dist/cli.js", "proxy", "--workspace", "/path/to/project", "--env-file", "/path/to/hybridspec-mcp/.env", "--", "npx", "-y", "@modelcontextprotocol/server-filesystem", "/path/to/project"]
```

## Commands

```sh
node dist/cli.js classify 'ls && rm -rf ./build'            # what would happen, using rules only
node dist/cli.js classify --tool create_issue '{}'
node dist/cli.js stats --workspace /path/to/project         # totals from the audit log
node dist/cli.js checkpoints --workspace /path/to/project
node dist/cli.js rollback <id> --workspace /path/to/project # shows the plan; add --yes to do it
```

A rollback restores files, HEAD and the staging area, and prints the command that undoes it.

## How it decides

1. **Rules.** `policy.yaml` maps tool names, commands, subcommands and flags to tiers. Shell commands go through a real parser, so every command in a line is judged, including those inside pipes, `$(...)`, heredocs, `bash -c`, `xargs`, `find -exec` and `package.json` scripts. The worst one decides.
2. **Fast model.** Only for calls no rule covers. It cannot overrule a rule.
3. **Strong model or you.** For everything irreversible.

When something is unclear, it stops. Shell syntax the parser does not model, a command name that is only known at run time, a write outside the workspace, a failed checkpoint, a model error and an unclear answer all count as irreversible.

To change the rules, copy `policy.yaml`, edit it and pass `--policy your-policy.yaml`. Two settings to know:

- `escalation.mode: human` sends every irreversible call to you instead of the strong model.
- `batch_verify.every_n_writes: 5` also has the strong model review the diff every 5 writes. By default it sees unreviewed writes only at the next escalation.

## Reading the numbers

Each call adds one line to `logs/hybridspec.jsonl`: tier, reasons, decision, model used, checkpoint, latency and tokens.

`strong_tokens` is what the endpoint reported. `est_baseline_strong_tokens` is an **estimate** of one strong-model turn for that step: tool definitions, earlier calls and results, and the call itself, at 4 characters per token. Your agent's system prompt and chat are not visible to the proxy, so they are left out. It counts tokens, not money, and ignores prompt caching. Tokens used by the agent's own model are not visible here either.

Escalations have a fixed cost, so short tasks with several of them save little. Savings grow with the number of steps between escalations.

## Limits

- **This is not a sandbox.** It judges what a command says, not what a program does. `npm test` is allowed, and test code can do anything. Use a container for untrusted code.
- **GET counts as safe**, as is usual. An agent that has read a secret could put it in a URL. URLs containing variables or command output are halted; a secret typed out in the URL is not recognised.
- **Checkpoints cover the git workspace only.** Files git ignores are saved only if the call names them. Git may prune old checkpoints after about two weeks.
- **The strong model can be wrong**, or be misled by text in the files it reviews. It is told to treat that text as data, but this is a mitigation and not a guarantee.
- **Prompts leave your machine.** The strong model receives tool arguments, recent results and diffs. Common credential formats are removed first, on a best-effort basis.
- Shell analysis is for POSIX shells and bash. PowerShell and `cmd` tools count as ambiguous.
- The proxy speaks MCP over stdio. Requests from the tool server to the client (sampling, elicitation) are not passed on.

## Code

| File | Role |
| --- | --- |
| `src/shell.ts` | Shell parser |
| `src/classifier.ts` | Tiers for tools, shell commands, HTTP and SQL |
| `src/workspace.ts` | Which paths may be written |
| `src/checkpoint.ts` | Snapshots, diffs, rollback |
| `src/router.ts` | Both models, prompts, token and latency counts |
| `src/interceptor.ts` | The flow: classify, checkpoint, escalate, execute, log |
| `src/proxy.ts` | MCP server and client around the interceptor |
| `src/logger.ts` | Audit log, metrics, redaction |

`test/bash-fuzz.ts` runs random command lines in real bash with harmless stand-ins for `rm` and `git push`, and fails if one gets past the classifier. Raise the count in `test/classifier.test.ts` after changing the parser.
