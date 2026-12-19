import type { TokenUsage } from '../core/agent/response.js';
import type { ModelUsage, UsageBilling } from '../core/agent/usage.js';
import type { WorkflowRunState } from '../persistence/run-store.js';
import { checkCost, type CostCheck, type PricingTable } from './pricing.js';

export interface ModelCostLine extends CostCheck {
  readonly model: string;
  /** The pricing table entry used, or null when the model has no price. */
  readonly priceKey: string | null;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens: number;
  readonly cacheCreationInputTokens: number;
}

export interface CostTotals extends CostCheck {
  readonly agentCalls: number;
  /** Calls whose provider reported neither a cost nor tokens of a priced model. */
  readonly callsWithoutCost: number;
  readonly models: readonly ModelCostLine[];
  /** cache reads / (uncached input + cache reads + cache writes); null without input. */
  readonly cacheHitRatio: number | null;
}

export interface SessionCost {
  readonly sessionId: string;
  readonly providerId: string;
  readonly calls: number;
  /** Sum of the calls' own costs (each resumed call counted only for what it added). */
  readonly costUsd: number | null;
  /** The session total the provider last reported, which may cover calls before this run. */
  readonly reportedTotalUsd: number | null;
}

export interface RunCostReport {
  /** Calls since the latest resume of the run (the whole run when never resumed). */
  readonly run: CostTotals;
  /** Every call of the run across all its executions. */
  readonly total: CostTotals;
  readonly executions: number;
  readonly sessions: readonly SessionCost[];
  readonly billing: UsageBilling | 'mixed' | 'unknown';
  /** Calls whose session totals were resumed and reduced to what the call added. */
  readonly attributedCalls: number;
  /** Calls in resumed sessions whose provider totals had started over. */
  readonly restartedCalls: number;
  readonly divergenceThreshold: number;
}

type Attempt = WorkflowRunState['attempts'][number];

/**
 * Cost of a workflow run from its recorded attempts. Each attempt's usage is already
 * attributed (see `attributeSessionUsage`), so sums are sums of increments. Costs are
 * checked against prices calculated from the per-model token counts.
 */
export function runCostReport(run: WorkflowRunState, pricing: PricingTable): RunCostReport {
  const agents = run.attempts.filter((a) => a.kind === 'agent' && a.agent);
  const lastResume = run.resumes?.at(-1)?.at;
  const current = lastResume ? agents.filter((a) => a.startedAt >= lastResume) : agents;

  const sessions = new Map<string, SessionCost>();
  for (const attempt of agents) {
    const agent = attempt.agent;
    if (!agent?.sessionId) continue;
    const prior = sessions.get(agent.sessionId);
    const cost = agent.usage?.costUsd;
    sessions.set(agent.sessionId, {
      sessionId: agent.sessionId,
      providerId: agent.providerId,
      calls: (prior?.calls ?? 0) + 1,
      costUsd: cost === undefined ? (prior?.costUsd ?? null) : (prior?.costUsd ?? 0) + cost,
      reportedTotalUsd: agent.usage?.session?.costUsd ?? prior?.reportedTotalUsd ?? null,
    });
  }

  const billings = new Set(
    agents.flatMap((a) => (a.agent?.usage?.billing ? [a.agent.usage.billing] : [])),
  );
  return {
    run: totals(current, pricing),
    total: totals(agents, pricing),
    executions: (run.resumes?.length ?? 0) + 1,
    sessions: [...sessions.values()],
    billing:
      billings.size === 0
        ? 'unknown'
        : billings.size > 1
          ? 'mixed'
          : ([...billings][0] ?? 'unknown'),
    attributedCalls: agents.filter((a) => a.agent?.usage?.attribution === 'session-delta').length,
    restartedCalls: agents.filter((a) => a.agent?.usage?.attribution === 'session-restarted')
      .length,
    divergenceThreshold: pricing.divergenceThreshold,
  };
}

interface Line {
  usage: ModelUsage;
  reported: number | null;
  calculated: number | null;
  calculated1h: number | null;
  primary: number | null;
  diverges: boolean;
  priceKey: string | null;
}

