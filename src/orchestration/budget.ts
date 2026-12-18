import { z } from 'zod';

import type { StepAttemptRecord } from '../persistence/run-store.js';
import type { StepFailure } from '../workflows/workflow.js';

/**
 * Run-level limits. Every field is optional; an absent field is unlimited
 * (the definition's step limits still bound the run). Tokens and cost are
 * counted only where providers report them, and are checked before each agent
 * attempt, so one attempt can overshoot. Active time excludes time spent
 * paused (e.g. awaiting approval) and accumulates across resumes.
 */
export const RunBudgetSchema = z.strictObject({
  maxAgentAttempts: z.number().int().min(1).max(1000).optional(),
  maxDurationMs: z
    .number()
    .int()
    .min(1000)
    .max(7 * 24 * 3_600_000)
    .optional(),
  maxTokens: z.number().int().min(1).optional(),
  maxCostUsd: z.number().positive().max(100_000).optional(),
});
export type RunBudget = z.output<typeof RunBudgetSchema>;

export const BUDGET_FIELDS = [
  'maxAgentAttempts',
  'maxDurationMs',
  'maxTokens',
  'maxCostUsd',
] as const;
export type BudgetField = (typeof BUDGET_FIELDS)[number];

export interface BudgetUsage {
  readonly agentAttempts: number;
  readonly activeMs: number;
  readonly tokens: number;
  readonly costUsd: number;
  /** Agent attempts whose provider reported no token usage (not counted). */
  readonly attemptsWithoutTokens: number;
  /** Agent attempts whose provider reported no cost (not counted). */
  readonly attemptsWithoutCost: number;
}

export function budgetUsage(attempts: readonly StepAttemptRecord[], activeMs: number): BudgetUsage {
  let agentAttempts = 0;
  let tokens = 0;
  let costUsd = 0;
  let attemptsWithoutTokens = 0;
  let attemptsWithoutCost = 0;
  for (const attempt of attempts) {
    if (attempt.kind !== 'agent') continue;
    agentAttempts += 1;
    const usage = attempt.agent?.usage;
    if (usage) tokens += usage.inputTokens + usage.outputTokens;
    else attemptsWithoutTokens += 1;
    if (usage?.costUsd !== undefined) costUsd += usage.costUsd;
    else attemptsWithoutCost += 1;
  }
  return { agentAttempts, activeMs, tokens, costUsd, attemptsWithoutTokens, attemptsWithoutCost };
}

/** The first exhausted limit, as a non-retryable failure; undefined if within budget. */
export function exceededBudget(budget: RunBudget, usage: BudgetUsage): StepFailure | undefined {
  const fail = (field: BudgetField, what: string): StepFailure => ({
    code: 'BUDGET_EXCEEDED',
    message: `Budget exhausted: ${what}`,
    retryable: false,
    details: { field, limit: budget[field], usage: { ...usage } },
  });
  if (budget.maxAgentAttempts !== undefined && usage.agentAttempts >= budget.maxAgentAttempts) {
    return fail(
      'maxAgentAttempts',
      `${String(usage.agentAttempts)} of ${String(budget.maxAgentAttempts)} agent attempts used`,
    );
  }
  if (budget.maxDurationMs !== undefined && usage.activeMs >= budget.maxDurationMs) {
    return fail(
      'maxDurationMs',
      `ran ${String(Math.round(usage.activeMs / 1000))} s of ${String(Math.round(budget.maxDurationMs / 1000))} s`,
    );
  }
  if (budget.maxTokens !== undefined && usage.tokens >= budget.maxTokens) {
    return fail('maxTokens', `${String(usage.tokens)} of ${String(budget.maxTokens)} tokens used`);
  }
  if (budget.maxCostUsd !== undefined && usage.costUsd >= budget.maxCostUsd) {
    return fail(
      'maxCostUsd',
      `$${usage.costUsd.toFixed(2)} of $${budget.maxCostUsd.toFixed(2)} spent`,
    );
  }
  return undefined;
}

/** Field-wise minimum: the result never allows more than either input. */
export function tightestBudget(...budgets: readonly (RunBudget | undefined)[]): RunBudget {
  const result: Record<string, number> = {};
  for (const budget of budgets) {
    if (!budget) continue;
    for (const field of BUDGET_FIELDS) {
      const value = budget[field];
      if (value === undefined) continue;
      const current = result[field];
      result[field] = current === undefined ? value : Math.min(current, value);
    }
  }
  return result;
}
