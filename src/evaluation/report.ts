import type { BenchmarkResults, RunRecord } from './results.js';
import { mean, median, proportionDifference, quantile, wilson, type Interval } from './stats.js';

/*
 * Turns results into a comparison. Rules:
 * - Only valid runs count (harness errors and suspected hidden-test access are
 *   listed, not scored).
 * - Success is deterministic (see RunRecord.outcome). The judge is reported
 *   on its own, with its agreement with the checks.
 * - Every rate has a 95% interval; a strategy is "better" or "worse" than the
 *   baseline only when the interval of the difference excludes zero, and only
 *   with at least MIN_RUNS valid runs on each side.
 * - Cost is reported next to every difference, so "more orchestration" is
 *   always weighed against what it uses.
 */

export const REPORT_SCHEMA_VERSION = 1;
/** Fewer valid runs than this per strategy: no verdict. */
export const MIN_RUNS_FOR_VERDICT = 5;
/** A ratio at least this far from 1 counts as "uses more/less". */
const MATERIAL_RATIO = 1.25;

export interface Rate {
  readonly count: number;
  readonly n: number;
  readonly rate: number | null;
  readonly ci95: Interval | null;
}

export interface Summary {
  readonly runs: number;
  readonly valid: number;
  readonly excluded: number;
  readonly completion: Rate;
  readonly firstPass: Rate;
  readonly regression: Rate;
  readonly falseSuccess: Rate;
  readonly missedSuccess: Rate;
  /** Mean share of checked criteria met, over valid runs with checked criteria. */
  readonly criteriaSatisfaction: number | null;
  readonly durationMs: {
    readonly median: number | null;
    readonly p90: number | null;
    readonly mean: number | null;
  };
  readonly llmCalls: { readonly mean: number | null; readonly median: number | null };
  readonly callsByRole: Readonly<Record<string, number>>;
  /** Over runs whose provider reported tokens. */
  readonly tokens: { readonly mean: number | null; readonly measuredRuns: number };
  readonly costUsd: { readonly mean: number | null; readonly measuredRuns: number };
  readonly corrections: { readonly mean: number | null };
  readonly humanInterventions: { readonly mean: number | null; readonly total: number };
  /** Resources per successful run (null without successes). */
  readonly perSuccess: {
    readonly llmCalls: number | null;
    readonly tokens: number | null;
    readonly durationMs: number | null;
  };
  /** Supplementary: the LLM judge, never part of success. */
  readonly judge: {
    readonly assessedRuns: number;
    /** Share of criteria the judge called met. */
    readonly criteriaMetRate: number | null;
    /** Share of deterministically checked criteria where the judge agreed. */
    readonly agreementWithChecks: number | null;
  } | null;
}

export type Verdict = 'better' | 'worse' | 'no-measurable-difference' | 'insufficient-data';

export interface Comparison {
  readonly strategyId: string;
  readonly baselineId: string;
  /** Completion rate difference (strategy − baseline) with its 95% interval. */
  readonly completionDifference: (Interval & { readonly estimate: number }) | null;
  readonly verdict: Verdict;
  /** strategy / baseline, per run. */
  readonly ratios: {
    readonly llmCalls: number | null;
    readonly tokens: number | null;
    readonly durationMs: number | null;
  };
  readonly assessment: string;
}

export interface Expectation {
  readonly taskId: string;
  readonly strategyId: string;
  readonly metric: string;
  readonly expected: number;
  readonly actual: number | null;
  /** null: no valid runs to tell. */
  readonly met: boolean | null;
}

