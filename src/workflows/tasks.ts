import { randomBytes } from 'node:crypto';

import type { ContextBuilder } from '../context/builder.js';
import type { ProjectKnowledgeStore } from '../context/knowledge.js';
import type { HarnessConfig } from '../config/config.js';
import type {
  ResolvedWorkflowSettings,
  WorkflowKind,
  WorkflowsSettings,
} from '../config/settings.js';
import { HarnessError } from '../core/errors.js';
import { runProjectInit, type ProjectInitResult } from '../memory/init.js';
import type { MemoryPreview, ProjectMemoryManager } from '../memory/store.js';
import type { MemoryUpdate } from '../memory/updates.js';
import type { ApprovalHandler } from '../orchestration/approvals.js';
import type { WorkflowEventListener } from '../orchestration/events.js';
import type {
  CancelOutcome,
  WorkflowEngine,
  WorkflowRunResult,
} from '../orchestration/orchestrator.js';
import { isTerminal, type WorkflowRunStatus } from '../orchestration/state-machine.js';
import type { RecordStore } from '../persistence/record-store.js';
import type { RunBudget } from '../orchestration/budget.js';
import type { StoredRouting, TaskRouter } from '../routing/router.js';
import type { LeaseHolder } from '../persistence/record-store.js';
import type { WorkflowRunState } from '../persistence/run-store.js';
import {
  authorizeValidation,
  type ValidationApprover,
  type ValidationPlan,
  type ValidationTrustStore,
} from '../validation/authorization.js';
import { formatCommand } from '../validation/commands.js';
import { detectProject } from '../validation/detect.js';
import { loadProjectConfig, type LoadedProjectConfig } from '../validation/project-config.js';
import type { ValidationRunner } from '../validation/runner.js';
import type { ChangeSet } from '../workspace/changes.js';
import type { GitClient } from '../workspace/git.js';
import type { WorkspaceManager } from '../workspace/manager.js';
import { detectRepository } from '../workspace/repository.js';
import { createArchitectWorkflow } from './architect/workflow.js';
import type { ArchitectResult } from './architect/schemas.js';
import {
  prepareFeatureValidation,
  activateRouting,
  resumeFeatureWorkflow,
  runDevelopmentWorkflow,
  type DevelopmentKind,
  type FeatureRunDependencies,
} from './feature/run.js';
import type { FeatureResult } from './feature/schemas.js';
import {
  FeatureTaskRecorder,
  type ArchivedOutput,
  type FeatureTaskOptions,
  type FeatureTaskState,
} from './feature/task-state.js';
import type { DevelopmentResult } from './feature/workflow.js';
import { createReviewWorkflow, type ReviewResult } from './review/workflow.js';

