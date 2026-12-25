import { ContextBuilder } from '../../context/builder.js';
import type { ReasoningEffort } from '../../core/agent/request.js';
import { CompactionConfigSchema } from '../../context/compaction.js';
import type { RecordStore } from '../../persistence/record-store.js';
import type { ProjectKnowledgeStore } from '../../context/knowledge.js';
import type { ProjectMemoryManager } from '../../memory/store.js';
import { HeuristicTokenCounter } from '../../context/tokens.js';
import type { TaskCategory } from '../../routing/categories.js';
import type { StoredRouting, TaskRouter } from '../../routing/router.js';
import type { HarnessConfig } from '../../config/config.js';
import { HarnessError } from '../../core/errors.js';
import type { ApprovalHandler } from '../../orchestration/approvals.js';
import type { WorkflowEventListener } from '../../orchestration/events.js';
import type { WorkflowEngine, WorkflowRunResult } from '../../orchestration/orchestrator.js';
import {
  authorizeValidation,
  type ValidationApprover,
  type ValidationPlan,
  type ValidationTrustStore,
} from '../../validation/authorization.js';
import { formatCommand } from '../../validation/commands.js';
import { detectProject } from '../../validation/detect.js';
import { loadProjectConfig } from '../../validation/project-config.js';
import type { ValidationRunner } from '../../validation/runner.js';
import type { GitClient } from '../../workspace/git.js';
import type { WorkspaceCleanupPolicy } from '../../workspace/lifecycle.js';
import { detectRepository } from '../../workspace/repository.js';
import type { FeatureResult } from './schemas.js';
import {
  FeatureTaskRecorder,
  type ArchivedOutput,
  type FeatureTaskOptions,
  type FeatureTaskState,
} from './task-state.js';
import { resolveWorkflowSettings } from '../../config/settings.js';
import {
  createFeatureWorkflow,
  createFixWorkflow,
  createQuickWorkflow,
  type DevelopmentResult,
  type FeatureRole,
  type FeatureWorkflowOptions,
  type FeatureWorkspacePort,
} from './workflow.js';

export class FeatureWorkflowError extends HarnessError {
  readonly details: Record<string, unknown>;
  constructor(
    code:
      | 'NO_VALIDATION_CONFIGURED'
      | 'VALIDATION_NOT_AUTHORIZED'
      | 'TASK_NOT_FOUND'
      | 'CONFIGURATION_ERROR',
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message);
    this.details = details;
  }
}

/**
 * Loads `.harness/config.json` from the BASE commit and authorizes its
 * commands (trust store or `approve`). Required validation is mandatory: with
 * no configured commands this throws, listing detected suggestions, and runs
 * nothing.
 */
export async function prepareFeatureValidation(options: {
  git: GitClient;
  repository: string;
  base: string;
  trustStore?: ValidationTrustStore;
  approve?: ValidationApprover;
}): Promise<ValidationPlan> {
  const { root } = await detectRepository(options.git, options.repository);
  const loaded = await loadProjectConfig({ directory: root, ref: options.base, git: options.git });
  if (!loaded || loaded.commands.length === 0) {
    const detection = await detectProject(root);
    const suggestions = detection.suggestions.map((c) => ({ id: c.id, kind: c.kind, run: c.run }));
    throw new FeatureWorkflowError(
      'NO_VALIDATION_CONFIGURED',
      `No validation commands in .harness/config.json at ${options.base}. Add them (and commit) first.` +
        (suggestions.length > 0
          ? ` Detected suggestions: ${detection.suggestions.map((c) => formatCommand(c)).join('; ')}`
          : ''),
      { suggestions },
    );
  }
  const auth = await authorizeValidation({
    repositoryRoot: root,
    commands: loaded.commands,
    source: 'project-config',
    origin: loaded.source,
    failFast: loaded.config.validation.failFast,
    ...(options.trustStore && { trustStore: options.trustStore }),
    ...(options.approve && { approve: options.approve }),
  });
  if (!auth.authorized) {
    throw new FeatureWorkflowError(
      'VALIDATION_NOT_AUTHORIZED',
      `The validation commands of ${root} were not approved: ${auth.request.commands.map((c) => c.display).join('; ')}`,
      { request: auth.request },
    );
  }
  return auth.plan;
}

