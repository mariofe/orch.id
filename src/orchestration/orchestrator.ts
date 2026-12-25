import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';

import { linkAbort, runAbortable, sleep } from '../core/agent/abort.js';
import { AgentExecutionError } from '../core/agent/errors.js';
import { executeAgent } from '../core/agent/execute.js';
import type { AgentProvider } from '../core/agent/provider.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import type { AgentResponse } from '../core/agent/response.js';
import { attributeSessionUsage, type SessionUsageTotals } from '../core/agent/usage.js';
import type { Logger } from '../core/logger.js';
import {
  budgetUsage,
  exceededBudget,
  RunBudgetSchema,
  type BudgetUsage,
  type RunBudget,
} from './budget.js';
import type { CancellationRequests } from '../persistence/cancellation.js';
import type { Lease, LeaseHolder } from '../persistence/record-store.js';
import {
  InMemoryWorkflowRunStore,
  type ResumePoint,
  type StepAttemptRecord,
  type TransitionRecord,
  type WorkflowRunFailure,
  type WorkflowRunState,
  type WorkflowRunStore,
} from '../persistence/run-store.js';
import {
  ApprovalDecisionSchema,
  END,
  StepError,
  ValidationResultSchema,
  WorkflowError,
  type AgentStep,
  type ApprovalStep,
  type StepContext,
  type StepFailure,
  type StepRef,
  type ToolStep,
  type ValidationStep,
  type WorkflowContext,
  type WorkflowDefinition,
  type WorkflowStep,
} from '../workflows/workflow.js';
import type {
  RunWorkspace,
  WorkspaceCleanupPolicy,
  WorkspaceLifecycle,
} from '../workspace/lifecycle.js';
import { denyAllApprovals, type ApprovalHandler } from './approvals.js';
import type { WorkflowEventListener, WorkflowEventPayload } from './events.js';
import { runTaskGraph, type GraphRunDependencies } from './graph-run.js';
import {
  type GraphTask,
  type TaskGraphOptions,
  type TaskGraphResult,
  TaskGraphError,
  prepareTaskGraph,
} from './task-graph.js';
import { assertRunTransition, isTerminal, type WorkflowRunStatus } from './state-machine.js';

export interface WorkflowEngineOptions {
  readonly agents: AgentRegistry;
  /** Default: a new `InMemoryWorkflowRunStore`. */
  readonly store?: WorkflowRunStore;
  /** Default: `denyAllApprovals` (fail closed). */
  readonly approvals?: ApprovalHandler;
  /** Provider id for agent steps when neither step, override nor workflow names one. */
  readonly defaultAgent?: string;
  readonly now?: () => Date;
  readonly generateRunId?: () => string;
  readonly logger?: Logger;
  /** Needed for runs with the `workspace` option. */
  readonly workspaces?: WorkspaceLifecycle;
  /** Git workspaces and command validation for opt-in task graph runs. */
  readonly taskGraph?: Pick<GraphRunDependencies, 'workspaces' | 'git' | 'validation'>;
  /** Lets other processes cancel runs this engine executes (`requestCancel`). */
  readonly cancellations?: CancellationRequests;
  /** How often active runs check for cancellation requests. Default 1000 ms. */
  readonly cancelPollMs?: number;
}

/** What `requestCancel` did. */
export type CancelOutcome =
  /** The run was executing in this process and was told to stop. */
  | { readonly outcome: 'signaled' }
  /** Another live process runs it; it was asked to stop and will within a poll interval. */
  | { readonly outcome: 'requested'; readonly holder?: LeaseHolder }
  /** No process was running it (interrupted or paused): it is now canceled. */
  | { readonly outcome: 'canceled'; readonly state: WorkflowRunState }
  | { readonly outcome: 'already-finished'; readonly status: WorkflowRunStatus };

/**
 * Runs the workflow in a fresh Git worktree on its own branch, created from
 * `base`. Uncommitted changes in `repository` are not included (a warning is
 * recorded) and are never touched. The worktree isolates changes; it is not
 * a security sandbox.
 */
export interface WorkflowWorkspaceOptions {
  /** Any path inside the target repository. */
  readonly repository: string;
  /** Explicit base commit-ish (SHA, branch, tag, `HEAD`); resolved once. */
  readonly base: string;
  readonly taskId?: string;
  /** Used for the generated task id and the branch name. Default: the workflow id. */
  readonly description?: string;
  /** Branch type, e.g. `feature` or `bugfix`. */
  readonly branchType?: string;
  /** Default `remove-if-unchanged`. Failed and canceled runs always keep theirs. */
  readonly cleanup?: WorkspaceCleanupPolicy;
  /** Opt in to a new task branch checked out in the project directory. */
  readonly projectCheckout?: boolean;
  readonly currentBranch?: string;
  /** Extra warnings to report with the workspace (e.g. why a mode was not used). */
  readonly notes?: readonly string[];
}

export interface WorkflowRunOptions {
  /**
   * Absolute directory agent steps work in. Required if the workflow has agent
   * steps, unless `workspace` is given (then the worktree is used).
   */
  readonly workingDirectory?: string;
  /** Run in a new isolated Git worktree. Mutually exclusive with `workingDirectory`. */
  readonly workspace?: WorkflowWorkspaceOptions;
  readonly signal?: AbortSignal;
  readonly onEvent?: WorkflowEventListener;
  /** Provider id per agent step id, overriding the definition. Never changes `mode`. */
  readonly agentOverrides?: Readonly<Record<string, string>>;
  /** Must be true to run workflows containing `write` agent steps. Default false. */
  readonly allowWrite?: boolean;
  /**
   * Run-level limits (agent attempts, active time, tokens, cost). Exceeding one
   * fails the run with `BUDGET_EXCEEDED`; recovery steps are not entered.
   * Pass it again on `resume`: usage so far counts against it.
   */
  readonly budget?: RunBudget;
  /** Approval handler for this run, instead of the engine's. */
  readonly approvals?: ApprovalHandler;
  readonly runId?: string;
  /**
   * Called after every checkpoint (each saved state), in order. For derived
   * records such as task state. Errors are logged and never fail the run.
   */
  readonly onCheckpoint?: (state: WorkflowRunState) => void | Promise<void>;
}

/** Options for `resume`. Workspace and working directory come from the stored run. */
export type WorkflowResumeOptions = Pick<
  WorkflowRunOptions,
  'signal' | 'onEvent' | 'agentOverrides' | 'allowWrite' | 'approvals' | 'onCheckpoint' | 'budget'
>;

interface RunResultBase {
  readonly runId: string;
  readonly state: WorkflowRunState;
}

export type WorkflowRunResult<TOutput> =
  | (RunResultBase & { readonly status: 'succeeded'; readonly output: TOutput })
  | (RunResultBase & { readonly status: 'failed'; readonly error: WorkflowRunFailure })
  | (RunResultBase & { readonly status: 'canceled' })
  /** The approval handler deferred its decision; `resume` continues at that gate. */
  | (RunResultBase & { readonly status: 'awaiting-approval'; readonly stepId: string });