export interface ProjectCheck {
  readonly repository: string | null;
  readonly projectConfig?: string | null;
  readonly settings?: WorkflowsSettings | null;
  readonly validation?: {
    readonly source: string;
    readonly trusted: boolean;
    readonly commands: readonly { id: string; kind: string; display: string }[];
  } | null;
  readonly memory?: { readonly files: number; readonly hasMemory: boolean } | null;
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

export type TaskErrorCode =
  'TASK_NOT_FOUND' | 'AMBIGUOUS_TASK' | 'NOT_A_WORKSPACE_TASK' | 'NOT_RESUMABLE';

export class TaskError extends HarnessError {
  declare readonly code: TaskErrorCode;
}

export interface TaskServiceDependencies {
  readonly engine: WorkflowEngine;
  readonly workspaces: WorkspaceManager;
  readonly validation: ValidationRunner;
  readonly validationTrust: ValidationTrustStore;
  readonly git: GitClient;
  readonly config: HarnessConfig;
  readonly tasks: RecordStore<FeatureTaskState>;
  readonly archive: RecordStore<ArchivedOutput>;
  readonly knowledge?: ProjectKnowledgeStore;
  readonly memory?: ProjectMemoryManager;
  /** A new builder per run keeps session ledgers apart. */
  readonly createContextBuilder: () => ContextBuilder;
  /** Registers fallback chains and records rate limits. Needed for routed tasks with fallbacks. */
  readonly router?: TaskRouter;
}

export interface TaskRunHooks {
  /** Final human approval (feature). */
  readonly approve?: ApprovalHandler;
  /** Approves repository validation commands that are not trusted yet. */
  readonly approveValidation?: ValidationApprover;
  readonly signal?: AbortSignal;
  readonly onEvent?: WorkflowEventListener;
}

export interface StartTaskOptions extends TaskRunHooks {
  /** Any directory inside the repository. */
  readonly repository: string;
  /** Base commit-ish. Default `HEAD`. */
  readonly base?: string;
  readonly requirements: string;
  readonly title?: string;
  readonly taskId?: string;
  /**
   * true: work in the project checkout (fails if it isn't clean). false: a
   * separate worktree. Unset: `workspaces.mode`, falling back to a worktree
   * (with a warning) when the checkout can't be used.
   */
  readonly projectCheckout?: boolean;
  readonly stayOnBranch?: boolean;
  readonly settings: ResolvedWorkflowSettings;
  /** `TaskRouter.route(...).stored`: stored with the task; sets its budget and fallbacks. */
  readonly routing?: StoredRouting;
}

export interface ReviewTaskOptions extends TaskRunHooks {
  /** Caller-assigned id for the new review run. */
  readonly runId?: string;
  readonly title?: string;
  readonly repository: string;
  /** Review this task's branch (its worktree) instead of the repository. */
  readonly taskId?: string;
  /** Base commit-ish for the repository review. Default `HEAD` (uncommitted changes). */
  readonly base?: string;
  /** What to pay attention to. */
  readonly focus?: string;
  readonly settings: ResolvedWorkflowSettings;
  readonly routing?: StoredRouting;
}

export type TaskResult =
  | WorkflowRunResult<FeatureResult | DevelopmentResult>
  | WorkflowRunResult<ReviewResult>
  | WorkflowRunResult<ArchitectResult>;

/** One row of `status`. */
export interface TaskSummary {
  readonly taskId: string;
  readonly runId: string;
  readonly workflow: string;
  readonly title: string;
  readonly status: WorkflowRunStatus;
  /** Derived: running in a live process, interrupted, or waiting for approval. */
  readonly activity: 'running' | 'interrupted' | 'awaiting-approval' | 'finished';
  readonly stage: string | null;
  readonly branch: string | null;
  readonly updatedAt: string;
  readonly holder?: LeaseHolder;
}

/**
 * Starts, resumes, lists, cancels and inspects tasks. The CLI is a thin
 * shell over this; library users can call it directly. Every task is
 * recorded (task state at every checkpoint), so it shows up in `status` and
 * can be resumed or canceled from another process.
 */
export class TaskService {
  constructor(private readonly deps: TaskServiceDependencies) {}

  /** Plans the validation plan a development task needs, per its settings. */
  async prepareValidation(options: {
    repository: string;
    base: string;
    settings: ResolvedWorkflowSettings;
    approveValidation?: ValidationApprover;
  }): Promise<ValidationPlan | undefined> {
    if (!options.settings.validation.run) return undefined;
    const plan = await prepareFeatureValidation({
      git: this.deps.git,
      repository: options.repository,
      base: options.base,
      trustStore: this.deps.validationTrust,
      ...(options.approveValidation && { approve: options.approveValidation }),
    });
    const { only, failFast } = options.settings.validation;
    if (only === null && failFast === null) return plan;
    try {
      return plan.select({
        ...(only !== null && { only }),
        ...(failFast !== null && { failFast }),
      });
    } catch (error) {
      throw new HarnessError(
        'INVALID_SETTINGS',
        error instanceof Error ? error.message : String(error),
      );
    }
  }