export interface FeatureRunDependencies {
  readonly engine: WorkflowEngine;
  readonly workspaces: FeatureWorkspacePort;
  readonly validation: ValidationRunner;
  /** Defaults for agents, models, maxCorrections and context budgets. */
  readonly config?: HarnessConfig;
  /** Enables on-demand repository state in prompts (head, status, file list). */
  readonly git?: GitClient;
  /** Persistent project knowledge to offer agents. */
  readonly knowledge?: ProjectKnowledgeStore;
  /** Project memory (`.harness/` in the repository, read at the base commit). Needs `git`. */
  readonly memory?: ProjectMemoryManager;
  /** Overrides the builder made from `config.context` (one per run by default). */
  readonly contextBuilder?: ContextBuilder;
  /** Persistent task state; with `archive`, enables `resumeFeatureWorkflow`. */
  readonly tasks?: RecordStore<FeatureTaskState>;
  readonly archive?: RecordStore<ArchivedOutput>;
  /** Registers the fallback chains of routed tasks (start and resume). */
  readonly router?: Pick<TaskRouter, 'activate'>;
}

export type DevelopmentKind = 'feature' | 'fix' | 'quick';

export interface DevelopmentRunOptions {
  /** Default `feature`. */
  readonly kind?: DevelopmentKind;
  readonly repository: string;
  /** Explicit base commit-ish for the worktree (and for reading validation config). */
  readonly base: string;
  readonly requirements: string;
  readonly title?: string;
  /**
   * From `prepareFeatureValidation` (or `ValidationPlan.fromCode`). Required
   * for `feature` and `fix`; for `quick` it turns validation on.
   */
  readonly validationPlan?: ValidationPlan;
  /** Recorded so a resume narrows the re-prepared plan the same way. */
  readonly validationSelection?: { only: string[] | null; failFast: boolean | null };
  /** Decides the final human approval (feature). Without it the run ends rejected. */
  readonly approve?: ApprovalHandler;
  readonly agents?: Partial<Record<FeatureRole, string>>;
  readonly models?: Partial<Record<FeatureRole, string>>;
  readonly efforts?: Partial<Record<FeatureRole, ReasoningEffort>>;
  readonly maxCorrections?: number;
  readonly taskId?: string;
  readonly projectCheckout?: boolean;
  readonly currentBranch?: string;
  /** Warnings reported with the workspace (e.g. why the project checkout was not used). */
  readonly workspaceNotes?: readonly string[];
  /** Default `keep`: the branch is what you review and merge. */
  readonly cleanup?: WorkspaceCleanupPolicy;
  readonly signal?: AbortSignal;
  readonly onEvent?: WorkflowEventListener;
  /**
   * From `TaskRouter.route(...).stored`: stored with the task, its budget
   * applies to the run, and its fallback chains are registered (needs
   * `deps.router` when there are any).
   */
  readonly routing?: StoredRouting;
  readonly workflowOptions?: Pick<
    FeatureWorkflowOptions,
    'timeouts' | 'maxDiffChars' | 'commitAuthor' | 'continueImplementationSession'
  >;
}

export type FeatureRunOptions = Omit<DevelopmentRunOptions, 'kind' | 'validationPlan'> & {
  readonly validationPlan: ValidationPlan;
};

/** A ContextBuilder with the configured budgets (defaults without config). */
export function contextBuilderFromConfig(config?: HarnessConfig): ContextBuilder {
  if (!config) return new ContextBuilder();
  return new ContextBuilder({
    counter: new HeuristicTokenCounter(config.context.charsPerToken),
    budget: { maxTokens: config.context.maxTokens, categories: config.context.categories },
    roleBudgets: config.context.roles,
  });
}

/** Runs the feature-development workflow in a new isolated workspace. */
export async function runFeatureWorkflow(
  deps: FeatureRunDependencies,
  options: FeatureRunOptions,
): Promise<WorkflowRunResult<FeatureResult>> {
  return (await runDevelopmentWorkflow(deps, {
    ...options,
    kind: 'feature',
  })) as WorkflowRunResult<FeatureResult>;
}

/**
 * Runs `feature`, `fix` or `quick` in a new isolated workspace. Settings not
 * given fall back to `config.workflows` (then built-in defaults). With
 * `deps.tasks` and `deps.archive`, the task's state is kept at every
 * checkpoint and the task can be resumed.
 */
