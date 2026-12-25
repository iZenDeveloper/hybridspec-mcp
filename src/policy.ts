import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parse } from 'yaml';
import { z } from 'zod';

const ruleTier = z.enum(['SAFE_READ', 'REVERSIBLE_WRITE', 'IRREVERSIBLE', 'AMBIGUOUS']);

const regex = z.string().transform((source, ctx) => {
  try {
    // JavaScript has no inline flags, so a leading (?i) is translated.
    return source.startsWith('(?i)') ? new RegExp(source.slice(4), 'si') : new RegExp(source, 's');
  } catch (e) {
    ctx.addIssue({ code: 'custom', message: `invalid regular expression: ${(e as Error).message}` });
    return z.NEVER;
  }
});

const flagList = z.array(z.string().startsWith('-')).default([]);

export interface CommandRule {
  tier: z.infer<typeof ruleTier>;
  special?: 'shell' | 'eval' | 'wrapper' | 'env' | 'xargs' | 'find' | 'cd' | 'interpreter' | 'package_manager' | 'npx' | undefined;
  /** Flags that force a tier, e.g. `{ IRREVERSIBLE: [--output] }`. Abbreviated long flags match too. */
  raise: Partial<Record<z.infer<typeof ruleTier>, string[]>>;
  /** When set, any flag not listed here (or in the other flag lists) makes the call ambiguous. */
  allow_flags?: string[] | undefined;
  /** Flags that take a value. */
  value_flags: string[];
  /** Flags whose value is a file the command writes. */
  write_flags: string[];
  /** Flags whose value is a script checked against `script_pattern`. */
  script_flags: string[];
  /** At least one of these flags must be present, otherwise the command is IRREVERSIBLE. */
  require_flags: string[];
  /** Flags whose value is the directory the command runs in. */
  cwd_flags: string[];
  /**
   * Which positional arguments are written to. `rest` skips the first. `scope` means the command may
   * write anywhere under its arguments, which may be globs.
   */
  writes: 'none' | 'all' | 'last' | 'rest' | 'scope';
  /** Tier when any positional argument is present. */
  args_tier?: z.infer<typeof ruleTier> | undefined;
  /** Every positional must match, otherwise the call is ambiguous. */
  args_pattern?: RegExp | undefined;
  /** The first positional (or each `script_flags` value) must match, otherwise the call is ambiguous. */
  script_pattern?: RegExp | undefined;
  /** Any argument matching this makes the call IRREVERSIBLE. */
  deny_args?: RegExp | undefined;
  /**
   * What to do with values only known at run time.
   * allow: no argument can change what the command does. guard: escalate if it could be a flag.
   * escalate: always escalate.
   */
  dynamic_args: 'allow' | 'guard' | 'escalate';
  /** Wrappers only: positionals before the wrapped command, e.g. the duration of `timeout`. */
  skip_args: number;
  subcommands?: Record<string, CommandRule> | undefined;
}

const commandRule: z.ZodType<CommandRule, unknown> = z.lazy(() =>
  z.preprocess(
    (v) => (typeof v === 'string' ? { tier: v } : v),
    z.strictObject({
      tier: ruleTier.default('AMBIGUOUS'),
      special: z
        .enum(['shell', 'eval', 'wrapper', 'env', 'xargs', 'find', 'cd', 'interpreter', 'package_manager', 'npx'])
        .optional(),
      raise: z.partialRecord(ruleTier, z.array(z.string().startsWith('-'))).default({}),
      allow_flags: z.array(z.string().startsWith('-')).optional(),
      value_flags: flagList,
      write_flags: flagList,
      script_flags: flagList,
      require_flags: flagList,
      cwd_flags: flagList,
      writes: z.enum(['none', 'all', 'last', 'rest', 'scope']).default('none'),
      args_tier: ruleTier.optional(),
      args_pattern: regex.optional(),
      script_pattern: regex.optional(),
      deny_args: regex.optional(),
      dynamic_args: z.enum(['allow', 'guard', 'escalate']).default('guard'),
      skip_args: z.int().min(0).default(0),
      subcommands: z.record(z.string(), commandRule).optional(),
    }),
  ),
);

const toolRule = z
  .strictObject({
    match: regex,
    tier: ruleTier.optional(),
    kind: z.enum(['file_write', 'patch', 'shell', 'http', 'sql']).optional(),
  })
  .refine((r) => (r.tier === undefined) !== (r.kind === undefined), 'set exactly one of "tier" or "kind"');

const policySchema = z.strictObject({
  version: z.literal(1),
  ambiguous: z.enum(['fast_model', 'escalate']).default('fast_model'),
  escalation: z
    .strictObject({
      mode: z.enum(['strong_model', 'human']).default('strong_model'),
      human_fallback: z.boolean().default(true),
    })
    .prefault({}),
  batch_verify: z.strictObject({ every_n_writes: z.int().min(0).default(0) }).prefault({}),
  workspace: z.strictObject({ protected_paths: z.array(z.string()).default([]) }).prefault({}),
  limits: z
    .strictObject({
      model_timeout_ms: z.int().positive().default(60_000),
      tool_timeout_ms: z.int().positive().default(600_000),
      review_diff_chars: z.int().positive().default(12_000),
      review_history_steps: z.int().positive().default(20),
      baseline_context_tokens: z.int().positive().default(128_000),
    })
    .prefault({}),
  argument_names: z.strictObject({
    path: z.array(z.string()),
    command: z.array(z.string()),
    cwd: z.array(z.string()),
    patch: z.array(z.string()),
    sql: z.array(z.string()),
    http_method: z.array(z.string()),
    http_body: z.array(z.string()),
  }),
  tools: z.array(toolRule),
  shell: z.strictObject({
    env_deny: z.array(regex),
    env_allow: z.array(regex),
    script_name_deny: regex,
    commands: z.record(z.string(), commandRule),
  }),
});

export type Policy = z.infer<typeof policySchema>;

export const DEFAULT_POLICY_PATH = fileURLToPath(new URL('../policy.yaml', import.meta.url));

export function parsePolicy(source: string, name = 'policy'): Policy {
  const result = policySchema.safeParse(parse(source));
  if (!result.success) throw new Error(`${name} is invalid:\n${z.prettifyError(result.error)}`);
  return result.data;
}

export function loadPolicy(path = DEFAULT_POLICY_PATH): Policy {
  return parsePolicy(readFileSync(path, 'utf8'), path);
}
