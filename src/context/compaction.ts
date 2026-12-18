import { z } from 'zod';

import type { AgentCapabilities } from '../core/agent/provider.js';
import type { StepAttemptRecord } from '../persistence/run-store.js';

/**
 * When to stop continuing a provider session and start a fresh one with a
 * compacted summary instead. There is no universal context-window size: the
 * limit comes from the configured window of the provider (or what its
 * adapter reports), times `triggerRatio`; if neither is known, from the
 * configured `maxSessionTokens` budget.
 */
export const CompactionConfigSchema = z.strictObject({
  enabled: z.boolean().default(true),
  /** Compact once the estimated session reaches this share of the context window. */
  triggerRatio: z.number().min(0.1).max(0.95).default(0.6),
  /** Budget for a continued session when the provider's window is unknown. */
  maxSessionTokens: z.number().int().min(1000).max(10_000_000).default(100_000),
  /** Context window per provider id (depends on the model you use). */
  contextWindows: z.record(z.string(), z.number().int().min(1000)).default({}),
});
export type CompactionConfig = z.output<typeof CompactionConfigSchema>;

export type CompactionDecision =
  | { readonly compact: false; readonly sessionTokens: number; readonly limit: number }
  | {
      readonly compact: true;
      readonly reason: string;
      readonly sessionTokens: number;
      readonly limit: number;
    };

export function decideCompaction(input: {
  readonly providerId: string;
  readonly capabilities: Pick<AgentCapabilities, 'sessionResume' | 'contextWindowTokens'>;
  readonly sessionTokens: number;
  readonly config: CompactionConfig;
}): CompactionDecision {
  const { config, sessionTokens } = input;
  const window = config.contextWindows[input.providerId] ?? input.capabilities.contextWindowTokens;
  const limit =
    window === undefined ? config.maxSessionTokens : Math.floor(window * config.triggerRatio);
  if (!input.capabilities.sessionResume) {
    return {
      compact: true,
      reason: `${input.providerId} cannot resume sessions`,
      sessionTokens,
      limit,
    };
  }
  if (!config.enabled || sessionTokens < limit) return { compact: false, sessionTokens, limit };
  return {
    compact: true,
    reason:
      window === undefined
        ? `session is ~${String(sessionTokens)} tokens, over the configured maxSessionTokens of ${String(limit)}`
        : `session is ~${String(sessionTokens)} tokens, over ${String(config.triggerRatio)} of the ${String(window)}-token context window of ${input.providerId}`,
    sessionTokens,
    limit,
  };
}

/**
 * Estimated size of a continued provider session: the agent turns of
 * `steps` since the session last started fresh, on `providerId`.
 *
 * Each turn adds its prompt (from the context manifest, else 0) and its
 * reported output tokens. Providers that report input tokens give a second
 * estimate (the largest reported input per turn, which for coding CLIs also
 * counts tool results); the larger of the two is used, so compaction errs
 * on the early side.
 */
export function estimateSessionTokens(
  attempts: readonly StepAttemptRecord[],
  lineage: { readonly steps: readonly string[]; readonly providerId: string },
): { tokens: number; turns: number } {
  const turns: StepAttemptRecord[] = [];
  for (let i = attempts.length - 1; i >= 0; i -= 1) {
    const attempt = attempts[i];
    if (
      !attempt ||
      !lineage.steps.includes(attempt.stepId) ||
      attempt.agent?.providerId !== lineage.providerId
    )
      continue;
    if (attempt.agent.sessionId === undefined && attempt.status !== 'succeeded') continue; // never reached the provider
    turns.unshift(attempt);
    // The turn that opened the session ends the lineage; without a manifest, keep counting (conservative).
    if (attempt.context?.session.mode === 'fresh') break;
  }
  let summed = 0;
  let reported = 0;
  for (const turn of turns) {
    summed += (turn.context?.budget.usedTokens ?? 0) + (turn.agent?.usage?.outputTokens ?? 0);
    const usage = turn.agent?.usage;
    if (usage) reported = Math.max(reported, usage.inputTokens + (usage.cacheReadInputTokens ?? 0));
  }
  return { tokens: Math.max(summed, reported), turns: turns.length };
}