export async function runDevelopmentWorkflow(
  deps: FeatureRunDependencies,
  options: DevelopmentRunOptions,
): Promise<WorkflowRunResult<FeatureResult | DevelopmentResult>> {
  const kind = options.kind ?? 'feature';
  if (kind !== 'quick' && !options.validationPlan) {
    throw new FeatureWorkflowError('NO_VALIDATION_CONFIGURED', `"${kind}" needs a validation plan`);
  }
  const defaults = resolveWorkflowSettings(kind, [
    { name: 'config', settings: deps.config?.workflows },
  ]);
  const timeouts = { ...pick(defaults.timeouts), ...options.workflowOptions?.timeouts };
  const taskOptions: FeatureTaskOptions = {
    workflow: kind,
    repository: options.repository,
    base: options.base,
    agents: { ...pick(defaults.agents), ...definedOnly(options.agents ?? {}) },
    models: { ...pick(defaults.models), ...definedOnly(options.models ?? {}) },
    efforts: { ...pick(defaults.efforts), ...definedOnly(options.efforts ?? {}) },
    maxCorrections: options.maxCorrections ?? defaults.maxCorrections,
    maxRevisions: 0,
    timeouts,
    cleanup: options.cleanup ?? 'keep',
    continueImplementationSession: options.workflowOptions?.continueImplementationSession ?? true,
    validationFingerprint: options.validationPlan?.fingerprint ?? null,
    validationSelection: options.validationSelection ?? null,
    reviewTarget: null,
    routing: options.routing ?? null,
  };
  activateRouting(deps, taskOptions.routing);
  const workflow = buildWorkflow(deps, taskOptions, options);
  const recorder =
    deps.tasks && deps.archive && new FeatureTaskRecorder(deps.tasks, deps.archive, taskOptions);
  return deps.engine.run(
    workflow,
    {
      requirements: options.requirements,
      ...(options.title !== undefined && { title: options.title }),
    },
    {
      allowWrite: true,
      ...(options.routing && { budget: options.routing.budget }),
      workspace: {
        repository: options.repository,
        base: options.base,
        description: options.title ?? options.requirements.slice(0, 80),
        branchType: branchTypeFor(kind, options.routing?.category),
        cleanup: taskOptions.cleanup,
        ...(options.projectCheckout && { projectCheckout: true }),
        ...(options.currentBranch !== undefined && { currentBranch: options.currentBranch }),
        ...(options.workspaceNotes && { notes: options.workspaceNotes }),
        ...(options.taskId !== undefined && { taskId: options.taskId }),
      },
      ...(options.approve && { approvals: options.approve }),
      ...(options.signal && { signal: options.signal }),
      ...(options.onEvent && { onEvent: options.onEvent }),
      ...(recorder && { onCheckpoint: recorder.checkpoint }),
    },
  );
}

export interface FeatureResumeOptions {
  /** The task to continue (its state names the run). */
  readonly taskId: string;
  /**
   * Must authorize the same commands as the original run (same fingerprint):
   * re-prepare it with `prepareFeatureValidation` (and the stored
   * `validationSelection`). Authorization is never read back from stored
   * state. Not needed for a task that ran without validation.
   */
  readonly validationPlan?: ValidationPlan;
  readonly approve?: ApprovalHandler;
  readonly signal?: AbortSignal;
  readonly onEvent?: WorkflowEventListener;
  readonly workflowOptions?: Omit<
    NonNullable<DevelopmentRunOptions['workflowOptions']>,
    'timeouts'
  >;
}

/**
 * Continues an interrupted feature, fix or quick task from its last
 * checkpoint: the same worktree, settings, step outputs and sessions;
 * completed stages are not repeated. Needs the task store (`deps.tasks`).
 */
export async function resumeFeatureWorkflow(
  deps: FeatureRunDependencies,
  options: FeatureResumeOptions,
): Promise<WorkflowRunResult<FeatureResult | DevelopmentResult>> {
  if (!deps.tasks || !deps.archive) {
    throw new FeatureWorkflowError('TASK_NOT_FOUND', 'No task store is configured');
  }
  const record = await deps.tasks.get(options.taskId);
  if (!record) {
    throw new FeatureWorkflowError('TASK_NOT_FOUND', `No stored task "${options.taskId}"`);
  }
  const task = record.data;
  if (task.options.workflow === 'review' || task.options.workflow === 'architect') {
    throw new FeatureWorkflowError(
      'TASK_NOT_FOUND',
      `Task "${options.taskId}" is a ${task.options.workflow} task, not a development task`,
    );
  }
  const expected = task.options.validationFingerprint;
  const actual = options.validationPlan?.fingerprint ?? null;
  if (expected !== actual) {
    throw new FeatureWorkflowError(
      'VALIDATION_NOT_AUTHORIZED',
      expected === null
        ? 'The task ran without validation; resume it without a validation plan'
        : 'The validation plan differs from the one the task started with; resuming would change what validates it',
      { expected, actual },
    );
  }
  activateRouting(deps, task.options.routing);
  const workflow = buildWorkflow(deps, task.options, {
    ...(options.validationPlan && { validationPlan: options.validationPlan }),
    ...(options.workflowOptions && { workflowOptions: options.workflowOptions }),
  });
  const recorder = new FeatureTaskRecorder(deps.tasks, deps.archive, task.options);
  await recorder.restore(task.taskId);
  return deps.engine.resume(workflow, task.runId, {
    allowWrite: true,
    ...(task.options.routing && { budget: task.options.routing.budget }),
    onCheckpoint: recorder.checkpoint,
    ...(options.approve && { approvals: options.approve }),
    ...(options.signal && { signal: options.signal }),
    ...(options.onEvent && { onEvent: options.onEvent }),
  });
}

