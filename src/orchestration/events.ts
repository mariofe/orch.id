import type { AgentExecutionEvent } from '../core/agent/events.js';
import type {
  StepAttemptRecord,
  TransitionRecord,
  WorkflowRunFailure,
} from '../persistence/run-store.js';
import type { RunWorkspace, WorkspaceFinalization } from '../workspace/lifecycle.js';
import type { ApprovalContent, StepFailure, StepKind } from '../workflows/workflow.js';
import type { WorkflowRunStatus } from './state-machine.js';

export type WorkflowEventPayload =
  | {
      readonly type: 'run-paused';
      /** Approval step waiting for a decision. */
      readonly stepId: string;
    }
  | {
      readonly type: 'run-resumed';
      /** Step execution continues at. */
      readonly stepId: string;
      /** The step had started before the interruption and runs again. */
      readonly started: boolean;
    }
  | {
      readonly type: 'run-status';
      readonly from: WorkflowRunStatus;
      readonly to: WorkflowRunStatus;
    }
  | {
      readonly type: 'step-started';
      readonly stepId: string;
      readonly kind: StepKind;
      readonly visit: number;
      readonly attempt: number;
    }
  | {
      readonly type: 'step-succeeded';
      readonly stepId: string;
      readonly attempt: number;
      readonly output: unknown;
    }
  | {
      readonly type: 'step-failed';
      readonly stepId: string;
      readonly attempt: number;
      readonly failure: StepFailure;
      readonly willRetry: boolean;
    }
  | {
      readonly type: 'step-retrying';
      readonly stepId: string;
      readonly nextAttempt: number;
      readonly delayMs: number;
    }
  | ({ readonly type: 'transition' } & Omit<TransitionRecord, 'at'>)
  | {
      readonly type: 'approval-requested';
      readonly stepId: string;
      readonly request: ApprovalContent;
    }
  | {
      readonly type: 'agent-event';
      readonly stepId: string;
      readonly attempt: number;
      readonly event: AgentExecutionEvent;
    }
  | {
      readonly type: 'workspace-created';
      readonly workspace: RunWorkspace;
      readonly warnings: readonly string[];
    }
  | {
      readonly type: 'workspace-finalized';
      readonly workspace: RunWorkspace;
      readonly finalization?: WorkspaceFinalization;
      readonly error?: string;
    }
  | {
      readonly type: 'run-finished';
      readonly status: 'succeeded' | 'failed' | 'canceled';
      readonly error?: WorkflowRunFailure;
    };

export type WorkflowEvent = WorkflowEventPayload & {
  readonly runId: string;
  readonly workflowId: string;
  readonly timestamp: Date;
};

export type WorkflowEventListener = (event: WorkflowEvent) => void;

/** Re-exported for listeners that want to inspect attempts. */
export type { StepAttemptRecord };
