import { z } from 'zod';

import type { Logger } from '../logger.js';
import { abortErrorInfo, abortStatus, linkAbort } from './abort.js';
import { AgentExecutionError } from './errors.js';
import type {
  AgentExecutionEventListener,
  AgentLifecycleEvent,
  AgentProviderEvent,
} from './events.js';
import type { AgentProvider } from './provider.js';
import { AgentRequestSchema, type AgentRequest, type AgentRequestInput } from './request.js';
import type { AgentFailureResponse, AgentResponse } from './response.js';

export interface ExecuteAgentOptions {
  readonly onEvent?: AgentExecutionEventListener;
  /** Applied when the request has no `timeoutMs`. */
  readonly defaultTimeoutMs?: number;
  /**
   * After an abort, how long to wait for the provider to wind down and return
   * its own (partial) response before giving up on it. Default 2000 ms.
   */
  readonly abortGraceMs?: number;
  readonly now?: () => Date;
  /** Receives errors thrown by `onEvent` listeners (which are otherwise isolated). */
  readonly logger?: Logger;
}

const DEFAULT_ABORT_GRACE_MS = 2_000;

/**
 * Runs one request against a provider. The single entry point the
 * orchestrator should use; it guarantees:
 *
 * - the request is validated (rejects with `INVALID_REQUEST`);
 * - the provider supports everything requested (rejects with `UNSUPPORTED_CAPABILITY`);
 * - timeouts and cancellation are enforced, even if the provider ignores the signal;
 * - every execution outcome, including provider exceptions, resolves as an
 *   `AgentResponse` — it rejects only for problems with the request itself;
 * - structured output is validated against `outputSchema` and typed as `T`.
 */
export async function executeAgent<T = unknown>(
  provider: AgentProvider,
  input: AgentRequestInput<T>,
  options: ExecuteAgentOptions = {},
): Promise<AgentResponse<T>> {
  const request = parseRequest(input);
  assertCapabilities(provider, request);
  const outputJsonSchema = request.outputSchema && toJsonSchema(request.outputSchema);

  const now = options.now ?? (() => new Date());
  let finished = false;
  const emit = (event: AgentProviderEvent | AgentLifecycleEvent): void => {
    if (finished || !options.onEvent) return;
    try {
      options.onEvent({ ...event, providerId: provider.id, timestamp: now() });
    } catch (error) {
      options.logger?.warn('Agent event listener threw', { error: String(error) });
    }
  };

  emit({
    type: 'started',
    mode: request.mode,
    ...(request.model !== undefined && { model: request.model }),
    ...(request.sessionId !== undefined && { sessionId: request.sessionId }),
  });

  const abort = linkAbort(request.signal, request.timeoutMs ?? options.defaultTimeoutMs);
  const startedAt = performance.now();
  // A function, not a property read: TS would otherwise keep the narrowing from
  // the pre-run check across the await, although the signal can abort meanwhile.
  const isAborted = () => abort.signal.aborted;
  const elapsed = () => Math.round(performance.now() - startedAt);
  const aborted = (): AgentFailureResponse => ({
    providerId: provider.id,
    status: abortStatus(abort.signal),
    output: '',
    durationMs: elapsed(),
    error: abortErrorInfo(abort.signal),
  });

  let response: AgentResponse;
  try {
    if (isAborted()) {
      response = aborted();
    } else {
      const outcome = await settleOrAbandon(
        provider.run(request, {
          signal: abort.signal,
          ...(outputJsonSchema && { outputJsonSchema }),
          emit,
        }),
        abort.signal,
        options.abortGraceMs ?? DEFAULT_ABORT_GRACE_MS,
      );
      if (outcome.kind === 'abandoned') {
        response = aborted();
      } else if (outcome.kind === 'rejected') {
        response = isAborted()
          ? aborted()
          : {
              providerId: provider.id,
              status: 'failed',
              output: '',
              durationMs: elapsed(),
              error: AgentExecutionError.from(outcome.error).toInfo(),
            };
      } else {
        response = normalize(outcome.value, provider.id, abort.signal);
      }
    }
  } finally {
    abort.dispose();
  }

  const result = validateStructuredOutput(
    response,
    request.outputSchema as z.ZodType<T> | undefined,
  );
  emit({ type: 'completed', response: result });
  finished = true;
  return result;
}

