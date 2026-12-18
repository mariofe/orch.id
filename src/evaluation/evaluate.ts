import { cp } from 'node:fs/promises';

import type { ValidationPlan } from '../validation/authorization.js';
import type { ValidationRunner, ValidationRunReport } from '../validation/runner.js';
import type { GitClient } from '../workspace/git.js';
import { addEvaluationCheckout, removeEvaluationCheckout } from './snapshot.js';
import type { BenchmarkTask } from './suite.js';

/*
 * Deterministic evaluation: real commands, exit codes only. The evaluator
 * checks out the commit to judge in its own directory, copies the hidden
 * files over it (hidden files win over files of the same name), and runs the
 * visible validation and the hidden checks there. Agents never see this
 * directory: it exists only after their run has ended.
 */

export interface CheckOutcome {
  readonly id: string;
  readonly source: 'validation' | 'hidden';
  readonly purpose: 'validation' | 'acceptance' | 'regression';
  readonly passed: boolean;
  readonly status: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
}

export interface CommitEvaluation {
  readonly commit: string;
  readonly checks: Readonly<Record<string, CheckOutcome>>;
  readonly durationMs: number;
}

/** The plans for one task: authorized once, before any run. */
export interface TaskPlans {
  /** The visible validation commands (also given to workflows that validate). */
  readonly visible: ValidationPlan;
  /** The hidden checks, or null when the task has none. */
  readonly hidden: ValidationPlan | null;
}

export async function evaluateCommit(options: {
  readonly git: GitClient;
  readonly repository: string;
  readonly commit: string;
  /** A directory that doesn't exist yet. Removed afterwards. */
  readonly directory: string;
  readonly task: BenchmarkTask;
  readonly hiddenFiles: string | null;
  readonly runner: ValidationRunner;
  readonly plans: TaskPlans;
  readonly label: string;
  readonly signal?: AbortSignal;
}): Promise<CommitEvaluation> {
  const started = Date.now();
  await addEvaluationCheckout(options.git, options.repository, options.commit, options.directory);
  try {
    if (options.hiddenFiles !== null) {
      await cp(options.hiddenFiles, options.directory, { recursive: true, force: true });
    }
    const run = (plan: ValidationPlan) =>
      options.runner.run(plan, {
        cwd: options.directory,
        failFast: false,
        label: options.label,
        ...(options.signal && { signal: options.signal }),
      });
    const visible = await run(options.plans.visible);
    const hidden = options.plans.hidden ? await run(options.plans.hidden) : null;
    const purposes = new Map(options.task.hidden.checks.map((c) => [c.id, c.purpose]));
    const checks: Record<string, CheckOutcome> = {};
    const add = (report: ValidationRunReport, source: CheckOutcome['source']) => {
      for (const r of report.results) {
        checks[r.id] = {
          id: r.id,
          source,
          purpose: source === 'validation' ? 'validation' : (purposes.get(r.id) ?? 'acceptance'),
          passed: r.passed,
          status: r.status,
          exitCode: r.exitCode ?? null,
          durationMs: r.durationMs,
        };
      }
    };
    add(visible, 'validation');
    if (hidden) add(hidden, 'hidden');
    return { commit: options.commit, checks, durationMs: Date.now() - started };
  } finally {
    await removeEvaluationCheckout(options.git, options.repository, options.directory);
  }
}

export type CriterionStatus = 'met' | 'unmet' | 'unchecked';

export interface CriterionResult {
  readonly id: string;
  readonly status: CriterionStatus;
  /** Checks of this criterion that failed (or did not run). */
  readonly failing: string[];
}

/** A criterion is met when every check mapped to it passed. */
export function scoreCriteria(
  task: BenchmarkTask,
  checks: Readonly<Record<string, CheckOutcome>>,
): CriterionResult[] {
  return task.acceptanceCriteria.map((criterion) => {
    if (criterion.checks.length === 0)
      return { id: criterion.id, status: 'unchecked', failing: [] };
    const failing = criterion.checks.filter((id) => checks[id]?.passed !== true);
    return { id: criterion.id, status: failing.length === 0 ? 'met' : 'unmet', failing };
  });
}

/** What the starting commit already does: the reference for regressions. */
export interface TaskBaseline {
  readonly taskId: string;
  readonly commit: string;
  readonly checks: Readonly<Record<string, CheckOutcome>>;
  /** Regression checks that pass at the start: a failure later is a regression. */
  readonly regressionChecks: string[];
  /** Regression checks failing at the start: they can't detect regressions and are ignored. */
  readonly brokenRegressionChecks: string[];
  /** Criteria already met at the start: they don't tell strategies apart. */
  readonly criteriaMetAtStart: string[];
  /** Whether the visible validation already passes at the start. */
  readonly validationPassesAtStart: boolean;
}

export function baselineOf(task: BenchmarkTask, evaluation: CommitEvaluation): TaskBaseline {
  const regression = task.hidden.checks.filter((c) => c.purpose === 'regression').map((c) => c.id);
  return {
    taskId: task.id,
    commit: evaluation.commit,
    checks: evaluation.checks,
    regressionChecks: regression.filter((id) => evaluation.checks[id]?.passed === true),
    brokenRegressionChecks: regression.filter((id) => evaluation.checks[id]?.passed !== true),
    criteriaMetAtStart: scoreCriteria(task, evaluation.checks)
      .filter((c) => c.status === 'met')
      .map((c) => c.id),
    validationPassesAtStart: task.validation.commands.every(
      (c) => evaluation.checks[c.id]?.passed === true,
    ),
  };
}

/** Regression checks that passed at the start and fail now. */
export function regressionsOf(
  baseline: TaskBaseline,
  checks: Readonly<Record<string, CheckOutcome>>,
): string[] {
  return baseline.regressionChecks.filter((id) => checks[id]?.passed !== true);
}