function totals(attempts: readonly Attempt[], pricing: PricingTable): CostTotals {
  const threshold = pricing.divergenceThreshold;
  const lines = new Map<string, Line>();
  let reported: number | null = null;
  let calculated: number | null = null;
  let calculated1h: number | null = null;
  let primary: number | null = null;
  let diverges = false;
  let callsWithoutCost = 0;
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  const plus = (a: number | null, b: number | null) => (b === null ? a : (a ?? 0) + b);

  for (const attempt of attempts) {
    const usage: TokenUsage | undefined = attempt.agent?.usage;
    if (usage) {
      cacheRead += usage.cacheReadInputTokens ?? 0;
      cacheWrite += usage.cacheCreationInputTokens ?? 0;
      input +=
        usage.inputTokens -
        (usage.cacheReadInputTokens ?? 0) -
        (usage.cacheCreationInputTokens ?? 0);
    }
    const models = usage?.models ?? [];
    const priced = models.map((m) => ({ m, calc: pricing.calculate(m) }));
    const callCalc = priced.every((p) => p.calc)
      ? priced.reduce(
          (t, p) => ({ usd: t.usd + (p.calc?.usd ?? 0), usd1h: t.usd1h + (p.calc?.usd1h ?? 0) }),
          { usd: 0, usd1h: 0 },
        )
      : undefined;
    if (models.length === 0 && usage?.costUsd === undefined) callsWithoutCost += 1;
    reported = plus(reported, usage?.costUsd ?? null);
    calculated = plus(calculated, callCalc && models.length > 0 ? callCalc.usd : null);
    calculated1h = plus(calculated1h, callCalc && models.length > 0 ? callCalc.usd1h : null);

    // Check per model when the provider split the cost; otherwise check the whole call.
    const split = models.length > 0 && models.every((m) => m.costUsd !== undefined);
    if (split) {
      for (const { m, calc } of priced) {
        const check = checkCost(m.costUsd, calc, threshold);
        diverges ||= check.diverges;
        primary = plus(primary, check.primaryUsd);
        addLine(lines, m, check, calc?.key ?? null);
      }
      // Cost the call reports beyond its models' split (e.g. another candidate's call).
      const rest = (usage?.costUsd ?? 0) - models.reduce((t, m) => t + (m.costUsd ?? 0), 0);
      if (rest > 1e-9) primary = plus(primary, rest);
    } else {
      const check = checkCost(usage?.costUsd, models.length > 0 ? callCalc : undefined, threshold);
      diverges ||= check.diverges;
      primary = plus(primary, check.primaryUsd);
      for (const { m, calc } of priced) {
        // With one model the call's cost is that model's; otherwise only the calculation is per model.
        const own = models.length === 1 ? check : checkCost(undefined, calc, threshold);
        addLine(
          lines,
          m,
          models.length === 1 ? own : { ...own, reportedUsd: null },
          calc?.key ?? null,
        );
      }
    }
  }

  const aggregate = checkCost(
    reported ?? undefined,
    calculated === null || calculated1h === null
      ? undefined
      : { usd: calculated, usd1h: calculated1h },
    threshold,
  );
  const denominator = input + cacheRead + cacheWrite;
  return {
    primaryUsd: primary,
    reportedUsd: reported,
    calculatedUsd: calculated,
    calculatedUsd1h: calculated1h,
    divergence: aggregate.divergence,
    diverges: diverges || aggregate.diverges,
    agentCalls: attempts.length,
    callsWithoutCost,
    models: [...lines.values()].map((line) => ({
      model: line.usage.model,
      priceKey: line.priceKey,
      inputTokens: line.usage.inputTokens,
      outputTokens: line.usage.outputTokens,
      cacheReadInputTokens: line.usage.cacheReadInputTokens,
      cacheCreationInputTokens: line.usage.cacheCreationInputTokens,
      primaryUsd: line.primary,
      reportedUsd: line.reported,
      calculatedUsd: line.calculated,
      calculatedUsd1h: line.calculated1h,
      divergence: checkCost(
        line.reported ?? undefined,
        line.calculated === null || line.calculated1h === null
          ? undefined
          : { usd: line.calculated, usd1h: line.calculated1h },
        threshold,
      ).divergence,
      diverges: line.diverges,
    })),
    cacheHitRatio: denominator > 0 ? cacheRead / denominator : null,
  };
}

function addLine(
  into: Map<string, Line>,
  m: ModelUsage,
  check: CostCheck,
  priceKey: string | null,
): void {
  const prior = into.get(m.model);
  const plus = (a: number | null | undefined, b: number | null) =>
    b === null ? (a ?? null) : (a ?? 0) + b;
  into.set(m.model, {
    usage: {
      model: m.model,
      inputTokens: (prior?.usage.inputTokens ?? 0) + m.inputTokens,
      outputTokens: (prior?.usage.outputTokens ?? 0) + m.outputTokens,
      cacheReadInputTokens: (prior?.usage.cacheReadInputTokens ?? 0) + m.cacheReadInputTokens,
      cacheCreationInputTokens:
        (prior?.usage.cacheCreationInputTokens ?? 0) + m.cacheCreationInputTokens,
      ...((prior?.usage.cacheCreation1hInputTokens !== undefined ||
        m.cacheCreation1hInputTokens !== undefined) && {
        cacheCreation1hInputTokens:
          (prior?.usage.cacheCreation1hInputTokens ?? 0) + (m.cacheCreation1hInputTokens ?? 0),
      }),
    },
    reported: plus(prior?.reported, check.reportedUsd),
    calculated: plus(prior?.calculated, check.calculatedUsd),
    calculated1h: plus(prior?.calculated1h, check.calculatedUsd1h),
    primary: plus(prior?.primary, check.primaryUsd),
    diverges: (prior?.diverges ?? false) || check.diverges,
    priceKey,
  });
}