export interface BenchmarkReport {
  readonly schemaVersion: number;
  readonly generatedAt: string;
  readonly suite: BenchmarkResults['suite'];
  readonly settings: {
    readonly strategies: readonly string[];
    readonly tasks: readonly string[];
    readonly repetitions: number;
    readonly seed: number;
    readonly baseline: string;
    readonly judge: string | null;
  };
  readonly environment: BenchmarkResults['environment'];
  readonly progress: { readonly planned: number; readonly finished: number };
  readonly strategies: readonly (Summary & {
    readonly strategyId: string;
    readonly description: string;
    readonly stages: BenchmarkResults['settings']['strategies'][number]['stages'];
    readonly agents: Readonly<Record<string, string>>;
    readonly session: string;
    readonly context: string;
  })[];
  readonly comparisons: readonly Comparison[];
  readonly tasks: readonly {
    readonly taskId: string;
    readonly title: string;
    readonly tags: readonly string[];
    readonly strategies: readonly (Summary & { readonly strategyId: string })[];
    /** Strategies with the highest completion rate, and the cheapest of them. */
    readonly best: {
      readonly completionRate: number | null;
      readonly strategies: readonly string[];
      readonly cheapest: string | null;
    };
  }[];
  readonly expectations: readonly Expectation[];
  readonly excludedRuns: readonly { readonly key: string; readonly reason: string }[];
  readonly warnings: readonly string[];
}

export function buildReport(
  results: BenchmarkResults,
  options: { readonly baseline?: string; readonly now?: () => Date } = {},
): BenchmarkReport {
  const baseline = options.baseline ?? results.settings.baseline;
  const strategyIds = results.settings.strategies.map((s) => s.id);
  if (!strategyIds.includes(baseline)) {
    throw new Error(`Baseline "${baseline}" is not one of: ${strategyIds.join(', ')}`);
  }
  const runsOf = (strategyId: string, taskId?: string) =>
    results.runs.filter(
      (r) => r.strategyId === strategyId && (taskId === undefined || r.taskId === taskId),
    );

  const strategies = results.settings.strategies.map((s) => ({
    strategyId: s.id,
    description: s.description,
    stages: s.stages,
    agents: Object.fromEntries(s.roles.map((role) => [role, s.agents[role] ?? '?'])),
    session: s.session,
    context: s.context.id,
    ...summarize(runsOf(s.id)),
  }));
  const baseSummary = strategies.find((s) => s.strategyId === baseline);
  const comparisons = baseSummary
    ? strategies
        .filter((s) => s.strategyId !== baseline)
        .map((s) => compare(s.strategyId, s, baseline, baseSummary))
    : [];

  const tasks = results.tasks.map((task) => {
    const perStrategy = strategyIds.map((id) => ({
      strategyId: id,
      ...summarize(runsOf(id, task.id)),
    }));
    return {
      taskId: task.id,
      title: task.title,
      tags: task.tags,
      strategies: perStrategy,
      best: bestOf(perStrategy),
    };
  });

  return {
    schemaVersion: REPORT_SCHEMA_VERSION,
    generatedAt: (options.now?.() ?? new Date()).toISOString(),
    suite: results.suite,
    settings: {
      strategies: strategyIds,
      tasks: results.settings.tasks,
      repetitions: results.settings.repetitions,
      seed: results.settings.seed,
      baseline,
      judge: results.settings.judge,
    },
    environment: results.environment,
    progress: { planned: results.settings.order.length, finished: results.runs.length },
    strategies,
    comparisons,
    tasks,
    expectations: expectationsOf(results, tasks),
    excludedRuns: results.runs
      .filter((r) => !r.valid)
      .map((r) => ({ key: r.key, reason: r.excludedReason ?? 'excluded' })),
    warnings: warningsOf(results, strategies),
  };
}

