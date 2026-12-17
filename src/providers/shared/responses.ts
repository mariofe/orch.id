import { abortErrorInfo, abortStatus } from '../../core/agent/abort.js';
import { AgentExecutionError, type AgentErrorCode } from '../../core/agent/errors.js';
import type {
  AgentFailureResponse,
  AgentResponse,
  ProcessOutputCapture,
  TokenUsage,
} from '../../core/agent/response.js';
import { redactSecrets } from '../../core/redact.js';
import type { ProcessResult } from '../../infrastructure/process/process-runner.js';
import { classifyErrorMessage } from './error-classification.js';
import { captureProcessOutput } from './process-output.js';

/** Fields every adapter response shares. */
export interface ResponseBase {
  readonly providerId: string;
  readonly output: string;
  readonly durationMs: number;
  readonly sessionId?: string;
  readonly usage?: TokenUsage;
  readonly exitCode?: number;
  readonly processOutput: ProcessOutputCapture;
}

export function responseBase(
  providerId: string,
  result: ProcessResult,
  extra: { output?: string; sessionId?: string | undefined; usage?: TokenUsage | undefined },
): ResponseBase {
  return {
    providerId,
    output: extra.output ?? '',
    durationMs: result.durationMs,
    processOutput: captureProcessOutput(result.stdout, result.stderr),
    ...(extra.sessionId !== undefined && { sessionId: extra.sessionId }),
    ...(extra.usage && { usage: extra.usage }),
    ...(result.exitCode !== undefined && { exitCode: result.exitCode }),
  };
}

export function failureResponse(
  base: ResponseBase,
  code: AgentErrorCode,
  message: string,
  options: { retryable?: boolean; details?: Record<string, unknown> } = {},
): AgentFailureResponse {
  return {
    ...base,
    status: 'failed',
    error: new AgentExecutionError(code, redactSecrets(message), options).toInfo(),
  };
}

/** A failed response whose code is inferred from the message / HTTP status. */
export function classifiedFailure(
  base: ResponseBase,
  message: string,
  httpStatus?: number,
  details?: Record<string, unknown>,
): AgentFailureResponse {
  const { code, retryable } = classifyErrorMessage(message, httpStatus);
  return failureResponse(base, code, message, {
    retryable,
    ...(details && { details }),
  });
}

/** True when the run ended because of our own cancellation or timeout. */
export function wasAborted(result: ProcessResult, signal: AbortSignal): boolean {
  return signal.aborted || result.canceled || result.timedOut;
}

export function abortedResponse(base: ResponseBase, signal: AbortSignal): AgentResponse {
  return { ...base, status: abortStatus(signal), error: abortErrorInfo(signal) };
}
