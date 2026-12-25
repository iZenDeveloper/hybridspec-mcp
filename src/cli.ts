#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { parseArgs, parseEnv } from 'node:util';
import { CheckpointStore } from './checkpoint.js';
import { Classifier } from './classifier.js';
import { Interceptor } from './interceptor.js';
import { AuditLogger, readLog, summarise } from './logger.js';
import { DEFAULT_POLICY_PATH, loadPolicy } from './policy.js';
import { connectDownstream, serveProxy } from './proxy.js';
import { Router } from './router.js';
import { Workspace } from './workspace.js';

const HELP = `hybridspec: irreversibility-aware proxy for MCP tool calls

  hybridspec proxy [options] -- <command> [args...]   run an MCP server behind the proxy
  hybridspec classify [options] '<shell command>'     show the tier of a shell command (rules only)
  hybridspec classify [options] --tool <name> '<json arguments>'
  hybridspec stats [options]                          summarise the audit log
  hybridspec checkpoints [options]                    list checkpoints
  hybridspec rollback [options] <id> [--yes]          show, or with --yes perform, a rollback

Options
  --workspace <dir>   directory the agent works in (default: current directory)
  --policy <file>     policy file (default: the one shipped with this package)
  --log <file>        audit log (default: <workspace>/logs/hybridspec.jsonl)
  --env-file <file>   file with FAST_* and STRONG_* settings (default: ./.env if present)
  --task <text>       what the agent was asked to do; helps the strong model judge
`;

async function main(argv: string[]): Promise<number> {
  const separator = argv.indexOf('--');
  const own = separator === -1 ? argv : argv.slice(0, separator);
  const target = separator === -1 ? [] : argv.slice(separator + 1);
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      workspace: { type: 'string', default: process.cwd() },
      policy: { type: 'string', default: DEFAULT_POLICY_PATH },
      log: { type: 'string' },
      'env-file': { type: 'string' },
      task: { type: 'string' },
      tool: { type: 'string' },
      yes: { type: 'boolean', default: false },
      help: { type: 'boolean', short: 'h', default: false },
    },
  });
  const [command, argument] = positionals;
  if (values.help || !command) {
    process.stdout.write(HELP);
    return values.help ? 0 : 2;
  }

  const logPath = resolve(values.workspace, values.log ?? 'logs/hybridspec.jsonl');
  const open = () => {
    const policy = loadPolicy(values.policy);
    return { policy, workspace: new Workspace(values.workspace, policy.workspace.protected_paths, [resolve(values.policy), logPath]) };
  };

  switch (command) {
    case 'proxy': {
      if (!target.length) throw new Error('proxy needs a server command after "--"');
      const { policy, workspace } = open();
      const router = Router.fromEnv(modelSettings(values['env-file']), policy.limits);
      warnAboutSetup(workspace, router, logPath);
      const interceptor = new Interceptor({ policy, workspace, router, logger: new AuditLogger(logPath), task: values.task });
      const downstream = await connectDownstream({ command: target[0]!, args: target.slice(1), cwd: workspace.root, env: process.env });
      await serveProxy(downstream, interceptor, { toolTimeoutMs: policy.limits.tool_timeout_ms });
      return 0;
    }
    case 'classify': {
      if (argument === undefined) throw new Error('nothing to classify');
      const { policy, workspace } = open();
      const call = values.tool ? { tool: values.tool, args: JSON.parse(argument) as Record<string, unknown> } : { tool: 'bash', args: { command: argument } };
      const { tier, reasons } = new Classifier(policy, workspace).classifyByRules(call);
      process.stdout.write(`${tier}\n${reasons.map((r) => `  ${r}\n`).join('')}`);
      return 0;
    }
    case 'stats': {
      const m = summarise(readLog(logPath));
      process.stdout.write(
        `steps                 ${m.steps}\n` +
          `  SAFE_READ           ${m.byTier.SAFE_READ}\n  REVERSIBLE_WRITE    ${m.byTier.REVERSIBLE_WRITE}\n  IRREVERSIBLE        ${m.byTier.IRREVERSIBLE}\n` +
          `escalations           ${m.escalations} (${m.approved} approved, ${m.modified} modified, ${m.rejected} rejected)\n` +
          `strong-model tokens   ${m.strongTokens}, against an estimated ${m.baselineTokens} with the strong model on every step (${m.reductionPct.toFixed(1)}% less)\n`,
      );
      return 0;
    }
    case 'checkpoints': {
      for (const c of checkpointStore(open().workspace, logPath).list()) process.stdout.write(`${c.id}  ${c.label}\n`);
      return 0;
    }
    case 'rollback': {
      if (!argument) throw new Error('rollback needs a checkpoint id; see "hybridspec checkpoints"');
      const store = checkpointStore(open().workspace, logPath);
      const plan = values.yes ? (await store.rollback(argument)) : { plan: await store.plan(argument), undo: null };
      const { restore, remove, head } = plan.plan;
      const verb = values.yes ? '' : 'would ';
      for (const f of restore) process.stdout.write(`${verb}restore ${f}\n`);
      for (const f of remove) process.stdout.write(`${verb}remove  ${f}\n`);
      if (head) process.stdout.write(`${verb}move HEAD from ${head.from?.slice(0, 10) ?? 'none'} to ${head.to?.slice(0, 10) ?? 'none'}\n`);
      process.stdout.write(plan.undo ? `Done. To undo this: hybridspec rollback ${plan.undo.id} --yes\n` : 'Nothing changed yet. Add --yes to do it.\n');
      return 0;
    }
    default:
      throw new Error(`unknown command "${command}"; see --help`);
  }
}

function checkpointStore(workspace: Workspace, logPath: string): CheckpointStore {
  return new CheckpointStore(workspace, [logPath]);
}

/** Only this proxy's own settings are taken from the file; a project's .env often holds unrelated secrets. */
function modelSettings(file: string | undefined): NodeJS.ProcessEnv {
  const path = file ?? '.env';
  if (!existsSync(path)) {
    if (file) throw new Error(`no such file: ${file}`);
    return process.env;
  }
  const parsed = Object.entries(parseEnv(readFileSync(path, 'utf8'))).filter(([k]) => /^(FAST|STRONG)_/.test(k));
  return { ...Object.fromEntries(parsed), ...process.env };
}

function warnAboutSetup(workspace: Workspace, router: Router, logPath: string): void {
  const warn = (text: string): void => void process.stderr.write(`hybridspec: ${text}\n`);
  if (!router.has('strong')) warn('STRONG_MODEL is not set; irreversible calls will go to you, or be blocked if this client cannot ask');
  if (!router.has('fast')) warn('FAST_MODEL is not set; calls no rule covers count as irreversible');
  if (!workspace.gitDir) return warn(`${workspace.root} is not a git repository; every write will escalate`);
  if (workspace.relative(logPath) === null) return;
  try {
    execFileSync('git', ['check-ignore', '-q', logPath], { cwd: workspace.root, stdio: 'ignore' });
  } catch {
    warn(`${workspace.relative(logPath)} is not in .gitignore, so the agent may commit it`);
  }
}

main(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: Error) => {
    process.stderr.write(`hybridspec: ${e.message}\n`);
    process.exit(1);
  },
);
