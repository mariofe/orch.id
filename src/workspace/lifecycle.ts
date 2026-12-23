import type { ChangeSummary } from './changes.js';

/**
 * What the workflow engine needs from workspace management. `WorkspaceManager`
 * implements it; orchestration depends only on this port.
 */
export interface WorkspaceLifecycle {
  create(request: {
    repository: string;
    base: string;
    taskId?: string;
    description?: string;
    branchType?: string;
    currentBranch?: string;
  }): Promise<{ workspace: RunWorkspace; warnings: readonly string[] }>;
  /** Holds exclusive access while creating or resuming a task in the project checkout. */
  withProjectCheckout?<T>(
    repository: string,
    work: (create: WorkspaceLifecycle['create']) => Promise<T>,
    expectedBranch?: string,
  ): Promise<T>;
  finalize(
    taskId: string,
    outcome: 'succeeded' | 'failed' | 'canceled',
    options: { cleanup: WorkspaceCleanupPolicy },
  ): Promise<WorkspaceFinalization>;
}

/**
 * What happens to a run's workspace when the run ends:
 * - `keep`: always keep it;
 * - `remove-if-unchanged` (default): remove it only if the run succeeded and
 *   left no changes (no commits, no edits, no untracked files).
 * Failed and canceled runs always keep their workspace for debugging, and a
 * workspace with changes is never removed without explicit approval.
 */
export type WorkspaceCleanupPolicy = 'keep' | 'remove-if-unchanged';

/** The workspace a run executes in. Plain data. */
export interface RunWorkspace {
  readonly taskId: string;
  readonly branch: string;
  readonly path: string;
  readonly repositoryRoot: string;
  readonly baseCommit: string;
  readonly projectCheckout?: boolean | undefined;
}

export interface WorkspaceFinalization {
  /** `removed` only for successful runs without changes under `remove-if-unchanged`. */
  readonly disposition: 'removed' | 'kept' | 'preserved-for-debugging';
  readonly changes?: ChangeSummary;
}