export function summarize(runs: readonly RunRecord[]): Summary {
  const valid = runs.filter((r) => r.valid);
  const scored = valid.filter(
    (r): r is RunRecord & { outcome: NonNullable<RunRecord['outcome']> } => r.outcome !== null,
  );
  const rate = (count: number, n: number): Rate => ({
    count,
    n,
    rate: n === 0 ? null : count / n,
    ci95: n === 0 ? null : wilson(count, n),
  });
  const successes = scored.filter((r) => r.outcome.success);
  // A valid run without an evaluation (the harness could not evaluate it) counts as not completed.
  const n = valid.length;
  const satisfaction = scored
    .filter((r) => r.outcome.criteriaChecked > 0)
    .map((r) => r.outcome.criteriaMet / r.outcome.criteriaChecked);
  const durations = valid.map((r) => r.usage.durationMs);
  const calls = valid.map((r) => r.usage.llmCalls);
  const tokens = valid.filter((r) => r.usage.tokens !== null).map((r) => r.usage.tokens ?? 0);
  const costs = valid.filter((r) => r.usage.costUsd !== null).map((r) => r.usage.costUsd ?? 0);
  const callsByRole: Record<string, number> = {};
  for (const r of valid) {
    for (const [role, count] of Object.entries(r.usage.callsByRole)) {
      callsByRole[role] = (callsByRole[role] ?? 0) + count;
    }
  }
  for (const role of Object.keys(callsByRole)) {
    callsByRole[role] = (callsByRole[role] ?? 0) / Math.max(1, n);
  }
  const sum = (values: readonly number[]) => values.reduce((a, b) => a + b, 0);
  const perSuccess = (total: number | null) =>
    successes.length === 0 || total === null ? null : total / successes.length;
  return {
    runs: runs.length,
    valid: n,
    excluded: runs.length - n,
    completion: rate(successes.length, n),
    firstPass: rate(scored.filter((r) => r.outcome.firstPass).length, n),
    regression: rate(scored.filter((r) => r.outcome.regression).length, scored.length),
    falseSuccess: rate(
      scored.filter((r) => r.outcome.falseSuccess).length,
      scored.filter((r) => r.outcome.claimedSuccess).length,
    ),
    missedSuccess: rate(scored.filter((r) => r.outcome.missedSuccess).length, scored.length),
    criteriaSatisfaction: mean(satisfaction),
    durationMs: { median: median(durations), p90: quantile(durations, 0.9), mean: mean(durations) },
    llmCalls: { mean: mean(calls), median: median(calls) },
    callsByRole,
    tokens: { mean: mean(tokens), measuredRuns: tokens.length },
    costUsd: { mean: mean(costs), measuredRuns: costs.length },
    corrections: { mean: mean(valid.map((r) => r.usage.corrections)) },
    humanInterventions: {
      mean: mean(valid.map((r) => r.usage.humanInterventions)),
      total: sum(valid.map((r) => r.usage.humanInterventions)),
    },
    perSuccess: {
      llmCalls: perSuccess(sum(calls)),
      // Only meaningful when every valid run reported tokens.
      tokens: perSuccess(tokens.length === n && n > 0 ? sum(tokens) : null),
      durationMs: perSuccess(sum(durations)),
    },
    judge: judgeSummary(valid),
  };
}

function judgeSummary(runs: readonly RunRecord[]): Summary['judge'] {
  const judged = runs.filter((r) => r.judge?.status === 'completed');
  if (judged.length === 0) return null;
  let verdicts = 0;
  let met = 0;
  let comparable = 0;
  let agree = 0;
  for (const run of judged) {
    for (const verdict of run.judge?.criteria ?? []) {
      verdicts += 1;
      if (verdict.verdict === 'met') met += 1;
      const checked = run.evaluation?.criteria.find((c) => c.id === verdict.id);
      if (checked && checked.status !== 'unchecked' && verdict.verdict !== 'unclear') {
        comparable += 1;
        if ((checked.status === 'met') === (verdict.verdict === 'met')) agree += 1;
      }
    }
  }
  return {
    assessedRuns: judged.length,
    criteriaMetRate: verdicts === 0 ? null : met / verdicts,
    agreementWithChecks: comparable === 0 ? null : agree / comparable,
  };
}