function parseRequest(input: AgentRequestInput): AgentRequest {
  const parsed = AgentRequestSchema.safeParse(input);
  if (!parsed.success) {
    throw new AgentExecutionError(
      'INVALID_REQUEST',
      `Invalid agent request:\n${z.prettifyError(parsed.error)}`,
      { cause: parsed.error },
    );
  }
  return parsed.data;
}

function assertCapabilities(provider: AgentProvider, request: AgentRequest): void {
  const caps = provider.capabilities;
  const unsupported = (what: string) =>
    new AgentExecutionError(
      'UNSUPPORTED_CAPABILITY',
      `Provider "${provider.id}" does not support ${what}`,
    );

  if (request.model !== undefined) {
    if (!caps.modelSelection) throw unsupported('model selection');
    if (caps.models && !caps.models.includes(request.model)) {
      throw unsupported(`model "${request.model}" (available: ${caps.models.join(', ')})`);
    }
  }
  if (request.sessionId !== undefined && !caps.sessionResume) throw unsupported('session resume');
  if (request.outputSchema !== undefined && !caps.structuredOutput) {
    throw unsupported('structured output');
  }
  if (request.mode === 'write' && !caps.writeMode) throw unsupported('write mode');
}

function toJsonSchema(schema: z.ZodType): Record<string, unknown> {
  try {
    // `input`: the agent produces the value the schema parses, before any transforms.
    return z.toJSONSchema(schema, { io: 'input' });
  } catch (error) {
    throw new AgentExecutionError(
      'INVALID_REQUEST',
      `outputSchema cannot be represented as JSON Schema: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
}

type Outcome<T> =
  { kind: 'resolved'; value: T } | { kind: 'rejected'; error: unknown } | { kind: 'abandoned' };

/**
 * Waits for `promise`. If `signal` aborts first, waits at most `graceMs` more
 * for the provider to finish on its own, then abandons it.
 */
async function settleOrAbandon<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  graceMs: number,
): Promise<Outcome<T>> {
  const settled: Promise<Outcome<T>> = promise.then(
    (value) => ({ kind: 'resolved', value }),
    (error: unknown) => ({ kind: 'rejected', error }),
  );

  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const abandoned = new Promise<Outcome<T>>((resolve) => {
    const startGrace = () => {
      timer = setTimeout(() => {
        resolve({ kind: 'abandoned' });
      }, graceMs);
    };
    if (signal.aborted) startGrace();
    else {
      onAbort = startGrace;
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });

  try {
    return await Promise.race([settled, abandoned]);
  } finally {
    clearTimeout(timer);
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}

/** Enforces invariants providers might get wrong. */
function normalize(
  response: AgentResponse,
  providerId: string,
  signal: AbortSignal,
): AgentResponse {
  const withId = response.providerId === providerId ? response : { ...response, providerId };
  if (withId.status === 'canceled' && signal.aborted && abortStatus(signal) === 'timed-out') {
    return { ...withId, status: 'timed-out', error: abortErrorInfo(signal) };
  }
  return withId;
}

function validateStructuredOutput<T>(
  response: AgentResponse,
  schema: z.ZodType<T> | undefined,
): AgentResponse<T> {
  if (response.status !== 'succeeded') return response;
  if (!schema) return response as AgentResponse<T>;

  const { structuredOutput, ...rest } = response;
  const parsed = schema.safeParse(structuredOutput);
  if (parsed.success) return { ...rest, status: 'succeeded', structuredOutput: parsed.data };

  return {
    ...rest,
    status: 'failed',
    error: new AgentExecutionError(
      'INVALID_OUTPUT',
      structuredOutput === undefined
        ? 'Provider returned no structured output'
        : `Structured output does not match the schema:\n${z.prettifyError(parsed.error)}`,
      { details: { issues: parsed.error.issues } },
    ).toInfo(),
  };
}
