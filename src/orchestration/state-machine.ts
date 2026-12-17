import { HarnessError } from '../core/errors.js';

/**
 * Lifecycle of a workflow run as an explicit state machine. Every status
 * change goes through `assertRunTransition`, so illegal jumps (e.g. a
 * finished run starting again) are impossible rather than merely unlikely.
 *
 * ```
 * pending ──► running ◄──► awaiting-approval
 *    │           │                │
 *    │           ├──► succeeded   │
 *    │           ├──► failed ◄────┤
 *    └───────────┴──► canceled ◄──┘
 * ```
 */
export type WorkflowRunStatus =
  'pending' | 'running' | 'awaiting-approval' | 'succeeded' | 'failed' | 'canceled';

export type TerminalRunStatus = Extract<WorkflowRunStatus, 'succeeded' | 'failed' | 'canceled'>;

export const RUN_TRANSITIONS: Readonly<Record<WorkflowRunStatus, readonly WorkflowRunStatus[]>> = {
  pending: ['running', 'canceled'],
  running: ['awaiting-approval', 'succeeded', 'failed', 'canceled'],
  'awaiting-approval': ['running', 'failed', 'canceled'],
  succeeded: [],
  failed: [],
  canceled: [],
};

export function canTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

export function assertRunTransition(from: WorkflowRunStatus, to: WorkflowRunStatus): void {
  if (!canTransition(from, to)) {
    throw new HarnessError('ILLEGAL_STATE_TRANSITION', `Illegal run transition ${from} → ${to}`);
  }
}

export function isTerminal(status: WorkflowRunStatus): status is TerminalRunStatus {
  return RUN_TRANSITIONS[status].length === 0;
}