function buildWorkflow(
  deps: FeatureRunDependencies,
  task: FeatureTaskOptions,
  options: {
    readonly validationPlan?: ValidationPlan;
    readonly workflowOptions?: DevelopmentRunOptions['workflowOptions'];
  },
) {
  const registry = deps.engine.agents;
  const common = {
    workspaces: deps.workspaces,
    agents: task.agents as Partial<Record<FeatureRole, string>>,
    models: task.models as Partial<Record<FeatureRole, string>>,
    efforts: task.efforts as Partial<Record<FeatureRole, ReasoningEffort>>,
    maxCorrections: task.maxCorrections,
    ...options.workflowOptions,
    // Stored timeouts: a resumed run keeps the limits it started with.
    timeouts: task.timeouts as Partial<Record<FeatureRole | 'validation', number>>,
    continueImplementationSession: task.continueImplementationSession,
    context: {
      builder: deps.contextBuilder ?? contextBuilderFromConfig(deps.config),
      ...(deps.git && { git: deps.git }),
      ...(deps.knowledge && { knowledge: deps.knowledge }),
      ...(deps.memory && { memory: deps.memory }),
      ...(deps.config && { maxTaskRecords: deps.config.memory.maxTaskRecordsInContext }),
      compaction: deps.config?.context.compaction ?? CompactionConfigSchema.parse({}),
      capabilities: (id: string) => registry.find(id)?.capabilities,
    },
  };
  const validation = options.validationPlan && {
    runner: deps.validation,
    plan: options.validationPlan,
  };
  switch (task.workflow) {
    case 'quick':
      return createQuickWorkflow({ ...common, ...(validation && { validation }) });
    case 'fix':
    case 'feature': {
      if (!validation) {
        throw new FeatureWorkflowError(
          'NO_VALIDATION_CONFIGURED',
          `"${task.workflow}" needs a validation plan`,
        );
      }
      return task.workflow === 'fix'
        ? createFixWorkflow({ ...common, validation })
        : createFeatureWorkflow({ ...common, validation });
    }
    case 'review':
    case 'architect':
      throw new FeatureWorkflowError(
        'TASK_NOT_FOUND',
        `Not a development workflow: ${task.workflow}`,
      );
  }
}

/** Drops undefined values (exactOptionalPropertyTypes-friendly copies). */
function pick<K extends string, V>(record: Partial<Record<K, V>>): Partial<Record<K, V>> {
  const result: Partial<Record<K, V>> = {};
  for (const [key, value] of Object.entries(record) as [K, V | undefined][]) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

function definedOnly<V extends string>(
  value: Partial<Record<FeatureRole, V | undefined>>,
): Partial<Record<FeatureRole, V>> {
  const result: Partial<Record<FeatureRole, V>> = {};
  for (const [role, id] of Object.entries(value) as [FeatureRole, V | undefined][]) {
    if (id !== undefined) result[role] = id;
  }
  return result;
}

/** Registers a routed task's fallback chains before its workflow is built. */
export function activateRouting(
  deps: Pick<FeatureRunDependencies, 'router'>,
  routing: StoredRouting | null,
): void {
  if (!routing) return;
  const needsChains = Object.values(routing.chains).some((chain) => chain.length > 1);
  if (!needsChains) return;
  if (!deps.router) {
    throw new FeatureWorkflowError(
      'CONFIGURATION_ERROR',
      'This task uses provider fallback chains; pass a router in the run dependencies',
    );
  }
  deps.router.activate(routing);
}

/** The branch type of a task: from its routed category, else from its workflow. */
export function branchTypeFor(kind: DevelopmentKind, category?: TaskCategory): string {
  switch (category) {
    case 'complex-feature':
    case 'ui':
      return 'feature';
    case 'bug-fix':
      return 'bugfix';
    case 'test-generation':
      return 'test';
    case 'simple-change':
      return 'chore';
    case 'architecture':
    case 'code-review':
    case undefined:
      return { feature: 'feature', fix: 'bugfix', quick: 'chore' }[kind];
  }
}
