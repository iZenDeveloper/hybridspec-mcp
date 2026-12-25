export const TIERS = ['SAFE_READ', 'REVERSIBLE_WRITE', 'IRREVERSIBLE'] as const;
export type Tier = (typeof TIERS)[number];

/** What the rules can say. AMBIGUOUS never leaves the classifier: it is resolved to a Tier. */
export type RuleTier = Tier | 'AMBIGUOUS';

export interface ToolCall {
  tool: string;
  args: Record<string, unknown>;
  /** Hints published by the downstream MCP server. Untrusted: they can raise a tier, never lower it. */
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}

export interface Classification {
  tier: Tier;
  /** Human-readable reasons, most severe first. */
  reasons: string[];
  /** `rule`: policy.yaml decided. `fast_model`: no rule matched. `fail_closed`: nothing could decide. */
  source: 'rule' | 'fast_model' | 'fail_closed';
  /** Absolute paths the call will write, when they are known. */
  writes: string[];
}

export interface Usage {
  prompt: number;
  completion: number;
}

export type DecisionKind = 'executed' | 'approved' | 'modified' | 'rejected' | 'awaiting_human';

export interface ToolOutcome {
  text: string;
  isError: boolean;
}

const SEVERITY: Record<RuleTier, number> = { SAFE_READ: 0, REVERSIBLE_WRITE: 1, AMBIGUOUS: 2, IRREVERSIBLE: 3 };

export function worst(a: RuleTier, b: RuleTier): RuleTier {
  return SEVERITY[a] >= SEVERITY[b] ? a : b;
}
