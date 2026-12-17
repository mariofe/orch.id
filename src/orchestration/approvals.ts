import type { ApprovalContent, ApprovalDecision } from '../workflows/workflow.js';

export interface ApprovalRequest extends ApprovalContent {
  readonly runId: string;
  readonly workflowId: string;
  readonly stepId: string;
}

/**
 * Decides approval gates: a UI, a CLI prompt, a chat integration. This is the
 * *only* way an approval step can pass; agents have no access to it. The
 * returned value is validated, and anything invalid counts as a rejection.
 */
export type ApprovalHandler = (
  request: ApprovalRequest,
  signal: AbortSignal,
) => ApprovalDecision | Promise<ApprovalDecision>;

/** Default handler: fail closed. */
export const denyAllApprovals: ApprovalHandler = () => ({
  approved: false,
  comment: 'No approval handler is configured',
});