function compare(
  strategyId: string,
  summary: Summary,
  baselineId: string,
  base: Summary,
): Comparison {
  const ratio = (a: number | null, b: number | null) =>
    a === null || b === null || b === 0 ? null : a / b;
  const ratios = {
    llmCalls: ratio(summary.llmCalls.mean, base.llmCalls.mean),
    tokens:
      summary.tokens.measuredRuns === summary.valid && base.tokens.measuredRuns === base.valid
        ? ratio(summary.tokens.mean, base.tokens.mean)
        : null,
    durationMs: ratio(summary.durationMs.median, base.durationMs.median),
  };
  const enough =
    summary.completion.n >= MIN_RUNS_FOR_VERDICT && base.completion.n >= MIN_RUNS_FOR_VERDICT;
  const difference =
    summary.completion.n > 0 && base.completion.n > 0
      ? proportionDifference(
          summary.completion.count,
          summary.completion.n,
          base.completion.count,
          base.completion.n,
        )
      : null;
  let verdict: Verdict = 'insufficient-data';
  if (enough && difference) {
    verdict =
      difference.low > 0 ? 'better' : difference.high < 0 ? 'worse' : 'no-measurable-difference';
  }
  return {
    strategyId,
    baselineId,
    completionDifference: difference,
    verdict,
    ratios,
    assessment: assess(verdict, difference, ratios, baselineId, summary, base),
  };
}

