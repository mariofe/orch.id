import path from 'node:path';

import { z } from 'zod';

import type { ContextManifest } from '../context/types.js';
import type {
  RunWorkspace,
  WorkspaceCleanupPolicy,
  WorkspaceFinalization,
} from '../workspace/lifecycle.js';
import type { AtomicFileSystem } from './atomic-file.js';
import {
  FileLeases,
  FileRecordStore,
  type Lease,
  type LeaseHolder,
  type LeaseProvider,
  type StoreIssue,
} from './record-store.js';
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
  /** Working directory of a run without a workspace (needed to resume it). */
  readonly workingDirectory?: string;
  /** Structure of the definition this run follows; resuming needs the same one. */
  readonly definition?: {
    readonly fingerprint: string;
    /** Defined stages for clients visualizing a run, including steps not entered yet. */
    readonly steps?: readonly { readonly id: string; readonly kind: StepKind }[];
  };
  /**
   * Where execution continues after an interruption. `started`: the step was
   * entered (its visit counted) but has not finished, so it runs again in the
   * same visit; otherwise it has not been entered yet.
   */
  readonly resumePoint?: ResumePoint;
  readonly resumes?: readonly {
    readonly at: string;
    readonly fromStatus: WorkflowRunStatus;
    readonly stepId: string;
  }[];
  /** Time spent executing (not paused), summed over all activations. */
  readonly activeMs?: number;
  /** The budget the run last executed under. */
  readonly budget?: {
    readonly maxAgentAttempts?: number | undefined;
    readonly maxDurationMs?: number | undefined;
    readonly maxTokens?: number | undefined;
    readonly maxCostUsd?: number | undefined;
  };
  readonly createdAt: string;
  readonly updatedAt: string;
  readonly finishedAt?: string;
}

/** The isolated workspace a run executed in, and what happened to it. */
export interface WorkflowRunWorkspace extends RunWorkspace {
  /** E.g. uncommitted user changes that were not included. */
  readonly warnings: readonly string[];
  readonly finalization?: WorkspaceFinalization;
  readonly cleanup?: WorkspaceCleanupPolicy;
  /** Set when finalizing failed; the workspace is then left as it was. */
  readonly finalizeError?: string;
}

export interface ResumePoint {
  readonly stepId: string;
  readonly started: boolean;
  readonly arrivedVia?: { readonly stepId: string; readonly failure: StepFailure };
}

/** Persistence port for run state. */
export interface WorkflowRunStore {
  /** Called at every checkpoint; must be atomic for durable stores. */
  save(state: WorkflowRunState): Promise<void>;
  get(runId: string): Promise<WorkflowRunState | undefined>;
  list(): Promise<readonly WorkflowRunState[]>;
  /**
   * Durable stores hand out an exclusive lease per run, so two processes never
   * execute (or resume) the same run. Optional for in-memory stores.
   */
  acquire?(runId: string): Promise<Lease>;
  /** Who currently holds the run's lease (display only). */
  holder?(runId: string): Promise<LeaseHolder | undefined>;
}

/**
 * Minimal structural check of stored run state ("parse, don't trust"). Deep
 * contents (outputs) are validated by the workflow's schemas when used.
 */
export const WorkflowRunStateSchema = z.looseObject({
  runId: z.string().min(1),
  workflowId: z.string().min(1),
  status: z.enum(['pending', 'running', 'awaiting-approval', 'succeeded', 'failed', 'canceled']),
  input: z.unknown(),
  outputs: z.record(z.string(), z.unknown()),
  visits: z.record(z.string(), z.number().int().nonnegative()),
  stepExecutions: z.number().int().nonnegative(),
  sessions: z.record(z.string(), z.object({ providerId: z.string(), sessionId: z.string() })),
  attempts: z.array(z.looseObject({ stepId: z.string(), status: z.string() })),
  transitions: z.array(z.looseObject({ from: z.string(), to: z.string() })),
  resumePoint: z.looseObject({ stepId: z.string(), started: z.boolean() }).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}) as unknown as z.ZodType<WorkflowRunState>;

/**
 * Run state on disk: one atomically written JSON record per run, with a
 * backup of the previous checkpoint, plus a lease per active run.
 */
export class FileWorkflowRunStore implements WorkflowRunStore {
  readonly #records: FileRecordStore<WorkflowRunState>;
  readonly #leases: LeaseProvider;

  constructor(
    directory: string,
    options: {
      fs?: AtomicFileSystem;
      isAlive?: (pid: number) => boolean;
      onIssue?: (issue: StoreIssue) => void;
      leases?: LeaseProvider;
    } = {},
  ) {
    this.#records = new FileRecordStore(path.join(directory, 'runs'), {
      schema: WorkflowRunStateSchema,
      ...(options.fs && { fs: options.fs }),
      ...(options.onIssue && { onIssue: options.onIssue }),
    });
    this.#leases =
      options.leases ??
      new FileLeases(path.join(directory, 'runs', 'locks'), {
        ...(options.fs && { fs: options.fs }),
        ...(options.isAlive && { isAlive: options.isAlive }),
      });
  }

  async save(state: WorkflowRunState): Promise<void> {
    await this.#records.put(state.runId, state);
  }

  async get(runId: string): Promise<WorkflowRunState | undefined> {
    return (await this.#records.get(runId))?.data;
  }

  async list(): Promise<readonly WorkflowRunState[]> {
    return (await this.#records.list()).map((r) => r.data);
  }

  acquire(runId: string): Promise<Lease> {
    return this.#leases.acquire(runId);
  }

  async holder(runId: string): Promise<LeaseHolder | undefined> {
    return this.#leases.inspect?.(runId);
  }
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
