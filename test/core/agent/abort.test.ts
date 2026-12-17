import { describe, expect, it } from 'vitest';

import {
  abortErrorInfo,
  abortStatus,
  isTimeoutAbort,
  linkAbort,
  sleep,
} from '../../../src/core/agent/abort.js';
import { AgentExecutionError } from '../../../src/core/agent/errors.js';

describe('linkAbort', () => {
  it('never aborts without a signal or timeout', async () => {
    const linked = linkAbort(undefined, undefined);
    await sleep(20);
    expect(linked.signal.aborted).toBe(false);
    linked.dispose();
  });

  it('aborts with a TIMEOUT reason after the timeout', async () => {
    const linked = linkAbort(undefined, 10);
    await sleep(40);
    expect(linked.signal.aborted).toBe(true);
    expect(isTimeoutAbort(linked.signal)).toBe(true);
    expect(abortStatus(linked.signal)).toBe('timed-out');
    expect(abortErrorInfo(linked.signal)).toMatchObject({ code: 'TIMEOUT', retryable: true });
  });

  it('follows the caller signal and classifies it as canceled', () => {
    const controller = new AbortController();
    const linked = linkAbort(controller.signal, 10_000);
    controller.abort();
    expect(linked.signal.aborted).toBe(true);
    expect(abortStatus(linked.signal)).toBe('canceled');
    expect(abortErrorInfo(linked.signal).code).toBe('CANCELED');
    linked.dispose();
  });

  it('does not fire after dispose', async () => {
    const linked = linkAbort(undefined, 10);
    linked.dispose();
    await sleep(30);
    expect(linked.signal.aborted).toBe(false);
  });
});

describe('abort classification', () => {
  it('treats a DOMException TimeoutError as a timeout', () => {
    expect(abortStatus(AbortSignal.abort(new DOMException('t', 'TimeoutError')))).toBe('timed-out');
  });

  it('reuses an AgentExecutionError reason', () => {
    const reason = new AgentExecutionError('CANCELED', 'user pressed ctrl-c');
    expect(abortErrorInfo(AbortSignal.abort(reason)).message).toBe('user pressed ctrl-c');
  });
});

describe('sleep', () => {
  it('rejects immediately for an already-aborted signal', async () => {
    const reason = new Error('stop');
    await expect(sleep(10_000, AbortSignal.abort(reason))).rejects.toBe(reason);
  });

  it('rejects when aborted while waiting', async () => {
    const controller = new AbortController();
    const pending = sleep(10_000, controller.signal);
    controller.abort(new Error('later'));
    await expect(pending).rejects.toThrow('later');
  });
});
