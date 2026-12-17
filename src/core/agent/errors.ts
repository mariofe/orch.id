import { z } from 'zod';

import { HarnessError } from '../errors.js';

/**
 * Stable error codes for agent execution. Persisted in run records and used by
 * the orchestrator to decide what to do next (retry, abort, ask a human).
 */
export const AgentErrorCodeSchema = z.enum([
  /** The request failed validation. Caller bug; never retry unchanged. */
  'INVALID_REQUEST',
  /** The provider cannot honour part of the request (model, session, schema, write mode). */
  'UNSUPPORTED_CAPABILITY',
  /** The provider's CLI is missing or otherwise unusable. */
  'PROVIDER_UNAVAILABLE',
  /** The CLI is not signed in, or its credentials were rejected or expired. */
  'AUTHENTICATION_FAILED',
  /** Rate, session or usage limit reached. Retryable after a delay. */
  'RATE_LIMITED',
  /** The requested model does not exist or the account cannot use it. */
  'MODEL_UNAVAILABLE',
  /** The provider ran but failed (non-zero exit, crash, agent-side error). */
  'PROVIDER_FAILURE',
  /** The provider's output could not be parsed (unexpected format). */
  'INVALID_RESPONSE',
  /** The agent's structured output did not match the requested schema. */
  'INVALID_OUTPUT',
  'TIMEOUT',
  'CANCELED',
  /** A session cannot be continued (unknown id, or no session id was established). */
  'SESSION_UNAVAILABLE',
  /** A session turn was started while another turn was still running. */
  'SESSION_BUSY',
]);
export type AgentErrorCode = z.infer<typeof AgentErrorCodeSchema>;

/** Serialisable error description carried in failed responses. */
export const AgentErrorInfoSchema = z.object({
  code: AgentErrorCodeSchema,
  message: z.string(),
  /** Whether retrying the same request may reasonably succeed. */
  retryable: z.boolean(),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type AgentErrorInfo = z.infer<typeof AgentErrorInfoSchema>;

const RETRYABLE_BY_DEFAULT: ReadonlySet<AgentErrorCode> = new Set(['TIMEOUT', 'RATE_LIMITED']);

export interface AgentExecutionErrorOptions extends ErrorOptions {
  readonly retryable?: boolean;
  readonly details?: Record<string, unknown>;
}

export class AgentExecutionError extends HarnessError {
  declare readonly code: AgentErrorCode;
  readonly retryable: boolean;
  readonly details: Record<string, unknown> | undefined;

  constructor(code: AgentErrorCode, message: string, options: AgentExecutionErrorOptions = {}) {
    super(code, message, options.cause === undefined ? undefined : { cause: options.cause });
    this.retryable = options.retryable ?? RETRYABLE_BY_DEFAULT.has(code);
    this.details = options.details;
  }

  /** Normalises anything thrown by a provider into an `AgentExecutionError`. */
  static from(
    error: unknown,
    fallbackCode: AgentErrorCode = 'PROVIDER_FAILURE',
  ): AgentExecutionError {
    if (error instanceof AgentExecutionError) return error;
    const message = error instanceof Error ? error.message : String(error);
    return new AgentExecutionError(fallbackCode, message, { cause: error });
  }

  toInfo(): AgentErrorInfo {
    return {
      code: this.code,
      message: this.message,
      retryable: this.retryable,
      ...(this.details && { details: this.details }),
    };
  }
}