  async start(
    kind: DevelopmentKind,
    options: StartTaskOptions,
  ): Promise<WorkflowRunResult<FeatureResult | DevelopmentResult>> {
    const checkout = await detectRepository(this.deps.git, options.repository);
    const { root } = checkout;
    const requestedBase = options.base ?? 'HEAD';
    const currentBranch = options.stayOnBranch ? checkout.branch : undefined;
    if (options.stayOnBranch) {
      if (options.projectCheckout === false || requestedBase !== 'HEAD')
        throw new HarnessError(
          'INVALID_SETTINGS',
          'Staying on the current branch uses the project checkout and HEAD.',
        );
      if (
        !currentBranch ||
        !checkout.headCommit ||
        checkout.status.dirty ||
        checkout.operationInProgress
      )
        throw new HarnessError(
          'INVALID_SETTINGS',
          'Check out a branch with a clean working tree and finish any Git operation first.',
        );
    }
    const { projectCheckout, notes } = await this.#workspaceMode(
      root,
      options.stayOnBranch ? true : options.projectCheckout,
    );
    const base =
      options.stayOnBranch && checkout.headCommit
        ? checkout.headCommit
        : projectCheckout
          ? await this.deps.workspaces.resolveBase(root, requestedBase)
          : requestedBase;
    const validationPlan = await this.prepareValidation({
      repository: root,
      base,
      settings: options.settings,
      ...(options.approveValidation && { approveValidation: options.approveValidation }),
    });
    const s = options.settings;
    return runDevelopmentWorkflow(this.#developmentDeps(), {
      kind,
      repository: root,
      base,
      requirements: options.requirements,
      ...(projectCheckout && { projectCheckout: true }),
      ...(currentBranch !== undefined && { currentBranch }),
      ...(notes.length > 0 && { workspaceNotes: notes }),
      ...(options.title !== undefined && { title: options.title }),
      ...(validationPlan && { validationPlan }),
      validationSelection: { only: s.validation.only, failFast: s.validation.failFast },
      agents: s.agents,
      models: s.models,
      efforts: s.efforts,
      maxCorrections: s.maxCorrections,
      ...(options.taskId !== undefined && { taskId: options.taskId }),
      ...(options.routing && { routing: options.routing }),
      workflowOptions: { timeouts: s.timeouts },
      ...this.#hooks(options),
    });
  }

  /** Explicit choice wins; otherwise the configured mode, if the checkout can take a task. */
  async #workspaceMode(
    root: string,
    requested: boolean | undefined,
  ): Promise<{ projectCheckout: boolean; notes: string[] }> {
    if (requested !== undefined) return { projectCheckout: requested, notes: [] };
    if (this.deps.config.workspaces.mode !== 'project-checkout')
      return { projectCheckout: false, notes: [] };
    const problem = await this.deps.workspaces.projectCheckoutProblem(root);
    if (problem === null) return { projectCheckout: true, notes: [] };
    return {
      projectCheckout: false,
      notes: [
        `Working in a separate worktree instead of your checkout: ${problem}. Its branch stays checked out there; to check it out in your repository, remove the worktree first (git worktree remove <path>).`,
      ],
    };
  }

  async review(options: ReviewTaskOptions): Promise<WorkflowRunResult<ReviewResult>> {
    const { root } = await detectRepository(this.deps.git, options.repository);
    let directory = root;
    let base = options.base ?? 'HEAD';
    if (options.taskId !== undefined) {
      const task = await this.find(options.taskId);
      const workspace = await this.deps.workspaces.get(task.taskId);
      if (!task.workspace || !workspace || workspace.status === 'removed') {
        throw new TaskError(
          'NOT_A_WORKSPACE_TASK',
          `Task "${task.taskId}" has no worktree to review`,
        );
      }
      directory = workspace.path;
      if (workspace.projectCheckout)
        await this.#checkReviewCheckout(workspace.path, workspace.branch);
      base = options.base ?? workspace.baseCommit;
    }
    const baseCommit = await this.#resolve(directory, base);
    const taskId = options.runId ?? newTaskId('review');
    const taskOptions: FeatureTaskOptions = {
      ...this.#baseOptions('review', root, baseCommit, options.settings, options.routing),
      reviewTarget: { taskId: options.taskId ?? null, base: options.base ?? null },
    };
    this.#activate(taskOptions.routing);
    const workflow = this.#reviewWorkflow(taskOptions, root, baseCommit);
    const recorder = new FeatureTaskRecorder(this.deps.tasks, this.deps.archive, taskOptions);
    return this.deps.engine.run(
      workflow,
      {
        requirements: options.focus ?? 'Review these changes before they are merged.',
        title:
          options.title ??
          (options.taskId !== undefined
            ? `Review of task ${options.taskId}`
            : 'Review of local changes'),
        directory,
        baseCommit,
      },
      {
        runId: taskId,
        workingDirectory: directory,
        onCheckpoint: recorder.checkpoint,
        ...budgetOf(taskOptions),
        ...this.#hooks(options),
      },
    );
  }

  async architect(options: StartTaskOptions): Promise<WorkflowRunResult<ArchitectResult>> {
    const { root } = await detectRepository(this.deps.git, options.repository);
    const baseCommit = await this.#resolve(root, options.base ?? 'HEAD');
    const taskId = options.taskId ?? newTaskId('architect');
    const taskOptions = this.#baseOptions(
      'architect',
      root,
      baseCommit,
      options.settings,
      options.routing,
    );
    this.#activate(taskOptions.routing);
    const recorder = new FeatureTaskRecorder(this.deps.tasks, this.deps.archive, taskOptions);
    return this.deps.engine.run(
      this.#architectWorkflow(taskOptions),
      {
        requirements: options.requirements,
        ...(options.title !== undefined && { title: options.title }),
        baseCommit,
      },
      {
        runId: taskId,
        workingDirectory: root,
        onCheckpoint: recorder.checkpoint,
        ...budgetOf(taskOptions),
        ...this.#hooks(options),
      },
    );
  }

  /** Read-only inspection proposing project memory (and `.harness/config.json`). */
  async init(options: {
    repository: string;
    agent?: string;
    model?: string;
    timeoutMs?: number;
    approve?: ApprovalHandler;
    signal?: AbortSignal;
    onEvent?: WorkflowEventListener;
  }): Promise<WorkflowRunResult<ProjectInitResult>> {
    if (!this.deps.memory) throw new HarnessError('CONFIGURATION_ERROR', 'No memory manager');
    const model = options.model ?? this.deps.config.memory.initModel;
    return runProjectInit(
      {
        engine: this.deps.engine,
        manager: this.deps.memory,
        contextBuilder: this.deps.createContextBuilder(),
      },
      {
        repository: options.repository,
        agent: options.agent ?? this.deps.config.memory.initAgent,
        ...(model !== undefined && { model }),
        ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
        ...(options.approve && { approve: options.approve }),
        ...(options.signal && { signal: options.signal }),
        ...(options.onEvent && { onEvent: options.onEvent }),
      },
    );
  }

  /**
   * A reviewed update creating `.harness/config.json` from detected
   * validation commands (nothing runs). Undefined when the file exists or
   * nothing was detected.
   */
  async proposeProjectConfig(
    repository: string,
  ): Promise<
    | { readonly root: string; readonly update: MemoryUpdate; readonly preview: MemoryPreview }
    | { readonly root: string; readonly reason: 'exists' | 'nothing-detected' }
  > {
    const memory = this.#memory();
    const { root } = await detectRepository(this.deps.git, repository);
    if ((await memory.load(root)).memory.hasConfig) return { root, reason: 'exists' };
    const detection = await detectProject(root);
    if (detection.suggestions.length === 0) return { root, reason: 'nothing-detected' };
    const update = await memory.propose(root, {
      summary: 'Create .harness/config.json with detected validation commands',
      source: { kind: 'user', ref: 'harness init' },
      operations: [
        {
          op: 'create-config',
          validation: { commands: [...detection.suggestions], failFast: false },
        },
      ],
    });
    return { root, update, preview: await memory.preview(root, update) };
  }

  /** Writes a reviewed update; `approve` must return exactly true. */
  async applyMemoryUpdate(
    root: string,
    update: MemoryUpdate,
    approve: () => boolean | Promise<boolean>,
  ): Promise<{ files: string[] }> {
    return this.#memory().apply(root, update, { approve });
  }

  /**
   * Read-only checks of a repository for `doctor`: project config (working
   * tree and HEAD), validation commands and whether they are trusted.
   * `trust: true` records the commands as trusted (the caller showed them).
   */
  async inspectProject(
    directory: string,
    options: { trust?: boolean } = {},
  ): Promise<ProjectCheck> {
    let root: string;
    try {
      root = (await detectRepository(this.deps.git, directory)).root;
    } catch (error) {
      return {
        repository: null,
        problems: [`Not a Git repository: ${directory} (${errorText(error)})`],
        notes: [],
      };
    }
    const problems: string[] = [];
    const notes: string[] = [];
    let workingTree: LoadedProjectConfig | undefined;
    try {
      workingTree = await loadProjectConfig({ directory: root });
    } catch (error) {
      problems.push(errorText(error));
    }
    let committed: LoadedProjectConfig | undefined;
    try {
      committed = await loadProjectConfig({ directory: root, ref: 'HEAD', git: this.deps.git });
    } catch (error) {
      if (workingTree) problems.push(`At HEAD: ${errorText(error)}`);
    }
    if (workingTree && !committed) {
      notes.push(
        '.harness/config.json is not committed: fix and feature read validation commands from the base commit, so commit it first.',
      );
    }
    const commands = committed?.commands ?? [];
    let validation: ProjectCheck['validation'] = null;
    if (commands.length > 0 && committed) {
      const auth = await authorizeValidation({
        repositoryRoot: root,
        commands,
        source: 'project-config',
        origin: committed.source,
        trustStore: this.deps.validationTrust,
        ...(options.trust === true && { approve: () => true }),
      });
      validation = {
        source: committed.source,
        trusted: auth.authorized,
        commands: commands.map((c) => ({ id: c.id, kind: c.kind, display: formatCommand(c) })),
      };
    } else {
      const detection = await detectProject(root);
      notes.push(
        detection.suggestions.length > 0
          ? `No validation commands configured. Detected: ${detection.suggestions.map((c) => formatCommand(c)).join('; ')}. Run harness init to set them up.`
          : 'No validation commands configured and none detected; fix and feature need some in .harness/config.json.',
      );
    }
    const memory = this.deps.memory
      ? await this.deps.memory.load(root).catch(() => undefined)
      : undefined;
    return {
      repository: root,
      projectConfig: workingTree?.source ?? null,
      settings: workingTree?.config.workflows ?? null,
      validation,
      memory: memory
        ? {
            files: Object.keys(memory.files).length,
            hasMemory: Object.keys(memory.files).some((f) => !f.endsWith('config.json')),
          }
        : null,
      problems,
      notes,
    };
  }

  /** Continues an interrupted or paused task from its last checkpoint. */
  async resume(taskIdOrPrefix: string, hooks: TaskRunHooks = {}): Promise<TaskResult> {
    const task = await this.find(taskIdOrPrefix);
    const state = await this.deps.engine.store.get(task.runId);
    if (state && ['succeeded', 'failed', 'canceled'].includes(state.status)) {
      throw new TaskError(
        'NOT_RESUMABLE',
        `Task "${task.taskId}" already finished (${state.status}); only interrupted or paused tasks can be resumed. Start a new task instead.`,
      );
    }
    const o = task.options;
    const recorder = new FeatureTaskRecorder(this.deps.tasks, this.deps.archive, o);
    await recorder.restore(task.taskId);
    this.#activate(o.routing);
    const resumeOptions = {
      onCheckpoint: recorder.checkpoint,
      ...budgetOf(o),
      ...this.#hooks(hooks),
    };
    switch (o.workflow) {
      case 'review': {
        const state = await this.#runState(task);
        const input = state.input as { directory: string; baseCommit: string };
        if (o.reviewTarget?.taskId) {
          const target = await this.find(o.reviewTarget.taskId);
          const checkout = await this.deps.workspaces.get(target.taskId);
          if (checkout?.projectCheckout)
            await this.#checkReviewCheckout(checkout.path, checkout.branch);
        }
        return this.deps.engine.resume(
          this.#reviewWorkflow(o, o.repository, input.baseCommit),
          task.runId,
          resumeOptions,
        );
      }
      case 'architect':
        return this.deps.engine.resume(this.#architectWorkflow(o), task.runId, resumeOptions);
      case 'quick':
      case 'fix':
      case 'feature': {
        // Re-authorize from the base commit; the fingerprint must match the original.
        const validationPlan =
          o.validationFingerprint === null
            ? undefined
            : await this.prepareValidation({
                repository: o.repository,
                base: task.baseCommit ?? o.base,
                settings: {
                  ...settingsOf(o),
                  validation: {
                    run: true,
                    only: o.validationSelection?.only ?? null,
                    failFast: o.validationSelection?.failFast ?? null,
                  },
                },
                ...(hooks.approveValidation && { approveValidation: hooks.approveValidation }),
              });
        return resumeFeatureWorkflow(this.#developmentDeps(), {
          taskId: task.taskId,
          ...(validationPlan && { validationPlan }),
          ...this.#hooks(hooks),
        });
      }
    }
  }

  /** Stops a task wherever it runs; its workspace and state are kept. */
  async cancel(taskIdOrPrefix: string): Promise<CancelOutcome & { taskId: string }> {
    const task = await this.find(taskIdOrPrefix);
    const outcome = await this.deps.engine.requestCancel(task.runId, {
      onCheckpoint: async (state) => {
        const recorder = new FeatureTaskRecorder(this.deps.tasks, this.deps.archive, task.options);
        await recorder.restore(task.taskId);
        await recorder.checkpoint(state);
      },
    });
    return { ...outcome, taskId: task.taskId };
  }

  /** All recorded tasks, newest first. */
  async list(): Promise<TaskSummary[]> {
    const [records, runs] = await Promise.all([
      this.deps.tasks.list(),
      this.deps.engine.store.list(),
    ]);
    const runById = new Map(runs.map((r) => [r.runId, r]));
    const rows = await Promise.all(
      records.map(async ({ data: task }): Promise<TaskSummary> => {
        const run = runById.get(task.runId);
        const status = run?.status ?? task.status;
        const holder = isTerminal(status)
          ? undefined
          : await this.deps.engine.store.holder?.(task.runId);
        const live = holder !== undefined && holder.alive !== false;
        const activity: TaskSummary['activity'] = isTerminal(status)
          ? 'finished'
          : live
            ? 'running'
            : status === 'awaiting-approval'
              ? 'awaiting-approval'
              : 'interrupted';
        return {
          taskId: task.taskId,
          runId: task.runId,
          workflow: task.options.workflow,
          title: task.requirements.title ?? firstLine(task.requirements.text),
          status,
          activity,
          stage: isTerminal(status) ? null : (run?.resumePoint?.stepId ?? task.stage),
          branch: task.workspace?.branch ?? null,
          updatedAt: run?.updatedAt ?? task.updatedAt,
          ...(holder && { holder }),
        };
      }),
    );
    return rows.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  /** A task by exact id or unique prefix. */
  async find(taskIdOrPrefix: string): Promise<FeatureTaskState> {
    const exact = await this.deps.tasks.get(taskIdOrPrefix).catch(() => undefined);
    if (exact) return exact.data;
    const matches = (await this.deps.tasks.list()).filter((r) => r.id.startsWith(taskIdOrPrefix));
    if (matches.length === 1 && matches[0]) return matches[0].data;
    if (matches.length > 1) {
      throw new TaskError(
        'AMBIGUOUS_TASK',
        `"${taskIdOrPrefix}" matches ${String(matches.length)} tasks: ${matches.map((m) => m.id).join(', ')}`,
      );
    }
    throw new TaskError(
      'TASK_NOT_FOUND',
      `No task "${taskIdOrPrefix}". List tasks with: harness status`,
    );
  }

  /** Stored run state of a task (full detail: attempts, outputs). */
  async runState(taskIdOrPrefix: string): Promise<WorkflowRunState | undefined> {
    const task = await this.find(taskIdOrPrefix);
    return this.deps.engine.store.get(task.runId);
  }

  /** The changes on a task's branch against its base: summary and full diff. */
  async diff(
    taskIdOrPrefix: string,
  ): Promise<{ task: FeatureTaskState; changes: ChangeSet; diff: string }> {
    const task = await this.find(taskIdOrPrefix);
    const record = task.workspace ? await this.deps.workspaces.get(task.taskId) : undefined;
    if (!record) {
      throw new TaskError(
        'NOT_A_WORKSPACE_TASK',
        `Task "${task.taskId}" (${task.options.workflow}) has no worktree; only quick, fix and feature tasks change code`,
      );
    }
    if (record.status === 'removed') {
      throw new TaskError(
        'NOT_A_WORKSPACE_TASK',
        `The worktree of task "${task.taskId}" was removed`,
      );
    }
    const [changes, diff] = await Promise.all([
      this.deps.workspaces.changes(task.taskId),
      this.deps.workspaces.diff(task.taskId),
    ]);
    return { task, changes, diff };
  }

  #memory(): ProjectMemoryManager {
    if (!this.deps.memory) throw new HarnessError('CONFIGURATION_ERROR', 'No memory manager');
    return this.deps.memory;
  }

  async #checkReviewCheckout(directory: string, branch: string): Promise<void> {
    const info = await detectRepository(this.deps.git, directory);
    if (info.branch !== branch) {
      throw new TaskError(
        'NOT_A_WORKSPACE_TASK',
        `Switch ${directory} to ${branch} before reviewing this task.`,
      );
    }
  }

  async #runState(task: FeatureTaskState): Promise<WorkflowRunState> {
    const state = await this.deps.engine.store.get(task.runId);
    if (!state)
      throw new TaskError('TASK_NOT_FOUND', `The run of task "${task.taskId}" is missing`);
    return state;
  }

  #developmentDeps(): FeatureRunDependencies {
    return {
      engine: this.deps.engine,
      workspaces: this.deps.workspaces,
      validation: this.deps.validation,
      config: this.deps.config,
      git: this.deps.git,
      tasks: this.deps.tasks,
      archive: this.deps.archive,
      contextBuilder: this.deps.createContextBuilder(),
      ...(this.deps.knowledge && { knowledge: this.deps.knowledge }),
      ...(this.deps.memory && { memory: this.deps.memory }),
      ...(this.deps.router && { router: this.deps.router }),
    };
  }

  #activate(routing: StoredRouting | null): void {
    activateRouting(this.deps.router ? { router: this.deps.router } : {}, routing);
  }

  #baseOptions(
    workflow: WorkflowKind,
    repository: string,
    base: string,
    settings: ResolvedWorkflowSettings,
    routing: StoredRouting | undefined,
  ): FeatureTaskOptions {
    return {
      routing: routing ?? null,
      workflow,
      repository,
      base,
      agents: { ...settings.agents },
      models: { ...settings.models },
      efforts: { ...settings.efforts },
      maxCorrections: settings.maxCorrections,
      maxRevisions: settings.maxRevisions,
      timeouts: { ...settings.timeouts },
      cleanup: 'keep',
      continueImplementationSession: false,
      validationFingerprint: null,
      validationSelection: null,
      reviewTarget: null,
    };
  }

  #reviewWorkflow(o: FeatureTaskOptions, repositoryRoot: string, baseCommit: string) {
    return createReviewWorkflow({
      git: this.deps.git,
      ...(o.agents['reviewer'] !== undefined && { agent: o.agents['reviewer'] }),
      ...(o.models['reviewer'] !== undefined && { model: o.models['reviewer'] }),
      ...(o.efforts['reviewer'] !== undefined && { effort: o.efforts['reviewer'] }),
      ...(o.timeouts['reviewer'] !== undefined && { timeoutMs: o.timeouts['reviewer'] }),
      context: {
        builder: this.deps.createContextBuilder(),
        git: this.deps.git,
        ...(this.deps.knowledge && { knowledge: this.deps.knowledge }),
        ...(this.deps.memory && { memory: this.deps.memory }),
        maxTaskRecords: this.deps.config.memory.maxTaskRecordsInContext,
        memoryTarget: { repositoryRoot, baseCommit },
      },
    });
  }

  #architectWorkflow(o: FeatureTaskOptions) {
    const pickRoles = <V>(
      record: Record<string, V>,
    ): Partial<Record<'architect' | 'critic', V>> => {
      const result: Partial<Record<'architect' | 'critic', V>> = {};
      for (const role of ['architect', 'critic'] as const) {
        const value = record[role];
        if (value !== undefined) result[role] = value;
      }
      return result;
    };
    return createArchitectWorkflow({
      agents: pickRoles(o.agents),
      models: pickRoles(o.models),
      efforts: pickRoles(o.efforts),
      timeouts: pickRoles(o.timeouts),
      maxRevisions: o.maxRevisions,
      context: {
        builder: this.deps.createContextBuilder(),
        git: this.deps.git,
        ...(this.deps.knowledge && { knowledge: this.deps.knowledge }),
        ...(this.deps.memory && { memory: this.deps.memory }),
        maxTaskRecords: this.deps.config.memory.maxTaskRecordsInContext,
      },
    });
  }

  #hooks(hooks: TaskRunHooks) {
    const router = this.deps.router;
    const listener = hooks.onEvent;
    const onEvent: WorkflowEventListener | undefined = router
      ? (event) => {
          // Rate limits on providers used directly start a cooldown routing respects.
          if (
            event.type === 'agent-event' &&
            event.event.type === 'completed' &&
            event.event.response.status === 'failed' &&
            event.event.response.error.code === 'RATE_LIMITED'
          ) {
            void router.noteRateLimit(event.event.providerId, event.event.response.error.message);
          }
          listener?.(event);
        }
      : listener;
    return {
      ...(hooks.approve && { approve: hooks.approve, approvals: hooks.approve }),
      ...(hooks.signal && { signal: hooks.signal }),
      ...(onEvent && { onEvent }),
    };
  }

  async #resolve(directory: string, ref: string): Promise<string> {
    if (ref.startsWith('-')) throw new HarnessError('INVALID_BASE', `Invalid ref "${ref}"`);
    const result = await this.deps.git.run(
      ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`],
      {
        cwd: directory,
        allowFailure: true,
      },
    );
    if (result.exitCode !== 0) {
      throw new HarnessError('INVALID_BASE', `"${ref}" does not resolve to a commit`);
    }
    return result.stdout.trim();
  }
}

function settingsOf(o: FeatureTaskOptions): ResolvedWorkflowSettings {
  return {
    kind: o.workflow,
    agents: o.agents,
    models: o.models,
    efforts: o.efforts,
    timeouts: o.timeouts,
    maxCorrections: o.maxCorrections,
    maxRevisions: o.maxRevisions,
    validation: { run: o.validationFingerprint !== null, only: null, failFast: null },
    origins: {},
  };
}

function newTaskId(kind: string): string {
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  return `${kind}-${stamp}-${randomBytes(2).toString('hex')}`;
}

function firstLine(text: string): string {
  const line = text.split('\n', 1)[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 57)}…` : line;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function budgetOf(options: FeatureTaskOptions): { budget?: RunBudget } {
  return options.routing ? { budget: options.routing.budget } : {};
}