function assess(
  verdict: Verdict,
  difference: Comparison['completionDifference'],
  ratios: Comparison['ratios'],
  baselineId: string,
  summary: Summary,
  base: Summary,
): string {
  const pp = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(0)} pp`;
  const diff = difference
    ? `${pp(difference.estimate)}, 95% CI ${pp(difference.low)} to ${pp(difference.high)}`
    : 'no data';
  const cost = [
    ratios.llmCalls !== null ? `${ratios.llmCalls.toFixed(2)}× the LLM calls` : null,
    ratios.tokens !== null ? `${ratios.tokens.toFixed(2)}× the tokens` : null,
    ratios.durationMs !== null ? `${ratios.durationMs.toFixed(2)}× the median time` : null,
  ]
    .filter((s): s is string => s !== null)
    .join(', ');
  const usesMore = [ratios.llmCalls, ratios.tokens, ratios.durationMs].some(
    (r) => r !== null && r >= MATERIAL_RATIO,
  );
  const usesLess = [ratios.llmCalls, ratios.durationMs].every(
    (r) => r !== null && r <= 1 / MATERIAL_RATIO,
  );
  const regressions =
    summary.regression.rate !== null &&
    base.regression.rate !== null &&
    summary.regression.rate > base.regression.rate
      ? ` It also caused regressions more often (${percent(summary.regression.rate)} vs ${percent(base.regression.rate)}).`
      : '';
  const withCost = cost === '' ? '' : ` It uses ${cost}.`;
  switch (verdict) {
    case 'insufficient-data':
      return `Too few valid runs for a verdict (${String(summary.completion.n)} vs ${String(base.completion.n)}; need ${String(MIN_RUNS_FOR_VERDICT)} each). Completion ${diff}.${withCost}`;
    case 'better':
      return `Completes more tasks than ${baselineId} (${diff}).${withCost}${regressions} Weigh the gain against the cost.`;
    case 'worse':
      return `Completes fewer tasks than ${baselineId} (${diff}).${withCost}${regressions}`;
    case 'no-measurable-difference':
      if (usesMore) {
        return `No measurable completion difference from ${baselineId} (${diff}), but it uses ${cost}: on these tasks the extra orchestration does not pay off.${regressions}`;
      }
      if (usesLess) {
        return `No measurable completion difference from ${baselineId} (${diff}), at lower cost (${cost}).${regressions}`;
      }
      return `No measurable difference from ${baselineId} in completion (${diff}) or cost.${withCost}${regressions}`;
  }
}

function bestOf(
  perStrategy: readonly (Summary & { strategyId: string })[],
): BenchmarkReport['tasks'][number]['best'] {
  const rates = perStrategy.map((s) => s.completion.rate).filter((r): r is number => r !== null);
  if (rates.length === 0) return { completionRate: null, strategies: [], cheapest: null };
  const top = Math.max(...rates);
  const best = perStrategy.filter((s) => s.completion.rate === top);
  const cheapest = [...best].sort(
    (a, b) =>
      (a.llmCalls.mean ?? Infinity) - (b.llmCalls.mean ?? Infinity) ||
      (a.durationMs.median ?? Infinity) - (b.durationMs.median ?? Infinity),
  )[0];
  return {
    completionRate: top,
    strategies: best.map((s) => s.strategyId),
    cheapest: cheapest?.strategyId ?? null,
  };
}

const EXPECTATION_METRICS: Readonly<
  Record<string, { readonly kind: 'min' | 'max'; readonly value: (s: Summary) => number | null }>
> = {
  minCompletionRate: { kind: 'min', value: (s) => s.completion.rate },
  minFirstPassRate: { kind: 'min', value: (s) => s.firstPass.rate },
  minCriteriaSatisfaction: { kind: 'min', value: (s) => s.criteriaSatisfaction },
  maxRegressionRate: { kind: 'max', value: (s) => s.regression.rate },
  maxMedianDurationMs: { kind: 'max', value: (s) => s.durationMs.median },
  maxMeanLlmCalls: { kind: 'max', value: (s) => s.llmCalls.mean },
  maxMeanTokens: { kind: 'max', value: (s) => s.tokens.mean },
  maxMeanCorrections: { kind: 'max', value: (s) => s.corrections.mean },
};

function expectationsOf(results: BenchmarkResults, tasks: BenchmarkReport['tasks']): Expectation[] {
  const expectations: Expectation[] = [];
  for (const task of results.tasks) {
    const summaries = tasks.find((t) => t.taskId === task.id)?.strategies ?? [];
    for (const [metric, expected] of Object.entries(task.expected)) {
      const definition = EXPECTATION_METRICS[metric];
      if (!definition) continue;
      for (const summary of summaries) {
        const actual = summary.valid === 0 ? null : definition.value(summary);
        expectations.push({
          taskId: task.id,
          strategyId: summary.strategyId,
          metric,
          expected,
          actual,
          met:
            actual === null
              ? null
              : definition.kind === 'min'
                ? actual >= expected
                : actual <= expected,
        });
      }
    }
  }
  return expectations;
}

function warningsOf(
  results: BenchmarkResults,
  strategies: readonly (Summary & { strategyId: string })[],
): string[] {
  const warnings: string[] = [];
  if (results.settings.repetitions < MIN_RUNS_FOR_VERDICT) {
    warnings.push(
      `${String(results.settings.repetitions)} repetition(s) per task: LLM output varies between runs, so treat differences as indicative (verdicts need ${String(MIN_RUNS_FOR_VERDICT)} valid runs per strategy).`,
    );
  }
  if (results.runs.length < results.settings.order.length) {
    warnings.push(
      `Incomplete: ${String(results.runs.length)} of ${String(results.settings.order.length)} runs finished (continue with --resume).`,
    );
  }
  for (const [taskId, baseline] of Object.entries(results.baselines)) {
    if (baseline.brokenRegressionChecks.length > 0) {
      warnings.push(
        `${taskId}: regression check(s) ${baseline.brokenRegressionChecks.join(', ')} already fail at the starting commit and are ignored.`,
      );
    }
    if (baseline.criteriaMetAtStart.length > 0) {
      warnings.push(
        `${taskId}: criteria ${baseline.criteriaMetAtStart.join(', ')} are already met at the starting commit; their checks don't tell strategies apart.`,
      );
    }
  }
  for (const s of results.settings.strategies) {
    for (const note of s.notes) warnings.push(`${s.id}: ${note}`);
  }
  for (const s of strategies) {
    if (s.valid > 0 && s.tokens.measuredRuns < s.valid) {
      warnings.push(
        `${s.strategyId}: tokens were reported for ${String(s.tokens.measuredRuns)} of ${String(s.valid)} runs; token comparisons are partial.`,
      );
    }
  }
  return warnings;
}

export function percent(x: number | null): string {
  return x === null ? 'n/a' : `${(x * 100).toFixed(0)}%`;
}
