import { randomBytes } from 'node:crypto';
import { mkdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

import type { HarnessConfig } from '../config/config.js';
import { ContextBuilder } from '../context/builder.js';
import { CompactionConfigSchema } from '../context/compaction.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import type { Logger } from '../core/logger.js';
import type { ProcessRunner } from '../infrastructure/process/process-runner.js';
import type { ApprovalHandler } from '../orchestration/approvals.js';
import { budgetUsage, type RunBudget } from '../orchestration/budget.js';
import type { WorkflowEvent } from '../orchestration/events.js';
import { WorkflowEngine, type WorkflowRunResult } from '../orchestration/orchestrator.js';
import { InMemoryWorkflowRunStore, type WorkflowRunState } from '../persistence/run-store.js';
import { ValidationRunner } from '../validation/runner.js';
import type { GitClient } from '../workspace/git.js';
import { WorkspaceManager } from '../workspace/manager.js';
import {
  createDevelopmentWorkflow,
  DEFAULT_MAX_CORRECTIONS,
  type FeatureRole,
} from '../workflows/feature/workflow.js';
import {
  baselineOf,
  evaluateCommit,
  regressionsOf,
  scoreCriteria,
  type TaskBaseline,
  type TaskPlans,
} from './evaluate.js';
import { judgeRun } from './judge.js';
import {
  loadResults,
  runKey,
  saveResults,
  type BenchmarkResults,
  type RunRecord,
} from './results.js';
import { createSnapshot, SNAPSHOT_AUTHOR } from './snapshot.js';
import { seededShuffle } from './stats.js';
import { variantFor, type ResolvedStrategy } from './strategies.js';
import { BenchmarkError, isInside, type LoadedSuite, type ResolvedTask } from './suite.js';

const STEP_ROLES: Readonly<Record<string, FeatureRole>> = {
  plan: 'planner',
  implement: 'implementer',
  review: 'reviewer',
  correct: 'corrector',
};

const TASK_ID = 'bench-task';

export interface BenchmarkRunnerDeps {
  readonly agents: AgentRegistry;
  readonly git: GitClient;
  readonly processRunner: ProcessRunner;
  readonly config: HarnessConfig;
  readonly logger?: Logger;
  readonly now?: () => Date;
}

export type BenchmarkProgress =
  | { readonly type: 'baseline'; readonly taskId: string; readonly baseline: TaskBaseline }
  | {
      readonly type: 'run-started';
      readonly key: string;
      readonly index: number;
      readonly total: number;
    }
  | { readonly type: 'run-finished'; readonly record: RunRecord; readonly remaining: number }
  | { readonly type: 'skipped'; readonly key: string; readonly reason: string };

export interface BenchmarkRunOptions {
  readonly suite: LoadedSuite;
  readonly strategies: readonly ResolvedStrategy[];
  /** Task ids to run (default: all). */
  readonly taskIds?: readonly string[];
  readonly repetitions: number;
  /** Seed for the run order. */
  readonly seed: number;
  /** Strategy the report compares against. Default: the first strategy. */
  readonly baseline?: string;
  /** Authorized plans per task id (visible validation and hidden checks). */
  readonly plans: ReadonlyMap<string, TaskPlans>;
  /** Results directory (absolute). Holds results.json and evaluation logs. */
  readonly output: string;
  /** Scratch directory for snapshots and agent worktrees (absolute). */
  readonly workRoot: string;
  /** Continue the results already in `output` (same suite and settings). */
  readonly resume?: boolean;
  /** Keep each run's snapshot and worktree (for debugging). */
  readonly keepWorkspaces?: boolean;
  /** Optional supplementary LLM judge. */
  readonly judge?: { readonly providerId: string; readonly model?: string };
  /** Per-step timeouts (from settings). */
  readonly timeouts?: Partial<Record<FeatureRole | 'validation', number>>;
  readonly environment: BenchmarkResults['environment'];
  readonly signal?: AbortSignal;
  readonly onProgress?: (event: BenchmarkProgress) => void;
}

/**
 * Runs every (task, strategy, repetition) once, in a seeded interleaved
 * order, each in a fresh snapshot of the task's starting commit. Scores each
 * run with deterministic checks only, and saves after every run.
 */
export class BenchmarkRunner {
  readonly #now: () => Date;

  constructor(private readonly deps: BenchmarkRunnerDeps) {
    this.#now = deps.now ?? (() => new Date());
  }

  async run(options: BenchmarkRunOptions): Promise<BenchmarkResults> {
    const tasks = selectTasks(options.suite, options.taskIds);
    if (options.strategies.length === 0) {
      throw new BenchmarkError('UNKNOWN_STRATEGY', 'Choose at least one strategy');
    }
    const workRoot = await prepareDirectory(options.workRoot);
    const output = await prepareDirectory(options.output);
    assertSeparated(options.suite, tasks, workRoot, output);
    for (const task of tasks) {
      if (!options.plans.has(task.task.id)) {
        throw new BenchmarkError(
          'INVALID_SUITE',
          `No authorized validation plan for task ${task.task.id}`,
        );
      }
    }

    const keys = tasks.flatMap((t) =>
      options.strategies.flatMap((s) =>
        Array.from({ length: options.repetitions }, (_, i) => runKey(t.task.id, s.id, i + 1)),
      ),
    );
    const order = seededShuffle(keys, options.seed);
    const baselineStrategy = options.baseline ?? options.strategies[0]?.id ?? '';
    if (!options.strategies.some((s) => s.id === baselineStrategy)) {
      throw new BenchmarkError(
        'UNKNOWN_STRATEGY',
        `Baseline strategy "${baselineStrategy}" is not one of the strategies run`,
      );
    }
    const settings: BenchmarkResults['settings'] = {
      strategies: options.strategies.map((s) => toPlainStrategy(s)),
      tasks: tasks.map((t) => t.task.id),
      repetitions: options.repetitions,
      seed: options.seed,
      baseline: baselineStrategy,
      judge: options.judge?.providerId ?? null,
      order,
    };
    let results = await this.#initialResults(options, settings, tasks);

    for (const task of tasks) {
      if (results.baselines[task.task.id]) continue;
      options.signal?.throwIfAborted();
      const baseline = await this.#baseline(task, options, workRoot, output);
      results = { ...results, baselines: { ...results.baselines, [task.task.id]: baseline } };
      await this.#save(output, results);
      options.onProgress?.({ type: 'baseline', taskId: task.task.id, baseline });
    }

    const done = new Set(results.runs.map((r) => r.key));
    const pending = order.filter((key) => !done.has(key));
    for (const [i, key] of pending.entries()) {
      if (options.signal?.aborted) break;
      const [taskId, strategyId, repetition] = key.split('/') as [string, string, string];
      const task = tasks.find((t) => t.task.id === taskId);
      const strategy = options.strategies.find((s) => s.id === strategyId);
      const baseline = results.baselines[taskId];
      if (!task || !strategy || !baseline) continue;
      options.onProgress?.({
        type: 'run-started',
        key,
        index: done.size + i + 1,
        total: order.length,
      });
      const record = await this.#runOne({
        key,
        order: order.indexOf(key),
        task,
        strategy,
        repetition: Number(repetition),
        baseline,
        options,
        workRoot,
        output,
      });
      if (options.signal?.aborted && record.workflow.status === 'canceled') {
        // An interrupted run says nothing about the strategy: leave it for --resume.
        options.onProgress?.({ type: 'skipped', key, reason: 'interrupted' });
        break;
      }
      results = { ...results, runs: [...results.runs, record] };
      await this.#save(output, results);
      options.onProgress?.({
        type: 'run-finished',
        record,
        remaining: pending.length - i - 1,
      });
    }
    return results;
  }

  async #initialResults(
    options: BenchmarkRunOptions,
    settings: BenchmarkResults['settings'],
    tasks: readonly ResolvedTask[],
  ): Promise<BenchmarkResults> {
    const existing = await loadResults(options.output);
    const now = this.#now().toISOString();
    if (existing) {
      if (!options.resume) {
        throw new BenchmarkError(
          'RESULTS_MISMATCH',
          `${options.output} already holds benchmark results. Choose another --out, or continue them with --resume.`,
        );
      }
      if (existing.suite.fingerprint !== options.suite.fingerprint) {
        throw new BenchmarkError(
          'RESULTS_MISMATCH',
          'The suite (or its hidden files) changed since these results were recorded; start a new results directory',
        );
      }
      const same = JSON.stringify(existing.settings) === JSON.stringify(settings);
      if (!same) {
        throw new BenchmarkError(
          'RESULTS_MISMATCH',
          'Resume with the same strategies, tasks, repetitions, seed, baseline and judge as the original run',
        );
      }
      return existing;
    }
    return {
      schemaVersion: 1,
      suite: {
        id: options.suite.suite.id,
        file: options.suite.file,
        fingerprint: options.suite.fingerprint,
      },
      createdAt: now,
      updatedAt: now,
      settings,
      environment: options.environment,
      tasks: tasks.map(({ task }) => ({
        id: task.id,
        title: task.title,
        tags: task.tags,
        criteria: task.acceptanceCriteria.map((c) => c.id),
        expected: Object.fromEntries(
          Object.entries(task.expected).filter(
            (entry): entry is [string, number] => entry[1] !== undefined,
          ),
        ),
      })),
      baselines: {},
      runs: [],
    };
  }

  async #save(output: string, results: BenchmarkResults): Promise<void> {
    await saveResults(output, { ...results, updatedAt: this.#now().toISOString() });
  }

  async #baseline(
    resolved: ResolvedTask,
    options: BenchmarkRunOptions,
    workRoot: string,
    output: string,
  ): Promise<TaskBaseline> {
    const dir = path.join(workRoot, `baseline-${resolved.task.id}-${suffix()}`);
    try {
      const snapshot = await createSnapshot({
        git: this.deps.git,
        source: resolved.repository,
        commit: resolved.task.commit,
        directory: path.join(dir, 'repo'),
      });
      const evaluation = await evaluateCommit({
        git: this.deps.git,
        repository: snapshot.repository,
        commit: snapshot.commit,
        directory: path.join(output, 'evaluation', `baseline-${resolved.task.id}-${suffix()}`),
        task: resolved.task,
        hiddenFiles: resolved.hiddenFiles,
        runner: this.#evaluationRunner(output),
        plans: requirePlans(options, resolved.task.id),
        label: `baseline-${resolved.task.id}`,
        ...(options.signal && { signal: options.signal }),
      });
      return baselineOf(resolved.task, evaluation);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** Logs of evaluation runs stay with the results, never where agents work. */
  #evaluationRunner(output: string): ValidationRunner {
    return new ValidationRunner({
      processRunner: this.deps.processRunner,
      logDirectory: path.join(output, 'evaluation-logs'),
    });
  }

  async #runOne(run: {
    key: string;
    order: number;
    task: ResolvedTask;
    strategy: ResolvedStrategy;
    repetition: number;
    baseline: TaskBaseline;
    options: BenchmarkRunOptions;
    workRoot: string;
    output: string;
  }): Promise<RunRecord> {
    const { task: resolved, strategy, options } = run;
    const task = resolved.task;
    const plans = requirePlans(options, task.id);
    const startedAt = this.#now();
    const runDir = path.join(run.workRoot, `${run.key.replaceAll('/', '-')}-${suffix()}`);
    const contamination = new ContaminationMonitor(
      [resolved.hiddenFiles, options.suite.file, run.output].filter((p): p is string => p !== null),
    );
    let interventions = 0;
    const approvals: ApprovalHandler = () => {
      interventions += 1;
      // Never granted automatically: the run pauses here, as it would for a person.
      return {
        approved: false,
        deferred: true,
        comment:
          'Benchmark: approvals are never granted automatically (counted as an intervention)',
      };
    };
    const agents = Object.fromEntries(
      strategy.roles.map((role) => [
        role,
        { providerId: strategy.agents[role], model: strategy.models[role] ?? null },
      ]),
    );
    const base = {
      key: run.key,
      taskId: task.id,
      strategyId: strategy.id,
      repetition: run.repetition,
      order: run.order,
      startedAt: startedAt.toISOString(),
      agents,
      judge: null,
    };

    let state: WorkflowRunState | undefined;
    let result: WorkflowRunResult<unknown> | undefined;
    let started = Date.now();
    try {
      const snapshot = await createSnapshot({
        git: this.deps.git,
        source: resolved.repository,
        commit: task.commit,
        directory: path.join(runDir, 'repo'),
      });
      const workspaces = new WorkspaceManager({
        git: this.deps.git,
        root: path.join(runDir, 'worktrees'),
        branchPrefix: 'bench/',
      });
      const engine = new WorkflowEngine({
        agents: this.deps.agents,
        store: new InMemoryWorkflowRunStore(),
        workspaces,
        ...(this.deps.logger && { logger: this.deps.logger }),
      });
      const maxCorrections =
        strategy.maxCorrections ??
        task.maxCorrections ??
        options.suite.suite.defaults.maxCorrections ??
        DEFAULT_MAX_CORRECTIONS;
      const workflow = createDevelopmentWorkflow(
        {
          workspaces,
          ...(strategy.stages.validation && {
            validation: {
              runner: new ValidationRunner({
                processRunner: this.deps.processRunner,
                logDirectory: path.join(runDir, 'validation-logs'),
              }),
              plan: plans.visible,
            },
          }),
          agents: strategy.agents,
          models: strategy.models,
          maxCorrections,
          continueImplementationSession: strategy.session === 'resume',
          ...(options.timeouts && { timeouts: options.timeouts }),
          commitAuthor: SNAPSHOT_AUTHOR,
          context: {
            builder: new ContextBuilder({ budget: { maxTokens: strategy.context.maxTokens } }),
            ...(strategy.context.repositoryState && { git: this.deps.git }),
            compaction: CompactionConfigSchema.parse({
              ...this.deps.config.context.compaction,
              enabled: strategy.context.compaction,
            }),
            capabilities: (id: string) => this.deps.agents.find(id)?.capabilities,
          },
        },
        variantFor(strategy),
      );
      const budget: RunBudget | undefined = task.budget ?? options.suite.suite.defaults.budget;
      started = Date.now();
      result = await engine.run(
        workflow,
        {
          requirements: task.requirements,
          title: task.title,
          // Every strategy gets the same task: requirements and criteria, never the hidden checks.
          acceptanceCriteria: task.acceptanceCriteria.map((c) => ({
            id: c.id,
            description: c.description,
            verification: c.verification,
          })),
        },
        {
          allowWrite: true,
          workspace: {
            repository: snapshot.repository,
            base: snapshot.commit,
            taskId: TASK_ID,
            cleanup: 'keep',
          },
          approvals,
          ...(budget && { budget }),
          ...(options.signal && { signal: options.signal }),
          onEvent: (event) => {
            contamination.observe(event);
          },
        },
      );
      state = result.state;
      const durationMs = Date.now() - started;
      for (const output of Object.values(state.outputs)) contamination.scan(output);

      // Judge what the run left behind: committed rounds plus anything uncommitted.
      const workspace = await workspaces.get(TASK_ID);
      if (!workspace) throw new Error('the run left no workspace');
      await workspaces.commit(TASK_ID, 'benchmark: final state', { author: SNAPSHOT_AUTHOR });
      const changes = await workspaces.changes(TASK_ID);
      const evaluation = await evaluateCommit({
        git: this.deps.git,
        repository: snapshot.repository,
        commit: changes.headCommit,
        directory: path.join(
          run.output,
          'evaluation',
          `${run.key.replaceAll('/', '-')}-${suffix()}`,
        ),
        task,
        hiddenFiles: resolved.hiddenFiles,
        runner: this.#evaluationRunner(run.output),
        plans,
        label: run.key.replaceAll('/', '-'),
        ...(options.signal && { signal: options.signal }),
      });
      const judge = options.judge
        ? await judgeRun({
            agents: this.deps.agents,
            providerId: options.judge.providerId,
            ...(options.judge.model !== undefined && { model: options.judge.model }),
            task,
            diff: await workspaces.diff(TASK_ID),
            workingDirectory: workspace.path,
            ...(options.signal && { signal: options.signal }),
          })
        : null;
      return recordOf({
        base,
        finishedAt: this.#now(),
        result,
        state,
        durationMs,
        interventions,
        task,
        baseline: run.baseline,
        evaluation: {
          commit: evaluation.commit,
          filesChanged: changes.summary.filesChanged,
          checks: evaluation.checks,
          durationMs: evaluation.durationMs,
        },
        contamination: contamination.evidence,
        judge,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger?.warn(`benchmark run ${run.key} failed in the harness: ${message}`);
      return recordOf({
        base,
        finishedAt: this.#now(),
        result,
        state,
        durationMs: Date.now() - started,
        interventions,
        task,
        baseline: run.baseline,
        evaluation: null,
        contamination: contamination.evidence,
        judge: null,
        harnessError: message,
      });
    } finally {
      if (!options.keepWorkspaces) await rm(runDir, { recursive: true, force: true });
    }
  }
}

/**
 * Looks for signs that an agent reached the hidden material: any of the
 * watched paths in an agent's tool calls, messages or outputs. A match makes
 * the run invalid (excluded from metrics, listed in the report).
 */
export class ContaminationMonitor {
  readonly #needles: string[];
  readonly #evidence = new Set<string>();

  constructor(paths: readonly string[]) {
    this.#needles = [...new Set(paths.flatMap((p) => [p, p.split(path.sep).join('/')]))].filter(
      (p) => p.length > 3,
    );
  }

  observe(event: WorkflowEvent): void {
    if (event.type !== 'agent-event') return;
    const inner = event.event;
    if (inner.type === 'tool-call')
      this.scan(inner.input, `${event.stepId}: tool ${inner.toolName}`);
    else if (inner.type === 'text') this.scan(inner.text, `${event.stepId}: message`);
  }

  scan(value: unknown, where = 'output'): void {
    if (value === undefined || value === null) return;
    const haystack = typeof value === 'string' ? value : JSON.stringify(value);
    for (const needle of this.#needles) {
      if (haystack.includes(needle)) this.#evidence.add(`${where} mentions ${needle}`);
    }
  }

  get evidence(): string[] {
    return [...this.#evidence];
  }
}

function recordOf(input: {
  base: Omit<
    RunRecord,
    | 'finishedAt'
    | 'valid'
    | 'excludedReason'
    | 'workflow'
    | 'evaluation'
    | 'outcome'
    | 'usage'
    | 'contamination'
  >;
  finishedAt: Date;
  result: WorkflowRunResult<unknown> | undefined;
  state: WorkflowRunState | undefined;
  durationMs: number;
  interventions: number;
  task: ResolvedTask['task'];
  baseline: TaskBaseline;
  evaluation: {
    commit: string;
    filesChanged: number;
    checks: NonNullable<RunRecord['evaluation']>['checks'];
    durationMs: number;
  } | null;
  contamination: string[];
  judge: RunRecord['judge'];
  harnessError?: string;
}): RunRecord {
  const { result, state } = input;
  const workflow: RunRecord['workflow'] = result
    ? {
        status: result.status,
        errorCode: result.status === 'failed' ? result.error.code : null,
        errorMessage: result.status === 'failed' ? result.error.message : null,
        failedStep: result.status === 'failed' ? (result.error.stepId ?? null) : null,
      }
    : {
        status: 'not-started',
        errorCode: 'HARNESS_ERROR',
        errorMessage: input.harnessError ?? null,
        failedStep: null,
      };
  const usage = usageOf(state, input.durationMs, input.interventions);

  let evaluation: RunRecord['evaluation'] = null;
  let outcome: RunRecord['outcome'] = null;
  if (input.evaluation) {
    const criteria = scoreCriteria(input.task, input.evaluation.checks);
    const regressions = regressionsOf(input.baseline, input.evaluation.checks);
    const validationPassed = input.task.validation.commands.every(
      (c) => input.evaluation?.checks[c.id]?.passed === true,
    );
    evaluation = { ...input.evaluation, criteria, regressions, validationPassed };
    const checked = criteria.filter((c) => c.status !== 'unchecked');
    const met = checked.filter((c) => c.status === 'met').length;
    const checksPass = validationPassed && met === checked.length && regressions.length === 0;
    const claimedSuccess =
      workflow.status === 'succeeded' || workflow.status === 'awaiting-approval';
    const success = claimedSuccess && checksPass;
    outcome = {
      success,
      firstPass: success && usage.corrections === 0,
      criteriaMet: met,
      criteriaChecked: checked.length,
      regression: regressions.length > 0,
      claimedSuccess,
      falseSuccess: claimedSuccess && !checksPass,
      missedSuccess: !claimedSuccess && checksPass,
    };
  }
  const suspected = input.contamination.length > 0;
  const excludedReason = suspected
    ? 'an agent referred to hidden evaluation material'
    : input.harnessError !== undefined
      ? `harness error: ${input.harnessError}`
      : null;
  return {
    ...input.base,
    finishedAt: input.finishedAt.toISOString(),
    valid: excludedReason === null,
    excludedReason,
    workflow,
    evaluation,
    outcome,
    usage,
    contamination: { suspected, evidence: input.contamination },
  };
}

function usageOf(
  state: WorkflowRunState | undefined,
  durationMs: number,
  interventions: number,
): RunRecord['usage'] {
  const attempts = state?.attempts ?? [];
  const measured = budgetUsage(attempts, state?.activeMs ?? 0);
  const callsByRole: Record<string, number> = {};
  for (const attempt of attempts) {
    if (attempt.kind !== 'agent') continue;
    const role = STEP_ROLES[attempt.stepId] ?? attempt.stepId;
    callsByRole[role] = (callsByRole[role] ?? 0) + 1;
  }
  const calls = measured.agentAttempts;
  const withTokens = calls - measured.attemptsWithoutTokens;
  const withCost = calls - measured.attemptsWithoutCost;
  return {
    durationMs,
    activeMs: state?.activeMs ?? 0,
    llmCalls: calls,
    callsByRole,
    tokens: withTokens > 0 ? measured.tokens : null,
    tokenCoverage: calls === 0 ? 0 : withTokens / calls,
    costUsd: withCost > 0 ? measured.costUsd : null,
    corrections: state?.visits['correct'] ?? 0,
    validationRounds: state?.visits['validate'] ?? 0,
    reviewRounds: state?.visits['review'] ?? 0,
    humanInterventions: interventions,
  };
}

function selectTasks(suite: LoadedSuite, ids: readonly string[] | undefined): ResolvedTask[] {
  if (!ids || ids.length === 0) return [...suite.tasks];
  const unknown = ids.filter((id) => !suite.tasks.some((t) => t.task.id === id));
  if (unknown.length > 0) {
    throw new BenchmarkError(
      'INVALID_SUITE',
      `Unknown task(s): ${unknown.join(', ')}. Tasks: ${suite.tasks.map((t) => t.task.id).join(', ')}`,
    );
  }
  return suite.tasks.filter((t) => ids.includes(t.task.id));
}

function requirePlans(options: BenchmarkRunOptions, taskId: string): TaskPlans {
  const plans = options.plans.get(taskId);
  if (!plans) throw new BenchmarkError('INVALID_SUITE', `No plans for task ${taskId}`);
  return plans;
}

/**
 * Agents work under `workRoot`. Hidden files, the suite and the results
 * (evaluation logs) must not be reachable from there, and agent work must not
 * land in the suite or a source repository.
 */
function assertSeparated(
  suite: LoadedSuite,
  tasks: readonly ResolvedTask[],
  workRoot: string,
  output: string,
): void {
  const problems: string[] = [];
  if (isInside(output, workRoot) || isInside(workRoot, output)) {
    problems.push('the results directory and the work directory must not contain each other');
  }
  if (isInside(workRoot, suite.directory)) {
    problems.push('the work directory must be outside the suite directory');
  }
  for (const task of tasks) {
    if (isInside(workRoot, task.repository) || isInside(output, task.repository)) {
      problems.push(`work and results directories must be outside ${task.repository}`);
    }
    if (
      task.hiddenFiles &&
      (isInside(task.hiddenFiles, workRoot) || isInside(workRoot, task.hiddenFiles))
    ) {
      problems.push(`hidden files of ${task.task.id} must be outside the work directory`);
    }
  }
  if (problems.length > 0) {
    throw new BenchmarkError(
      'HIDDEN_TESTS_EXPOSED',
      `Unsafe benchmark layout: ${problems.join('; ')}`,
    );
  }
}

async function prepareDirectory(directory: string): Promise<string> {
  if (!path.isAbsolute(directory)) {
    throw new BenchmarkError('INVALID_SUITE', `Expected an absolute directory: ${directory}`);
  }
  await mkdir(directory, { recursive: true });
  return realpath(directory);
}

function toPlainStrategy(s: ResolvedStrategy): BenchmarkResults['settings']['strategies'][number] {
  return {
    id: s.id,
    description: s.description,
    stages: { ...s.stages },
    agents: { ...s.agents },
    models: { ...s.models },
    maxCorrections: s.maxCorrections,
    session: s.session,
    context: { ...s.context },
    roles: [...s.roles],
    notes: [...s.notes],
  };
}

function suffix(): string {
  return randomBytes(3).toString('hex');
}
