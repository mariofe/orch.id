/**
 * Persistence of workflow runs so they can be inspected, audited and resumed.
 * Provisional port — the first implementation is expected to be a JSON-file
 * store under the configured `stateDirectory`.
 */
export type RunStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'canceled';

export interface RunRecord {
  readonly id: string;
  readonly workflowId: string;
  readonly repositoryRoot: string;
  readonly status: RunStatus;
  /** ISO-8601 timestamps. */
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RunStore {
  save(record: RunRecord): Promise<void>;
  get(id: string): Promise<RunRecord | undefined>;
  list(): Promise<readonly RunRecord[]>;
}
