import type { TokenUsage } from './response.js';

/**
 * Per-model usage and session cost attribution.
 *
 * Some CLIs report usage as totals for the whole session rather than for one call:
 * Claude Code's `total_cost_usd` and `modelUsage` come from a cost tracker that is
 * restored when a session is resumed, so a resumed call can report the earlier
 * calls' spend again. Providers put such totals in `TokenUsage.session`; the
 * engine then attributes each call only its increment (`attributeSessionUsage`),
 * so summing attempts never counts a session's earlier spend twice.
 */

/** Token counts (and the provider's cost, when given) for one model. */
export interface ModelUsage {
  readonly model: string;
  /** Input tokens not read from or written to the prompt cache. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
  /** Of the cache writes, those with the 1-hour lifetime, when the provider says. */
  readonly cacheCreation1hInputTokens?: number;
  readonly costUsd?: number;
}

/** Totals as the provider reported them, which may span earlier calls in the session. */
export interface SessionUsageTotals {
  readonly costUsd?: number;
  readonly models: readonly ModelUsage[];
  /**
   * Tokens the provider reported for the last turn of this call alone. Used to tell
   * totals carried over from earlier calls from totals that restarted at this call.
   */
  readonly turnTokens?: number;
}

/**
 * How an attempt's usage was derived:
 * - `provider`: the provider reported the call's own usage (no subtraction needed);
 * - `invocation`: the reported totals cover only this call (fresh session, or the first
 *   call seen in it);
 * - `session-delta`: the totals included earlier calls of the session, which were subtracted;
 * - `session-restarted`: the session was resumed but the totals started over, so they
 *   were taken as they are.
 */
export type UsageAttribution = 'provider' | 'invocation' | 'session-delta' | 'session-restarted';

/** How the provider account is billed, when the provider says. */
export type UsageBilling = 'api-key' | 'subscription';

/** Tokens a model processed, counting cache reads and writes. */
export function modelTokens(usage: ModelUsage): number {
  return (
    usage.inputTokens +
    usage.outputTokens +
    usage.cacheReadInputTokens +
    usage.cacheCreationInputTokens
  );
}

const COUNTERS = [
  'inputTokens',
  'outputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
] as const;

/**
 * True when `current` contains `previous`: every counter of every earlier model kept
 * growing, and the new totals exceed the old ones by at least this call's last turn.
 * Totals that restarted at this call fail the second test unless this call alone
 * used more than the whole session before it, beyond its last turn.
 */
export function carriesOver(previous: SessionUsageTotals, current: SessionUsageTotals): boolean {
  if (previous.models.length === 0 || current.models.length === 0) return false;
  const now = new Map(current.models.map((m) => [m.model, m]));
  for (const before of previous.models) {
    const after = now.get(before.model);
    if (!after || COUNTERS.some((key) => after[key] < before[key])) return false;
  }
  if (
    previous.costUsd !== undefined &&
    current.costUsd !== undefined &&
    current.costUsd + 1e-9 < previous.costUsd
  )
    return false;
  const grown =
    current.models.reduce((sum, m) => sum + modelTokens(m), 0) -
    previous.models.reduce((sum, m) => sum + modelTokens(m), 0);
  return grown >= (current.turnTokens ?? 1);
}

function subtractModels(
  current: readonly ModelUsage[],
  previous: readonly ModelUsage[],
): ModelUsage[] {
  const before = new Map(previous.map((m) => [m.model, m]));
  const result: ModelUsage[] = [];
  for (const model of current) {
    const prior = before.get(model.model);
    const delta: ModelUsage = {
      model: model.model,
      inputTokens: Math.max(0, model.inputTokens - (prior?.inputTokens ?? 0)),
      outputTokens: Math.max(0, model.outputTokens - (prior?.outputTokens ?? 0)),
      cacheReadInputTokens: Math.max(
        0,
        model.cacheReadInputTokens - (prior?.cacheReadInputTokens ?? 0),
      ),
      cacheCreationInputTokens: Math.max(
        0,
        model.cacheCreationInputTokens - (prior?.cacheCreationInputTokens ?? 0),
      ),
      ...(model.cacheCreation1hInputTokens !== undefined && {
        cacheCreation1hInputTokens: Math.max(
          0,
          model.cacheCreation1hInputTokens - (prior?.cacheCreation1hInputTokens ?? 0),
        ),
      }),
      ...(model.costUsd !== undefined && {
        costUsd: Math.max(0, model.costUsd - (prior?.costUsd ?? 0)),
      }),
    };
    if (modelTokens(delta) > 0 || (delta.costUsd ?? 0) > 0) result.push(delta);
  }
  return result;
}

/**
 * Attributes a call only what it added to its session. `previous` is the session
 * totals reported by the last earlier call in the same session, if any. The result
 * keeps `session` (the totals as reported) so the next call can be attributed in turn.
 * Values are clamped at zero; usage without session totals is returned unchanged.
 */
export function attributeSessionUsage(
  usage: TokenUsage,
  previous: SessionUsageTotals | undefined,
): TokenUsage {
  const session = usage.session;
  // The provider already reported this call's own usage (Claude Code's per-result figures).
  if (!session || usage.attribution === 'provider') return usage;
  if (!previous) return { ...usage, attribution: 'invocation' };
  if (!carriesOver(previous, session)) return { ...usage, attribution: 'session-restarted' };
  const models = subtractModels(session.models, previous.models);
  const sum = (key: (typeof COUNTERS)[number]) => models.reduce((total, m) => total + m[key], 0);
  const cacheRead = sum('cacheReadInputTokens');
  const cacheCreation = sum('cacheCreationInputTokens');
  // Cost the call carries beyond its session (e.g. a failed fallback candidate) is kept.
  const outside =
    usage.costUsd !== undefined && session.costUsd !== undefined
      ? Math.max(0, usage.costUsd - session.costUsd)
      : 0;
  const delta =
    session.costUsd === undefined
      ? undefined
      : Math.max(0, session.costUsd - (previous.costUsd ?? 0)) + outside;
  const { costUsd: _reported, ...rest } = usage;
  return {
    ...rest,
    inputTokens: sum('inputTokens') + cacheRead + cacheCreation,
    outputTokens: sum('outputTokens'),
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheCreation,
    models,
    ...(delta !== undefined && { costUsd: delta }),
    attribution: 'session-delta',
  };
}
