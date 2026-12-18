import type { ContextManifest } from '../context/types.js';
import type { RunWorkspace, WorkspaceFinalization } from '../workspace/lifecycle.js';
import type { AgentExecutionMode } from '../core/agent/request.js';
import type { TokenUsage } from '../core/agent/response.js';
import type { WorkflowRunStatus } from '../orchestration/state-machine.js';
import type { StepFailure, StepKind, WorkflowErrorCode } from '../workflows/workflow.js';

/** Outcome of one attempt of one step. */
export interface StepAttemptRecord {
  readonly stepId: string;
  readonly kind: StepKind;
  /** Which entry into the step this attempt belongs to (1-based). */
  readonly visit: number;
  readonly attempt: number;
  readonly status: 'succeeded' | 'failed' | 'canceled';
  readonly startedAt: string;
  readonly finishedAt: string;
  readonly failure?: StepFailure;
  readonly agent?: {
    readonly providerId: string;
    readonly mode: AgentExecutionMode;
    readonly sessionId?: string;
    readonly usage?: TokenUsage;
  };
  /** Which context sources went into the agent prompt (agent steps using a ContextBuilder). */
  readonly context?: ContextManifest;
}

export interface TransitionRecord {
  readonly from: string;
  readonly to: string;
  readonly reason: 'next' | 'rule' | 'default' | 'on-failure';
  readonly label?: string;
  readonly at: string;
}

export interface WorkflowRunFailure {
  readonly code: WorkflowErrorCode | StepFailure['code'];
  readonly message: string;
  readonly stepId?: string;
  readonly details?: Record<string, unknown> | undefined;
}

/**
 * Complete, serialisable state of a run. Everything needed to inspect or
 * audit what happened, and later to resume.
 */
export interface WorkflowRunState {
  readonly runId: string;
  readonly workflowId: string;
  readonly status: WorkflowRunStatus;
  readonly input: unknown;
  readonly output?: unknown;
  readonly currentStepId?: string;
  /** Latest successful output per step id. */
  readonly outputs: Readonly<Record<string, unknown>>;
  /** Times each step was entered. */
  readonly visits: Readonly<Record<string, number>>;
  readonly stepExecutions: number;
  /** Agent session per agent step id (for `sessionFrom`). */
  readonly sessions: Readonly<Record<string, { providerId: string; sessionId: string }>>;
  readonly attempts: readonly StepAttemptRecord[];
  readonly transitions: readonly TransitionRecord[];
  readonly error?: WorkflowRunFailure;
  readonly workspace?: WorkflowRunWorkspace;
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
}

/** The isolated workspace a run executed in, and what happened to it. */
export interface WorkflowRunWorkspace extends RunWorkspace {
  /** E.g. uncommitted user changes that were not included. */
  readonly warnings: readonly string[];
  readonly finalization?: WorkspaceFinalization;
  /** Set when finalizing failed; the workspace is then left as it was. */
  readonly finalizeError?: string;
}

/** Persistence port for run state. */
export interface WorkflowRunStore {
  save(state: WorkflowRunState): Promise<void>;
  get(runId: string): Promise<WorkflowRunState | undefined>;
  list(): Promise<readonly WorkflowRunState[]>;
}

/**
 * Keeps run state in memory. Stores and returns deep copies, so callers can
 * never mutate stored state. Inputs and outputs must therefore be
 * structured-cloneable (plain data), which Zod-validated values are.
 */
export class InMemoryWorkflowRunStore implements WorkflowRunStore {
  readonly #runs = new Map<string, WorkflowRunState>();

  save(state: WorkflowRunState): Promise<void> {
    this.#runs.set(state.runId, structuredClone(state));
    return Promise.resolve();
  }

  get(runId: string): Promise<WorkflowRunState | undefined> {
    const state = this.#runs.get(runId);
    return Promise.resolve(state && structuredClone(state));
  }

  list(): Promise<readonly WorkflowRunState[]> {
    return Promise.resolve([...this.#runs.values()].map((s) => structuredClone(s)));
  }
}