/**
 * Executes workflow definitions deterministically.
 *
 * Guarantees:
 * - the run follows the `state-machine.ts` lifecycle and ends in exactly one of
 *   `succeeded`, `failed`, `canceled`;
 * - every next step is chosen by code from the definition (fixed targets,
 *   boolean rules over validated outputs). Nothing an agent returns can name
 *   a step, change permissions or approve a gate;
 * - termination: retries are bounded per step, visits per step can be bounded,
 *   and the total number of step executions is always bounded;
 * - problems with the definition or run options are rejected before the run
 *   starts (`WorkflowError`); everything after that is reported in the result.
 */
export class WorkflowEngine {
  readonly #active = new Map<string, AbortController>();

  constructor(private readonly options: WorkflowEngineOptions) {}

  async run<TInput, TOutput>(
    workflow: WorkflowDefinition<TInput, TOutput>,
    input: unknown,
    options: WorkflowRunOptions = {},
  ): Promise<WorkflowRunResult<TOutput>> {
    const parsed = workflow.inputSchema.safeParse(input);
    if (!parsed.success) {
      throw new WorkflowError('INVALID_INPUT', `Invalid input for workflow "${workflow.id}"`, {
        details: { issues: parsed.error.issues },
      });
    }
    const providers = this.#preflight(workflow, options);
    const fingerprint = workflowFingerprint(workflow, providers);

    const runId = options.runId ?? (this.options.generateRunId ?? randomUUID)();
    // #activate registers the run synchronously, so it can be canceled at once.
    return this.#activate(runId, options, async (signal) => {
      if (this.options.store && (await this.options.store.get(runId))) {
        throw new WorkflowError(
          'CONFIGURATION_ERROR',
          `Run "${runId}" already exists; use resume()`,
        );
      }
      const execute = async (create?: WorkspaceLifecycle['create']) => {
        if (create) signal.throwIfAborted();
        const workspace = await this.#createWorkspace(workflow, options, create);
        const workingDirectory = workspace?.workspace.path ?? options.workingDirectory;
        const run = new WorkflowRun(workflow, parsed.data, runId, providers, signal, {
          ...this.#runDependencies(options, fingerprint),
          ...(workingDirectory !== undefined && { workingDirectory }),
          ...(workspace && {
            workspace: {
              ...workspace,
              cleanup: options.workspace?.cleanup ?? 'remove-if-unchanged',
            },
          }),
        });
        return run.execute();
      };
      return options.workspace?.projectCheckout
        ? this.#withProjectCheckout(options.workspace.repository, execute)
        : execute();
    });
  }

  /** Executes a DAG of independent agent tasks. The default concurrency is one. */
  async runGraph(tasks: readonly GraphTask[], options: TaskGraphOptions): Promise<TaskGraphResult> {
    const dependencies = this.options.taskGraph;
    if (!dependencies) {
      throw new TaskGraphError(
        'CONFIGURATION_ERROR',
        'The engine has no task graph workspace services',
      );
    }
    const graph = prepareTaskGraph(tasks, options.concurrency ?? 1);
    const runId = options.runId ?? (this.options.generateRunId ?? randomUUID)();
    return this.#activate(runId, options, async (signal) => {
      if (await this.store.get(runId)) {
        throw new TaskGraphError('CONFIGURATION_ERROR', `Workflow run "${runId}" already exists`);
      }
      return runTaskGraph(
        graph,
        { ...options, runId, signal },
        {
          ...dependencies,
          agents: this.agents,
          defaultAgent: this.options.defaultAgent,
          approvals: options.approvals ?? this.options.approvals ?? denyAllApprovals,
        },
      );
    });
  }

  /**
   * Continues an interrupted run (crash, killed process, lost approval
   * handler) from its last checkpoint. Completed steps are not repeated:
   * their outputs, visits, sessions and attempts come from the stored state.
   * A step that had started but not finished runs again in the same visit.
   *
   * Refuses (`NOT_RESUMABLE`) a finished run, one without a checkpoint, or
   * one whose workflow definition (or agent assignment) changed, since the
   * stored step outputs would no longer mean the same thing.
   */
  async resume<TInput, TOutput>(
    workflow: WorkflowDefinition<TInput, TOutput>,
    runId: string,
    options: WorkflowResumeOptions = {},
  ): Promise<WorkflowRunResult<TOutput>> {
    const state = await this.store.get(runId);
    if (!state) throw new WorkflowError('RUN_NOT_FOUND', `No stored run "${runId}"`);
    const refuse = (why: string) =>
      new WorkflowError('NOT_RESUMABLE', `Run "${runId}" cannot be resumed: ${why}`);
    if (isTerminal(state.status))
      throw refuse(`it already ${state.status === 'canceled' ? 'was canceled' : state.status}`);
    if (state.workflowId !== workflow.id)
      throw refuse(`it belongs to workflow "${state.workflowId}"`);
    if (!state.resumePoint || !state.definition) throw refuse('it has no checkpoint');
    if (!workflow.steps.some((s) => s.id === state.resumePoint?.stepId)) {
      throw refuse(`unknown step "${state.resumePoint.stepId}"`);
    }
    const input = workflow.inputSchema.safeParse(state.input);
    if (!input.success) throw refuse('its stored input no longer matches the workflow input');
    const workingDirectory = state.workspace?.path ?? state.workingDirectory;
    const providers = this.#preflight(workflow, {
      ...options,
      ...(workingDirectory !== undefined && { workingDirectory }),
    });
    const fingerprint = workflowFingerprint(workflow, providers);
    if (fingerprint !== state.definition.fingerprint) {
      throw refuse('the workflow definition or agent assignment changed since it started');
    }
    let workspace: RunDependencies['workspace'];
    if (state.workspace) {
      if ('finalization' in state.workspace || !existsSync(state.workspace.path)) {
        throw refuse(`its workspace ${state.workspace.path} is gone`);
      }
      const lifecycle = this.options.workspaces;
      if (!lifecycle)
        throw new WorkflowError('CONFIGURATION_ERROR', 'The engine has no workspace manager');
      const {
        taskId,
        branch,
        path: dir,
        repositoryRoot,
        baseCommit,
        projectCheckout,
      } = state.workspace;
      workspace = {
        workspace: {
          taskId,
          branch,
          path: dir,
          repositoryRoot,
          baseCommit,
          ...(projectCheckout && { projectCheckout }),
        },
        warnings: state.workspace.warnings,
        lifecycle,
        cleanup: state.workspace.cleanup ?? 'remove-if-unchanged',
      };
    }
    return this.#activate(runId, options, (signal) => {
      const execute = () => {
        const run = new WorkflowRun(workflow, input.data, runId, providers, signal, {
          ...this.#runDependencies(options, fingerprint),
          ...(workingDirectory !== undefined && { workingDirectory }),
          ...(workspace && { workspace }),
          restore: state,
        });
        return run.execute();
      };
      const checkout = workspace?.workspace;
      return checkout?.projectCheckout
        ? this.#withProjectCheckout(checkout.repositoryRoot, execute, checkout.branch)
        : execute();
    });
  }

  #runDependencies(
    options: Pick<WorkflowRunOptions, 'approvals' | 'onEvent' | 'onCheckpoint' | 'budget'>,
    fingerprint: string,
  ): RunDependencies {
    return {
      ...(options.budget && { budget: RunBudgetSchema.parse(options.budget) }),
      store: this.store,
      approvals: options.approvals ?? this.options.approvals ?? denyAllApprovals,
      now: this.options.now ?? (() => new Date()),
      fingerprint,
      ...(this.options.logger && { logger: this.options.logger }),
      ...(options.onEvent && { onEvent: options.onEvent }),
      ...(options.onCheckpoint && { onCheckpoint: options.onCheckpoint }),
    };
  }

  /**
   * Registers the run (so it can be canceled from the start) and holds the
   * store's lease for it while it executes, so no other process runs it.
   */
  async #activate<T>(
    runId: string,
    options: Pick<WorkflowRunOptions, 'signal'>,
    work: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    if (this.#active.has(runId)) {
      throw new WorkflowError('RUN_LOCKED', `Run "${runId}" is already active`);
    }
    const controller = new AbortController();
    const onAbort = () => {
      controller.abort(options.signal?.reason);
    };
    if (options.signal?.aborted) onAbort();
    else options.signal?.addEventListener('abort', onAbort, { once: true });
    this.#active.set(runId, controller);
    let lease: Lease | undefined;
    let poll: ReturnType<typeof setInterval> | undefined;
    const requests = this.options.cancellations;
    try {
      try {
        lease = await this.store.acquire?.(runId);
      } catch (error) {
        throw new WorkflowError(
          'RUN_LOCKED',
          `Run "${runId}" is locked: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      if (requests) {
        poll = setInterval(() => {
          void requests.isRequested(runId).then(
            (requested) => {
              if (requested) controller.abort(new Error('Canceled by request'));
            },
            () => undefined,
          );
        }, this.options.cancelPollMs ?? 1000);
        poll.unref();
      }
      return await work(controller.signal);
    } finally {
      if (poll) clearInterval(poll);
      await requests?.clear(runId).catch(() => undefined);
      options.signal?.removeEventListener('abort', onAbort);
      this.#active.delete(runId);
      await lease?.release().catch((error: unknown) => {
        this.options.logger?.warn('Releasing the run lease failed', {
          runId,
          error: String(error),
        });
      });
    }
  }

  /**
   * Cancels a run wherever it is. In this process: aborts it. In another live
   * process: leaves a cancellation request it picks up (needs
   * `cancellations`). Interrupted or paused (no live holder): marks the
   * stored run canceled and preserves its workspace. Agents and commands are
   * stopped through their abort signals; nothing is deleted or reverted.
   */
  async requestCancel(
    runId: string,
    options: { onCheckpoint?: (state: WorkflowRunState) => void | Promise<void> } = {},
  ): Promise<CancelOutcome> {
    if (this.cancel(runId, new Error('Canceled by request'))) return { outcome: 'signaled' };
    const state = await this.store.get(runId);
    if (!state) throw new WorkflowError('RUN_NOT_FOUND', `No stored run "${runId}"`);
    if (isTerminal(state.status)) return { outcome: 'already-finished', status: state.status };
    let lease: Lease | undefined;
    try {
      lease = await this.store.acquire?.(runId);
    } catch {
      if (!this.options.cancellations) {
        throw new WorkflowError(
          'RUN_LOCKED',
          `Run "${runId}" is executing in another process, and this engine cannot signal it`,
        );
      }
      await this.options.cancellations.request(runId);
      const holder = await this.store.holder?.(runId);
      return { outcome: 'requested', ...(holder && { holder }) };
    }
    try {
      const current = (await this.store.get(runId)) ?? state;
      if (isTerminal(current.status)) {
        return { outcome: 'already-finished', status: current.status };
      }
      assertRunTransition(current.status, 'canceled');
      const at = (this.options.now ?? (() => new Date()))().toISOString();
      let workspace = current.workspace;
      if (workspace && !('finalization' in workspace) && this.options.workspaces) {
        try {
          const finalization = await this.options.workspaces.finalize(
            workspace.taskId,
            'canceled',
            {
              cleanup: workspace.cleanup ?? 'remove-if-unchanged',
            },
          );
          workspace = { ...workspace, finalization };
        } catch (error) {
          workspace = { ...workspace, finalizeError: String(error) };
        }
      }
      const { resumePoint: _point, ...rest } = current;
      const canceled: WorkflowRunState = {
        ...rest,
        status: 'canceled',
        ...(workspace && { workspace }),
        updatedAt: at,
        finishedAt: at,
      };
      await this.store.save(canceled);
      await options.onCheckpoint?.(canceled);
      return { outcome: 'canceled', state: canceled };
    } finally {
      await lease?.release().catch(() => undefined);
    }
  }

  /** Cancels an active run. Returns false if no such run is active. */
  cancel(runId: string, reason?: unknown): boolean {
    const controller = this.#active.get(runId);
    if (!controller) return false;
    controller.abort(reason);
    return true;
  }

  /** Ids of runs currently executing. */
  activeRuns(): readonly string[] {
    return [...this.#active.keys()];
  }

  /** The registry agent steps run on (e.g. to look up provider capabilities). */
  get agents(): AgentRegistry {
    return this.options.agents;
  }

  get store(): WorkflowRunStore {
    return this.options.store ?? (this.#defaultStore ??= new InMemoryWorkflowRunStore());
  }

  #defaultStore: WorkflowRunStore | undefined;

  #withProjectCheckout<T>(
    repository: string,
    work: (create: WorkspaceLifecycle['create']) => Promise<T>,
    expectedBranch?: string,
  ): Promise<T> {
    const lifecycle = this.options.workspaces;
    if (!lifecycle?.withProjectCheckout) {
      throw new WorkflowError(
        'CONFIGURATION_ERROR',
        'The workspace manager does not support project checkouts',
      );
    }
    return lifecycle.withProjectCheckout(repository, work, expectedBranch);
  }

  async #createWorkspace(
    workflow: WorkflowDefinition<unknown, unknown>,
    options: WorkflowRunOptions,
    create?: WorkspaceLifecycle['create'],
  ): Promise<
    | { workspace: RunWorkspace; warnings: readonly string[]; lifecycle: WorkspaceLifecycle }
    | undefined
  > {
    if (!options.workspace) return undefined;
    const lifecycle = this.options.workspaces;
    if (!lifecycle) {
      throw new WorkflowError('CONFIGURATION_ERROR', 'The engine has no workspace manager');
    }
    const { repository, base, taskId, description, branchType, currentBranch } = options.workspace;
    const request = {
      repository,
      base,
      description: description ?? workflow.id,
      ...(branchType !== undefined && { branchType }),
      ...(currentBranch !== undefined && { currentBranch }),
      ...(taskId !== undefined && { taskId }),
    };
    const created = await (create ? create(request) : lifecycle.create(request));
    const {
      taskId: id,
      branch,
      path: dir,
      repositoryRoot,
      baseCommit,
      projectCheckout,
    } = created.workspace;
    const warnings = [...(options.workspace.notes ?? []), ...created.warnings];
    for (const warning of warnings) {
      this.options.logger?.warn(warning, { taskId: id });
    }
    return {
      workspace: {
        taskId: id,
        branch,
        path: dir,
        repositoryRoot,
        baseCommit,
        ...(projectCheckout && { projectCheckout }),
      },
      warnings,
      lifecycle,
    };
  }

  /** Resolves and checks every agent step's provider before anything runs. */
  #preflight(
    workflow: WorkflowDefinition<unknown, unknown>,
    options: WorkflowRunOptions,
  ): ReadonlyMap<string, AgentProvider> {
    const agentSteps = workflow.steps.filter(
      (s): s is AgentStep<unknown, unknown> => s.kind === 'agent',
    );
    const overrides = options.agentOverrides ?? {};
    for (const stepId of Object.keys(overrides)) {
      if (!agentSteps.some((s) => s.id === stepId)) {
        throw new WorkflowError(
          'CONFIGURATION_ERROR',
          `agentOverrides names "${stepId}", which is not an agent step`,
        );
      }
    }
    if (options.workspace) {
      if (options.workingDirectory !== undefined) {
        throw new WorkflowError(
          'CONFIGURATION_ERROR',
          'Pass either workingDirectory or workspace, not both',
        );
      }
      if (!this.options.workspaces) {
        throw new WorkflowError('CONFIGURATION_ERROR', 'The engine has no workspace manager');
      }
    } else if (agentSteps.length > 0) {
      const dir = options.workingDirectory;
      if (dir === undefined || !path.isAbsolute(dir)) {
        throw new WorkflowError(
          'CONFIGURATION_ERROR',
          'workingDirectory (absolute path) is required for workflows with agent steps',
        );
      }
    }

    const providers = new Map<string, AgentProvider>();
    for (const step of agentSteps) {
      const id =
        overrides[step.id] ?? step.agent ?? workflow.defaultAgent ?? this.options.defaultAgent;
      if (id === undefined) {
        throw new WorkflowError('CONFIGURATION_ERROR', `No agent configured for step "${step.id}"`);
      }
      const provider = this.options.agents.find(id);
      if (!provider) {
        throw new WorkflowError(
          'CONFIGURATION_ERROR',
          `Step "${step.id}" uses unknown agent "${id}" (registered: ${this.options.agents.ids().join(', ') || 'none'})`,
        );
      }
      const caps = provider.capabilities;
      const missing = (what: string) =>
        new WorkflowError(
          'CONFIGURATION_ERROR',
          `Step "${step.id}": agent "${id}" does not support ${what}`,
        );
      if (step.mode === 'write') {
        if (options.allowWrite !== true) {
          throw new WorkflowError(
            'PERMISSION_DENIED',
            `Step "${step.id}" needs write access; pass allowWrite: true to permit it`,
          );
        }
        if (!caps.writeMode) throw missing('write mode');
      }
      if (step.structured && !caps.structuredOutput) throw missing('structured output');
      if (step.model !== undefined && !caps.modelSelection) throw missing('model selection');
      if (step.effort !== undefined && !caps.reasoningEfforts?.includes(step.effort)) {
        throw missing(`reasoning effort "${step.effort}"`);
      }
      if (step.sessionFrom !== undefined) {
        if (!caps.sessionResume) throw missing('session resume');
        const source = providers.get(step.sessionFrom);
        if (source && source.id !== provider.id) {
          throw new WorkflowError(
            'CONFIGURATION_ERROR',
            `Step "${step.id}" continues the session of "${step.sessionFrom}", which uses a different agent`,
          );
        }
      }
      providers.set(step.id, provider);
    }
    return providers;
  }
}

interface RunDependencies {
  readonly store: WorkflowRunStore;
  readonly fingerprint: string;
  readonly onCheckpoint?: (state: WorkflowRunState) => void | Promise<void>;
  /** Stored state to continue from (`resume`). */
  readonly restore?: WorkflowRunState;
  readonly approvals: ApprovalHandler;
  readonly now: () => Date;
  readonly logger?: Logger;
  readonly onEvent?: WorkflowEventListener;
  readonly workingDirectory?: string;
  readonly budget?: RunBudget;
  readonly workspace?: {
    readonly workspace: RunWorkspace;
    readonly warnings: readonly string[];
    readonly lifecycle: WorkspaceLifecycle;
    readonly cleanup: WorkspaceCleanupPolicy;
  };
}

type AttemptResult =
  | { readonly kind: 'succeeded'; readonly output: unknown }
  | { readonly kind: 'failed'; readonly failure: StepFailure }
  | { readonly kind: 'canceled' }
  | { readonly kind: 'deferred' };

type StepOutcome = AttemptResult;

interface AttemptOutcome {
  readonly result: AttemptResult;
  readonly agent?: StepAttemptRecord['agent'];
  readonly context?: StepAttemptRecord['context'];
}

const DEFAULT_RETRY_ON = (failure: StepFailure): boolean =>
  failure.retryable || failure.code === 'INVALID_OUTPUT' || failure.code === 'INVALID_RESPONSE';

/** One execution of a workflow. Owns the mutable run state. */
class WorkflowRun<TInput, TOutput> {
  #status: WorkflowRunStatus = 'pending';
  #currentStepId: string | undefined;
  #output: unknown;
  #error: WorkflowRunFailure | undefined;
  #finishedAt: string | undefined;
  #stepExecutions = 0;
  readonly #outputs: Record<string, unknown> = {};
  readonly #visits: Record<string, number> = {};
  readonly #sessions: Record<string, { providerId: string; sessionId: string }> = {};
  readonly #attempts: StepAttemptRecord[] = [];
  readonly #transitions: TransitionRecord[] = [];
  readonly #createdAt: string;
  #updatedAt: string;
  #workspace: WorkflowRunState['workspace'];
  #resumePoint: ResumePoint | undefined;
  readonly #resumes: NonNullable<WorkflowRunState['resumes']>[number][] = [];
  readonly #steps: ReadonlyMap<string, WorkflowStep<TInput>>;
  /** Aborted by the caller, or when the active-time budget runs out. */
  private readonly signal: AbortSignal;
  readonly #budgetAbort = new AbortController();
  /** Set when a budget limit ended the run (the abort then means failure, not cancel). */
  #budgetFailure: StepFailure | undefined;
  /** Active time accumulated by earlier activations, and when this one began. */
  #activeBefore = 0;
  readonly #activatedAt: number;

  constructor(
    private readonly workflow: WorkflowDefinition<TInput, TOutput>,
    private readonly input: TInput,
    private readonly runId: string,
    private readonly providers: ReadonlyMap<string, AgentProvider>,
    outerSignal: AbortSignal,
    private readonly deps: RunDependencies,
  ) {
    this.signal = AbortSignal.any([outerSignal, this.#budgetAbort.signal]);
    this.#activatedAt = deps.now().getTime();
    this.#createdAt = this.#timestamp();
    this.#updatedAt = this.#createdAt;
    this.#steps = new Map(workflow.steps.map((s) => [s.id, s]));
    if (deps.workspace) {
      this.#workspace = {
        ...deps.workspace.workspace,
        warnings: deps.workspace.warnings,
        cleanup: deps.workspace.cleanup,
      };
    }
    const restore = deps.restore;
    if (restore) {
      this.#status = restore.status;
      this.#createdAt = restore.createdAt;
      this.#stepExecutions = restore.stepExecutions;
      this.#currentStepId = restore.currentStepId;
      this.#resumePoint = restore.resumePoint;
      Object.assign(this.#outputs, restore.outputs);
      Object.assign(this.#visits, restore.visits);
      Object.assign(this.#sessions, restore.sessions);
      this.#attempts.push(...restore.attempts);
      this.#transitions.push(...restore.transitions);
      this.#resumes.push(...(restore.resumes ?? []));
      this.#activeBefore = restore.activeMs ?? 0;
      if (restore.workspace) this.#workspace = restore.workspace;
    }
  }

  async execute(): Promise<WorkflowRunResult<TOutput>> {
    let deadline: ReturnType<typeof setTimeout> | undefined;
    const maxDurationMs = this.deps.budget?.maxDurationMs;
    if (maxDurationMs !== undefined) {
      deadline = setTimeout(
        () => {
          this.#budgetFailure = exceededBudget({ maxDurationMs }, this.#usage());
          this.#budgetAbort.abort(new Error('Run budget exhausted'));
        },
        Math.max(0, maxDurationMs - this.#activeBefore),
      );
      deadline.unref();
    }
    try {
      return await this.#execute();
    } finally {
      if (deadline) clearTimeout(deadline);
    }
  }

  async #execute(): Promise<WorkflowRunResult<TOutput>> {
    try {
      const point = this.deps.restore ? this.#resumePoint : undefined;
      if (point) {
        this.#resumes.push({
          at: this.#timestamp(),
          fromStatus: this.#status,
          stepId: point.stepId,
        });
        if (this.#status === 'running') await this.#save();
        else await this.#setStatus('running');
        this.#emit({ type: 'run-resumed', stepId: point.stepId, started: point.started });
      } else {
        await this.#save();
        if (this.deps.workspace) {
          const { workspace, warnings } = this.deps.workspace;
          this.#emit({ type: 'workspace-created', workspace, warnings });
        }
        if (this.#canceled()) return await this.#finishCanceled();
        await this.#setStatus('running');
      }
      if (this.#canceled()) return await this.#finishCanceled();
      return await this.#loop(point);
    } catch (error) {
      // Defensive: an engine bug or store failure. Record it if we still can.
      if (isTerminal(this.#status)) throw error;
      this.deps.logger?.error('Workflow engine error', { runId: this.runId, error: String(error) });
      return this.#finishFailed({
        code: 'STEP_ERROR',
        message: `Internal engine error: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }

  async #loop(start?: ResumePoint): Promise<WorkflowRunResult<TOutput>> {
    let stepId = start?.stepId ?? this.workflow.start;
    let arrivedVia: WorkflowContext<TInput>['failure'] = start?.arrivedVia;
    // A step interrupted mid-way runs again in the same visit.
    let reenter = start?.started === true;

    for (;;) {
      if (this.#canceled()) return this.#finishCanceled();
      const step = this.#step(stepId);

      if (this.#stepExecutions >= this.workflow.maxStepExecutions) {
        return this.#finishFailed({
          code: 'STEP_LIMIT_EXCEEDED',
          message: `Workflow exceeded maxStepExecutions (${this.workflow.maxStepExecutions})`,
          stepId,
        });
      }
      let visit: number;
      let firstAttempt = 1;
      if (reenter) {
        reenter = false;
        visit = this.#visits[stepId] ?? 1;
        const recorded = this.#attempts.filter((a) => a.stepId === stepId && a.visit === visit);
        firstAttempt = Math.max(0, ...recorded.map((a) => a.attempt)) + 1;
      } else {
        visit = (this.#visits[stepId] ?? 0) + 1;
        if (step.maxVisits !== undefined && visit > step.maxVisits) {
          return this.#finishFailed({
            code: 'STEP_LIMIT_EXCEEDED',
            message: `Step "${stepId}" exceeded maxVisits (${step.maxVisits})`,
            stepId,
          });
        }
      }
      this.#visits[stepId] = visit;
      this.#stepExecutions += 1;
      this.#currentStepId = stepId;
      this.#resumePoint = { stepId, started: true, ...(arrivedVia && { arrivedVia }) };
      await this.#save();

      const outcome = await this.#executeStep(step, visit, arrivedVia, firstAttempt);
      if (outcome.kind === 'canceled') return this.#finishCanceled();
      if (outcome.kind === 'deferred') return this.#pause(stepId);
      // A budget limit ends the run; it never routes to a recovery step.
      if (this.#budgetFailure) return this.#finishFailed({ ...this.#budgetFailure, stepId });

      let next: { to: string; reason: TransitionRecord['reason']; label?: string };
      if (outcome.kind === 'succeeded') {
        this.#outputs[stepId] = outcome.output;
        arrivedVia = undefined;
        const resolved = this.#resolveNext(step, outcome.output);
        if ('failure' in resolved) return this.#finishFailed({ ...resolved.failure, stepId });
        next = resolved;
      } else if (step.onFailure !== undefined) {
        arrivedVia = { stepId, failure: outcome.failure };
        next = { to: step.onFailure, reason: 'on-failure' };
      } else {
        return this.#finishFailed({ ...outcome.failure, stepId });
      }

      this.#transitions.push({ from: stepId, ...next, at: this.#timestamp() });
      this.#emit({ type: 'transition', from: stepId, ...next });
      if (next.to === END) return this.#finishWithResult();
      stepId = next.to;
      // Checkpoint: the step's output and the transition are durable before
      // anything else runs, so a resume never repeats a completed step.
      this.#resumePoint = { stepId, started: false, ...(arrivedVia && { arrivedVia }) };
      await this.#save();
    }
  }

  #step(id: string): WorkflowStep<TInput> {
    const step = this.#steps.get(id);
    // Targets are validated by defineWorkflow, so this indicates a bypassed definition.
    if (!step) throw new WorkflowError('INVALID_DEFINITION', `Unknown step "${id}"`);
    return step;
  }

  /** Picks the next step after a success. Only definition-time targets are possible. */
  #resolveNext(
    step: WorkflowStep<TInput>,
    output: unknown,
  ): { to: string; reason: TransitionRecord['reason']; label?: string } | { failure: StepFailure } {
    if (typeof step.next === 'string') return { to: step.next, reason: 'next' };
    const context = this.#context(undefined);
    for (const [index, rule] of (step.next ?? []).entries()) {
      let matched: unknown;
      try {
        matched = rule.when(output, context);
      } catch (error) {
        return {
          failure: {
            code: 'STEP_ERROR',
            message: `Transition rule #${index} of "${step.id}" threw: ${errorMessage(error)}`,
            retryable: false,
          },
        };
      }
      if (typeof matched !== 'boolean') {
        return {
          failure: {
            code: 'INVALID_TRANSITION',
            message: `Transition rule #${index} of "${step.id}" returned ${typeof matched}, expected boolean`,
            retryable: false,
          },
        };
      }
      if (matched) {
        return {
          to: rule.to,
          reason: 'rule',
          ...(rule.label !== undefined && { label: rule.label }),
        };
      }
    }
    const index = this.workflow.steps.findIndex((s) => s.id === step.id);
    return { to: this.workflow.steps[index + 1]?.id ?? END, reason: 'default' };
  }

  /** Runs all attempts of one visit, applying the retry policy. */
  async #executeStep(
    step: WorkflowStep<TInput>,
    visit: number,
    arrivedVia: WorkflowContext<TInput>['failure'],
    firstAttempt = 1,
  ): Promise<StepOutcome> {
    const maxAttempts = step.retry?.maxAttempts ?? 1;
    const retryOn = step.retry?.retryOn?.bind(step.retry) ?? DEFAULT_RETRY_ON;

    for (let attempt = firstAttempt; ; attempt += 1) {
      if (this.#canceled()) return { kind: 'canceled' };
      if (step.kind === 'agent' && this.deps.budget) {
        const exceeded = exceededBudget(this.deps.budget, this.#usage());
        if (exceeded) {
          this.#budgetFailure = exceeded;
          return { kind: 'failed', failure: exceeded };
        }
      }
      this.#emit({ type: 'step-started', stepId: step.id, kind: step.kind, visit, attempt });
      const startedAt = this.#timestamp();

      const timeout = linkAbort(this.signal, step.timeoutMs);
      const context: StepContext<TInput> = {
        ...this.#context(arrivedVia),
        attempt,
        signal: timeout.signal,
      };
      let result: AttemptResult;
      let agentInfo: StepAttemptRecord['agent'];
      let contextManifest: StepAttemptRecord['context'];
      try {
        const executed = await this.#attempt(step, context);
        result = executed.result;
        agentInfo = executed.agent;
        contextManifest = executed.context;
      } finally {
        timeout.dispose();
      }
      if (result.kind === 'failed' && this.#canceled()) result = { kind: 'canceled' };
      // Nothing was decided: no attempt is recorded, and a resume asks again.
      if (result.kind === 'deferred') return result;

      this.#attempts.push({
        stepId: step.id,
        kind: step.kind,
        visit,
        attempt,
        status: result.kind,
        startedAt,
        finishedAt: this.#timestamp(),
        ...(result.kind === 'failed' && { failure: result.failure }),
        ...(agentInfo && { agent: agentInfo }),
        ...(contextManifest && { context: contextManifest }),
      });

      if (result.kind === 'canceled') return result;
      if (result.kind === 'succeeded') {
        this.#emit({ type: 'step-succeeded', stepId: step.id, attempt, output: result.output });
        return result;
      }

      const willRetry = attempt < maxAttempts && safeRetryOn(retryOn, result.failure);
      this.#emit({
        type: 'step-failed',
        stepId: step.id,
        attempt,
        failure: result.failure,
        willRetry,
      });
      if (!willRetry) return result;

      const delayMs = step.retry?.delayMs ?? 0;
      this.#emit({ type: 'step-retrying', stepId: step.id, nextAttempt: attempt + 1, delayMs });
      if (delayMs > 0) {
        try {
          await sleep(delayMs, this.signal);
        } catch {
          return { kind: 'canceled' };
        }
      }
      await this.#save();
    }
  }

  async #attempt(
    step: WorkflowStep<TInput>,
    context: StepContext<TInput>,
  ): Promise<AttemptOutcome> {
    switch (step.kind) {
      case 'agent':
        return this.#agentAttempt(step, context);
      case 'tool':
        return { result: await this.#toolAttempt(step, context) };
      case 'validation':
        return { result: await this.#validationAttempt(step, context) };
      case 'approval':
        return { result: await this.#approvalAttempt(step, context) };
    }
  }

  async #agentAttempt(
    step: AgentStep<TInput, unknown>,
    context: StepContext<TInput>,
  ): Promise<AttemptOutcome> {
    const provider = this.providers.get(step.id);
    const workingDirectory = this.deps.workingDirectory;
    if (!provider || workingDirectory === undefined) {
      throw new WorkflowError('CONFIGURATION_ERROR', `Agent step "${step.id}" was not prepared`);
    }

    let prompt: string;
    let promptContext: StepAttemptRecord['context'];
    let freshSession = false;
    let sessionFrom = step.sessionFrom;
    const built = await runAbortable(() => step.prompt(context), context.signal);
    if (built.kind === 'aborted') return { result: this.#abortResult(step, context.signal) };
    if (built.kind === 'error') {
      return { result: stepError(`Prompt builder of "${step.id}" threw`, built.error) };
    }
    if (typeof built.value === 'string') {
      prompt = built.value;
    } else {
      prompt = built.value.text;
      promptContext = built.value.context;
      freshSession = built.value.freshSession === true;
      if (step.sessionFrom !== undefined && built.value.sessionFrom !== undefined) {
        sessionFrom = built.value.sessionFrom;
      }
    }
    const withContext = (outcome: AttemptOutcome): AttemptOutcome =>
      promptContext ? { ...outcome, context: promptContext } : outcome;

    const session =
      sessionFrom === undefined || freshSession ? undefined : this.#sessions[sessionFrom];
    let response: AgentResponse;
    try {
      response = await executeAgent(
        provider,
        {
          prompt,
          workingDirectory,
          mode: step.mode,
          signal: context.signal,
          // The step timeout governs; without this the provider default would cut it short.
          ...(step.timeoutMs !== undefined && { timeoutMs: step.timeoutMs }),
          ...(step.model !== undefined && { model: step.model }),
          ...(step.effort !== undefined && { effort: step.effort }),
          ...(session?.providerId === provider.id && { sessionId: session.sessionId }),
          ...(step.structured && { outputSchema: step.outputSchema }),
        },
        {
          onEvent: (event) => {
            this.#emit({ type: 'agent-event', stepId: step.id, attempt: context.attempt, event });
          },
          ...(this.deps.logger && { logger: this.deps.logger }),
        },
      );
    } catch (error) {
      // executeAgent rejects only for request problems (e.g. an empty prompt).
      const failure = AgentExecutionError.from(error, 'INVALID_REQUEST').toInfo();
      return withContext({ result: { kind: 'failed', failure: { ...failure, retryable: false } } });
    }

    if (response.sessionId !== undefined) {
      this.#sessions[step.id] = { providerId: provider.id, sessionId: response.sessionId };
    }
    // A resumed session can report totals that include its earlier calls: record only
    // what this attempt added, so summing attempts never counts a session twice.
    const resumed = session?.providerId === provider.id ? session.sessionId : undefined;
    const usage =
      response.usage &&
      attributeSessionUsage(
        response.usage,
        resumed === undefined ? undefined : this.#sessionTotals(resumed),
      );
    const agent: StepAttemptRecord['agent'] = {
      providerId: provider.id,
      mode: step.mode,
      ...(response.sessionId !== undefined && { sessionId: response.sessionId }),
      ...(usage && { usage }),
    };

    if (response.status !== 'succeeded') {
      if (this.#canceled()) return withContext({ result: { kind: 'canceled' }, agent });
      return withContext({ result: { kind: 'failed', failure: response.error }, agent });
    }
    const raw = step.structured ? response.structuredOutput : response.output;
    const parsed = step.outputSchema.safeParse(raw);
    if (!parsed.success) {
      return withContext({
        result: {
          kind: 'failed',
          failure: {
            code: 'INVALID_OUTPUT',
            message: `Output of agent step "${step.id}" does not match its contract`,
            retryable: false,
            details: { issues: parsed.error.issues },
          },
        },
        agent,
      });
    }
    return withContext({ result: { kind: 'succeeded', output: parsed.data }, agent });
  }

  async #toolAttempt(
    step: ToolStep<TInput, unknown>,
    context: StepContext<TInput>,
  ): Promise<AttemptResult> {
    const run = await runAbortable(() => step.run(context), context.signal);
    if (run.kind === 'aborted') return this.#abortResult(step, context.signal);
    if (run.kind === 'error') return toolFailure(step.id, run.error);
    const parsed = step.outputSchema.safeParse(run.value);
    if (!parsed.success) {
      return {
        kind: 'failed',
        failure: {
          code: 'INVALID_STEP_OUTPUT',
          message: `Output of tool step "${step.id}" does not match its contract`,
          retryable: false,
          details: { issues: parsed.error.issues },
        },
      };
    }
    return { kind: 'succeeded', output: parsed.data };
  }

  async #validationAttempt(
    step: ValidationStep<TInput>,
    context: StepContext<TInput>,
  ): Promise<AttemptResult> {
    const run = await runAbortable(() => step.validate(context), context.signal);
    if (run.kind === 'aborted') return this.#abortResult(step, context.signal);
    if (run.kind === 'error') return toolFailure(step.id, run.error);
    const parsed = ValidationResultSchema.safeParse(run.value);
    if (!parsed.success) {
      return {
        kind: 'failed',
        failure: {
          code: 'INVALID_STEP_OUTPUT',
          message: `Validation step "${step.id}" returned an invalid result`,
          retryable: false,
          details: { issues: parsed.error.issues },
        },
      };
    }
    const { details } = parsed.data;
    const report = {
      passed: parsed.data.passed,
      issues: parsed.data.issues ?? [],
      ...(details !== undefined && { details }),
    };
    if (!report.passed) {
      return {
        kind: 'failed',
        failure: {
          code: 'VALIDATION_FAILED',
          message: `Validation "${step.id}" failed${report.issues.length > 0 ? `: ${report.issues.join('; ')}` : ''}`,
          retryable: false,
          details: { ...details, issues: report.issues },
        },
      };
    }
    return { kind: 'succeeded', output: report };
  }

  async #approvalAttempt(
    step: ApprovalStep<TInput>,
    context: StepContext<TInput>,
  ): Promise<AttemptResult> {
    let content;
    try {
      content = step.request(context);
    } catch (error) {
      return stepError(`Approval request builder of "${step.id}" threw`, error);
    }

    await this.#setStatus('awaiting-approval');
    this.#emit({ type: 'approval-requested', stepId: step.id, request: content });
    const run = await runAbortable(
      () =>
        this.deps.approvals(
          { ...content, runId: this.runId, workflowId: this.workflow.id, stepId: step.id },
          context.signal,
        ),
      context.signal,
    );
    if (this.#canceled()) return { kind: 'canceled' };
    const decision = run.kind === 'value' ? ApprovalDecisionSchema.safeParse(run.value) : undefined;
    if (decision?.success && !decision.data.approved && decision.data.deferred === true) {
      return { kind: 'deferred' };
    }
    await this.#setStatus('running');

    if (run.kind === 'aborted') return this.#abortResult(step, context.signal);
    if (!decision?.success || !decision.data.approved) {
      const reason =
        run.kind === 'error'
          ? `approval handler failed: ${errorMessage(run.error)}`
          : decision?.success
            ? (decision.data.comment ?? 'rejected')
            : 'invalid decision from approval handler';
      return {
        kind: 'failed',
        failure: {
          code: 'APPROVAL_REJECTED',
          message: `Approval "${step.id}" was not granted: ${reason}`,
          retryable: false,
          ...(decision?.success && { details: { decision: decision.data } }),
        },
      };
    }
    return { kind: 'succeeded', output: decision.data };
  }

  #abortResult(step: WorkflowStep<TInput>, signal: AbortSignal): AttemptResult {
    if (this.#canceled() || !signal.aborted) return { kind: 'canceled' };
    return {
      kind: 'failed',
      failure: {
        code: 'TIMEOUT',
        message: `Step "${step.id}" timed out after ${step.timeoutMs ?? '?'} ms`,
        retryable: true,
      },
    };
  }

  async #finishWithResult(): Promise<WorkflowRunResult<TOutput>> {
    let raw: unknown;
    try {
      raw = this.workflow.result(this.#context(undefined));
    } catch (error) {
      return this.#finishFailed({
        code: 'STEP_ERROR',
        message: `Workflow result builder threw: ${errorMessage(error)}`,
      });
    }
    const parsed = this.workflow.outputSchema.safeParse(raw);
    if (!parsed.success) {
      return this.#finishFailed({
        code: 'INVALID_WORKFLOW_OUTPUT',
        message: `Result of workflow "${this.workflow.id}" does not match its output schema`,
        details: { issues: parsed.error.issues },
      });
    }
    this.#output = parsed.data;
    this.#currentStepId = undefined;
    await this.#finish('succeeded');
    return { runId: this.runId, status: 'succeeded', output: parsed.data, state: this.#snapshot() };
  }

  async #finishFailed(
    failure: Omit<StepFailure, 'retryable'> & { retryable?: boolean; stepId?: string },
  ): Promise<WorkflowRunResult<TOutput>> {
    const { retryable: _retryable, ...rest } = failure;
    this.#error = rest;
    await this.#finish('failed');
    return { runId: this.runId, status: 'failed', error: rest, state: this.#snapshot() };
  }

  /** Stops at an approval gate whose decision was deferred; the run stays resumable. */
  async #pause(stepId: string): Promise<WorkflowRunResult<TOutput>> {
    await this.#save();
    this.#emit({ type: 'run-paused', stepId });
    return { runId: this.runId, status: 'awaiting-approval', stepId, state: this.#snapshot() };
  }

  async #finishCanceled(): Promise<WorkflowRunResult<TOutput>> {
    if (this.#budgetFailure) {
      return this.#finishFailed({
        ...this.#budgetFailure,
        ...(this.#currentStepId !== undefined && { stepId: this.#currentStepId }),
      });
    }
    await this.#finish('canceled');
    return { runId: this.runId, status: 'canceled', state: this.#snapshot() };
  }

  async #finish(status: 'succeeded' | 'failed' | 'canceled'): Promise<void> {
    await this.#finalizeWorkspace(status);
    this.#resumePoint = undefined;
    this.#finishedAt = this.#timestamp();
    await this.#setStatus(status);
    this.#emit({
      type: 'run-finished',
      status,
      ...(this.#error && { error: this.#error }),
    });
  }

  /** Records the outcome on the workspace. Never fails the run. */
  async #finalizeWorkspace(status: 'succeeded' | 'failed' | 'canceled'): Promise<void> {
    const ws = this.deps.workspace;
    if (!ws || !this.#workspace || 'finalization' in this.#workspace) return;
    try {
      const finalization = await ws.lifecycle.finalize(ws.workspace.taskId, status, {
        cleanup: ws.cleanup,
      });
      this.#workspace = { ...this.#workspace, finalization };
      this.#emit({ type: 'workspace-finalized', workspace: ws.workspace, finalization });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.deps.logger?.error('Finalizing the workspace failed; it was left as is', {
        taskId: ws.workspace.taskId,
        error: message,
      });
      this.#workspace = { ...this.#workspace, finalizeError: message };
      this.#emit({ type: 'workspace-finalized', workspace: ws.workspace, error: message });
    }
  }

  async #setStatus(to: WorkflowRunStatus): Promise<void> {
    const from = this.#status;
    assertRunTransition(from, to);
    this.#status = to;
    this.#emit({ type: 'run-status', from, to });
    await this.#save();
  }

  #context(arrivedVia: WorkflowContext<TInput>['failure']): WorkflowContext<TInput> {
    const outputs = this.#outputs;
    const visits = this.#visits;
    return {
      runId: this.runId,
      workflowId: this.workflow.id,
      input: this.input,
      failure: arrivedVia,
      workingDirectory: this.deps.workingDirectory,
      workspace: this.deps.workspace?.workspace,
      output: <T>(step: StepRef<T>) => outputs[step.id] as T | undefined,
      require: <T>(step: StepRef<T>) => {
        if (!(step.id in outputs)) {
          throw new WorkflowError('INVALID_DEFINITION', `Step "${step.id}" has no output yet`);
        }
        return outputs[step.id] as T;
      },
      visits: (step) => visits[typeof step === 'string' ? step : step.id] ?? 0,
      attempts: () => structuredClone(this.#attempts),
      session: (stepId) => {
        const session = this.#sessions[stepId];
        return session ? { ...session } : undefined;
      },
    };
  }

  #emit(payload: WorkflowEventPayload): void {
    if (!this.deps.onEvent) return;
    try {
      this.deps.onEvent({
        ...payload,
        runId: this.runId,
        workflowId: this.workflow.id,
        timestamp: this.deps.now(),
      });
    } catch (error) {
      this.deps.logger?.warn('Workflow event listener threw', { error: String(error) });
    }
  }

  /** A method, not a property read: TS would keep stale narrowing across awaits. */
  #canceled(): boolean {
    return this.signal.aborted;
  }

  #activeMs(): number {
    return this.#activeBefore + Math.max(0, this.deps.now().getTime() - this.#activatedAt);
  }

  /** Session totals reported by the latest earlier attempt in this session, if any. */
  #sessionTotals(sessionId: string): SessionUsageTotals | undefined {
    for (let index = this.#attempts.length - 1; index >= 0; index--) {
      const agent = this.#attempts[index]?.agent;
      if (agent?.sessionId === sessionId && agent.usage?.session) return agent.usage.session;
    }
    return undefined;
  }

  #usage(): BudgetUsage {
    return budgetUsage(this.#attempts, this.#activeMs());
  }

  #timestamp(): string {
    return this.deps.now().toISOString();
  }

  async #save(): Promise<void> {
    this.#updatedAt = this.#timestamp();
    const snapshot = this.#snapshot();
    await this.deps.store.save(snapshot);
    if (!this.deps.onCheckpoint) return;
    try {
      await this.deps.onCheckpoint(snapshot);
    } catch (error) {
      this.deps.logger?.warn('Checkpoint listener failed', {
        runId: this.runId,
        error: String(error),
      });
    }
  }

  #snapshot(): WorkflowRunState {
    return {
      runId: this.runId,
      workflowId: this.workflow.id,
      status: this.#status,
      input: this.input,
      ...(this.#output !== undefined && { output: this.#output }),
      ...(this.#currentStepId !== undefined && { currentStepId: this.#currentStepId }),
      outputs: { ...this.#outputs },
      visits: { ...this.#visits },
      stepExecutions: this.#stepExecutions,
      sessions: { ...this.#sessions },
      attempts: [...this.#attempts],
      transitions: [...this.#transitions],
      ...(this.#error && { error: this.#error }),
      ...(this.#workspace && { workspace: this.#workspace }),
      ...(!this.#workspace &&
        this.deps.workingDirectory !== undefined && {
          workingDirectory: this.deps.workingDirectory,
        }),
      definition: {
        fingerprint: this.deps.fingerprint,
        steps: this.workflow.steps.map(({ id, kind }) => ({ id, kind })),
      },
      ...(this.#resumePoint && { resumePoint: this.#resumePoint }),
      ...(this.#resumes.length > 0 && { resumes: [...this.#resumes] }),
      activeMs: this.#activeMs(),
      ...(this.deps.budget && { budget: this.deps.budget }),
      createdAt: this.#createdAt,
      updatedAt: this.#updatedAt,
      ...(this.#finishedAt !== undefined && { finishedAt: this.#finishedAt }),
    };
  }
}

function toolFailure(stepId: string, error: unknown): AttemptResult {
  if (error instanceof StepError) return { kind: 'failed', failure: error.failure };
  return {
    kind: 'failed',
    failure: {
      code: 'TOOL_FAILED',
      message: `Step "${stepId}" threw: ${errorMessage(error)}`,
      retryable: false,
    },
  };
}

function stepError(message: string, error: unknown): AttemptResult {
  return {
    kind: 'failed',
    failure: {
      code: 'STEP_ERROR',
      message: `${message}: ${errorMessage(error)}`,
      retryable: false,
    },
  };
}

function safeRetryOn(retryOn: (failure: StepFailure) => boolean, failure: StepFailure): boolean {
  try {
    return retryOn(failure);
  } catch {
    return false;
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Hash of everything that gives stored outputs their meaning: steps, kinds,
 * permissions, agents, bounds and transition targets. Resuming requires the
 * same fingerprint. (Prompts and code bodies cannot be compared; changing
 * them between interruption and resume is the caller's responsibility.)
 */
export function workflowFingerprint(
  workflow: WorkflowDefinition<unknown, unknown>,
  providers: ReadonlyMap<string, AgentProvider>,
): string {
  const shape = {
    id: workflow.id,
    start: workflow.start,
    maxStepExecutions: workflow.maxStepExecutions,
    steps: workflow.steps.map((s) => ({
      id: s.id,
      kind: s.kind,
      maxVisits: s.maxVisits ?? null,
      maxAttempts: s.retry?.maxAttempts ?? 1,
      onFailure: s.onFailure ?? null,
      next:
        typeof s.next === 'string' || s.next === undefined
          ? (s.next ?? null)
          : s.next.map((r) => [r.to, r.label ?? null]),
      ...(s.kind === 'agent' && {
        mode: s.mode,
        agent: providers.get(s.id)?.id ?? null,
        model: s.model ?? null,
        // Only when set, so runs stored before efforts existed keep their fingerprint.
        ...(s.effort !== undefined && { effort: s.effort }),
        structured: s.structured,
        sessionFrom: s.sessionFrom ?? null,
      }),
    })),
  };
  return createHash('sha256').update(JSON.stringify(shape)).digest('hex');
}
