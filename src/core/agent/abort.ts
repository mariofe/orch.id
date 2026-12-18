import { AgentExecutionError, type AgentErrorInfo } from './errors.js';

/** True when the signal was aborted because of a timeout. */
export function isTimeoutAbort(signal: AbortSignal): boolean {
  const reason: unknown = signal.reason;
  return (
    (reason instanceof AgentExecutionError && reason.code === 'TIMEOUT') ||
    (reason instanceof DOMException && reason.name === 'TimeoutError')
  );
}

/** Classifies an aborted signal as a response status. */
export function abortStatus(signal: AbortSignal): 'timed-out' | 'canceled' {
  return isTimeoutAbort(signal) ? 'timed-out' : 'canceled';
}

/** Error info describing why a signal was aborted. */
export function abortErrorInfo(signal: AbortSignal): AgentErrorInfo {
  const reason: unknown = signal.reason;
  if (reason instanceof AgentExecutionError) return reason.toInfo();
  if (isTimeoutAbort(signal)) {
    return new AgentExecutionError('TIMEOUT', 'Agent execution timed out').toInfo();
  }
  return new AgentExecutionError('CANCELED', 'Agent execution was canceled').toInfo();
}

export interface LinkedAbort {
  readonly signal: AbortSignal;
  /** Clears the timeout timer. Always call when the operation finishes. */
  dispose(): void;
}

/** Combines an optional caller signal with an optional timeout. */
export function linkAbort(
  signal: AbortSignal | undefined,
  timeoutMs: number | undefined,
): LinkedAbort {
  const signals: AbortSignal[] = signal ? [signal] : [];
  let timer: ReturnType<typeof setTimeout> | undefined;

  if (timeoutMs !== undefined) {
    const controller = new AbortController();
    timer = setTimeout(() => {
      controller.abort(
        new AgentExecutionError('TIMEOUT', `Agent execution timed out after ${timeoutMs} ms`, {
          details: { timeoutMs },
        }),
      );
    }, timeoutMs);
    signals.push(controller.signal);
  }

  return {
    signal: AbortSignal.any(signals),
    dispose: () => {
      clearTimeout(timer);
    },
  };
}

/** Resolves after `ms`, or rejects with `signal.reason` if aborted first. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason as Error);
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

type Abortable<T> =
  | { readonly kind: 'value'; readonly value: T }
  | { readonly kind: 'error'; readonly error: unknown }
  | { readonly kind: 'aborted' };

/** Runs developer code, giving up (not waiting) as soon as `signal` aborts. */
export async function runAbortable<T>(
  fn: () => T | Promise<T>,
  signal: AbortSignal,
): Promise<Abortable<T>> {
  if (signal.aborted) return { kind: 'aborted' };
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<Abortable<T>>((resolve) => {
    onAbort = () => {
      resolve({ kind: 'aborted' });
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
  const work = Promise.resolve()
    .then(fn)
    .then(
      (value): Abortable<T> => ({ kind: 'value', value }),
      (error: unknown): Abortable<T> => ({ kind: 'error', error }),
    );
  try {
    return await Promise.race([work, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
  }
}
