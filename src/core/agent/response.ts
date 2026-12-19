import type { ModelUsage, SessionUsageTotals, UsageAttribution, UsageBilling } from './usage.js';
import type { AgentErrorInfo } from './errors.js';

export type AgentExecutionStatus = 'succeeded' | 'failed' | 'timed-out' | 'canceled';

export interface TokenUsage {
  /** Input tokens including cache reads and writes. */
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadInputTokens?: number;
  readonly cacheCreationInputTokens?: number;
  /** This call's own cost: never a session total (see `session`, `attributeSessionUsage`). */
  readonly costUsd?: number;
  /** This call's usage per model, when the provider breaks it down. */
  readonly models?: readonly ModelUsage[];
  /** Session-wide totals as the provider reported them; used to attribute later calls. */
  readonly session?: SessionUsageTotals;
  readonly attribution?: UsageAttribution;
  readonly billing?: UsageBilling;
  /** Context window for the model that reported this usage, when available. */
  readonly contextWindowTokens?: number;
  /** Usage of the last turn when the counts above include multiple agents. */
  readonly contextUsedTokens?: number | null;
}

interface AgentResponseBase {
  readonly providerId: string;
  /** The agent's final textual output (may be partial or empty on failure). */
  readonly output: string;
  /** Session to pass as `sessionId` to continue this conversation. */
  readonly sessionId?: string;
  readonly durationMs: number;
  readonly usage?: TokenUsage;
  /** Exit code of the provider process, when there was one. */
  readonly exitCode?: number;
  /** Raw process output for debugging; secrets redacted, possibly truncated. */
  readonly processOutput?: ProcessOutputCapture;
}

export interface ProcessOutputCapture {
  readonly stdout: string;
  readonly stderr: string;
  /** True when either stream was cut to its most recent part. */
  readonly truncated: boolean;
}

export interface AgentSuccessResponse<T = unknown> extends AgentResponseBase {
  readonly status: 'succeeded';
  /** Present when the request had an `outputSchema`; validated against it. */
  readonly structuredOutput?: T;
  readonly error?: never;
}

export interface AgentFailureResponse extends AgentResponseBase {
  readonly status: Exclude<AgentExecutionStatus, 'succeeded'>;
  readonly error: AgentErrorInfo;
  readonly structuredOutput?: never;
}

/**
 * Outcome of one agent execution. Failures are values, not exceptions: switch
 * on `status`. `error` is present exactly when the execution did not succeed.
 */
export type AgentResponse<T = unknown> = AgentSuccessResponse<T> | AgentFailureResponse;
