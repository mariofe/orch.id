import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { AgentExecutionError } from '../../../src/core/agent/errors.js';
import type { AgentExecutionEvent } from '../../../src/core/agent/events.js';
import { executeAgent } from '../../../src/core/agent/execute.js';
import type { AgentProvider } from '../../../src/core/agent/provider.js';
import type { Logger } from '../../../src/core/logger.js';
import { MockAgentProvider } from '../../../src/providers/mock/mock-provider.js';

const cwd = process.cwd();
const base = { prompt: 'hello', workingDirectory: cwd };

describe('executeAgent', () => {
  describe('success', () => {
    it('returns the provider response', async () => {
      const provider = new MockAgentProvider({
        replies: [{ output: 'done', usage: { inputTokens: 3, outputTokens: 5 }, exitCode: 0 }],
      });
      const response = await executeAgent(provider, base);
      expect(response).toMatchObject({
        providerId: 'mock',
        status: 'succeeded',
        output: 'done',
        sessionId: 'mock-session-1',
        usage: { inputTokens: 3, outputTokens: 5 },
        exitCode: 0,
      });
      expect(response.error).toBeUndefined();
      expect(response.durationMs).toBeGreaterThanOrEqual(0);
    });

    it('passes the validated request (with defaults) to the provider', async () => {
      const provider = new MockAgentProvider();
      await executeAgent(provider, { ...base, model: 'm1', mode: 'write', timeoutMs: 5_000 });
      expect(provider.lastCall?.request).toMatchObject({
        prompt: 'hello',
        workingDirectory: cwd,
        model: 'm1',
        mode: 'write',
        timeoutMs: 5_000,
      });
    });

    it('overrides a wrong providerId from the provider', async () => {
      const provider: AgentProvider = {
        id: 'real',
        displayName: 'Real',
        capabilities: new MockAgentProvider().capabilities,
        run: () =>
          Promise.resolve({ providerId: 'other', status: 'succeeded', output: '', durationMs: 1 }),
      };
      expect((await executeAgent(provider, base)).providerId).toBe('real');
    });
  });

  describe('request validation', () => {
    it('rejects invalid requests with INVALID_REQUEST without calling the provider', async () => {
      const provider = new MockAgentProvider();
      await expect(
        executeAgent(provider, { prompt: '', workingDirectory: 'relative' }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
      expect(provider.calls).toHaveLength(0);
    });

    it('rejects output schemas that cannot be expressed as JSON Schema', async () => {
      const provider = new MockAgentProvider();
      await expect(
        executeAgent(provider, { ...base, outputSchema: z.object({ when: z.date() }) }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    });
  });

  describe('capabilities', () => {
    it.each([
      ['model selection', { modelSelection: false }, { model: 'x' }],
      ['session resume', { sessionResume: false }, { sessionId: 's' }],
      ['structured output', { structuredOutput: false }, { outputSchema: z.string() }],
      ['write mode', { writeMode: false }, { mode: 'write' as const }],
    ])('rejects %s when unsupported', async (_name, capabilities, extra) => {
      const provider = new MockAgentProvider({ capabilities });
      await expect(executeAgent(provider, { ...base, ...extra })).rejects.toMatchObject({
        code: 'UNSUPPORTED_CAPABILITY',
      });
      expect(provider.calls).toHaveLength(0);
    });

    it('rejects models outside an advertised model list', async () => {
      const provider = new MockAgentProvider({ capabilities: { models: ['a', 'b'] } });
      await expect(executeAgent(provider, { ...base, model: 'c' })).rejects.toThrow(
        /available: a, b/,
      );
      await expect(executeAgent(provider, { ...base, model: 'b' })).resolves.toMatchObject({
        status: 'succeeded',
      });
    });

    it('rejects a reasoning effort the provider does not list', async () => {
      const none = new MockAgentProvider({ capabilities: { reasoningEfforts: [] } });
      await expect(executeAgent(none, { ...base, effort: 'high' })).rejects.toThrow(
        /setting the reasoning effort/,
      );
      const some = new MockAgentProvider({ capabilities: { reasoningEfforts: ['low', 'high'] } });
      await expect(executeAgent(some, { ...base, effort: 'max' })).rejects.toThrow(
        /available: low, high/,
      );
      expect(some.calls).toHaveLength(0);
      await executeAgent(some, { ...base, effort: 'high' });
      expect(some.calls[0]?.request.effort).toBe('high');
    });

    it('rejects an effort outside the known levels as an invalid request', async () => {
      const provider = new MockAgentProvider();
      await expect(
        executeAgent(provider, { ...base, effort: 'ultra' as 'max' }),
      ).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    });

    it('allows read-only requests on a provider without write mode', async () => {
      const provider = new MockAgentProvider({ capabilities: { writeMode: false } });
      expect((await executeAgent(provider, base)).status).toBe('succeeded');
    });
  });

  describe('structured output', () => {
    const Plan = z.object({ steps: z.array(z.string()) });

    it('hands the provider a JSON Schema and returns typed, validated output', async () => {
      const provider = new MockAgentProvider({
        replies: [{ output: 'raw', structuredOutput: { steps: ['a', 'b'] } }],
      });
      const response = await executeAgent(provider, { ...base, outputSchema: Plan });

      expect(provider.lastCall?.outputJsonSchema).toMatchObject({
        type: 'object',
        properties: { steps: { type: 'array' } },
      });
      expect(response.status).toBe('succeeded');
      if (response.status === 'succeeded') {
        const steps: string[] | undefined = response.structuredOutput?.steps;
        expect(steps).toEqual(['a', 'b']);
      }
    });

    it('applies schema transforms to the returned value', async () => {
      const provider = new MockAgentProvider({ replies: [{ structuredOutput: { n: '42' } }] });
      const response = await executeAgent(provider, {
        ...base,
        outputSchema: z.object({ n: z.string().transform(Number) }),
      });
      expect(provider.lastCall?.outputJsonSchema).toMatchObject({
        properties: { n: { type: 'string' } },
      });
      expect(response.structuredOutput).toEqual({ n: 42 });
    });

    it('fails with INVALID_OUTPUT when output does not match', async () => {
      const provider = new MockAgentProvider({
        replies: [{ output: 'raw text', structuredOutput: { steps: 'nope' } }],
      });
      const response = await executeAgent(provider, { ...base, outputSchema: Plan });
      expect(response).toMatchObject({
        status: 'failed',
        output: 'raw text',
        error: { code: 'INVALID_OUTPUT' },
      });
      expect(response).not.toHaveProperty('structuredOutput');
    });

    it('fails with INVALID_OUTPUT when structured output is missing', async () => {
      const provider = new MockAgentProvider({ replies: [{ output: 'text only' }] });
      const response = await executeAgent(provider, { ...base, outputSchema: Plan });
      expect(response.error).toMatchObject({
        code: 'INVALID_OUTPUT',
        message: 'Provider returned no structured output',
      });
    });

    it('does not validate failed responses', async () => {
      const provider = new MockAgentProvider({
        replies: [{ error: { code: 'PROVIDER_FAILURE', message: 'x', retryable: false } }],
      });
      const response = await executeAgent(provider, { ...base, outputSchema: Plan });
      expect(response.error?.code).toBe('PROVIDER_FAILURE');
    });
  });

  describe('failures', () => {
    it('turns provider exceptions into failed responses', async () => {
      const provider = new MockAgentProvider({ replies: [{ throws: new Error('crashed') }] });
      const response = await executeAgent(provider, base);
      expect(response).toMatchObject({
        status: 'failed',
        output: '',
        error: { code: 'PROVIDER_FAILURE', message: 'crashed', retryable: false },
      });
    });

    it('keeps the code of thrown AgentExecutionErrors', async () => {
      const provider = new MockAgentProvider({
        replies: [{ throws: new AgentExecutionError('PROVIDER_UNAVAILABLE', 'not installed') }],
      });
      expect((await executeAgent(provider, base)).error?.code).toBe('PROVIDER_UNAVAILABLE');
    });

    it('passes through failed responses from the provider', async () => {
      const provider = new MockAgentProvider({
        replies: [
          {
            output: 'partial',
            exitCode: 2,
            error: { code: 'PROVIDER_FAILURE', message: 'exit 2', retryable: true },
          },
        ],
      });
      expect(await executeAgent(provider, base)).toMatchObject({
        status: 'failed',
        output: 'partial',
        exitCode: 2,
        error: { retryable: true },
      });
    });
  });

  describe('timeouts and cancellation', () => {
    it('times out using request.timeoutMs', async () => {
      const provider = new MockAgentProvider({ replies: [{ delayMs: 5_000 }] });
      const response = await executeAgent(provider, { ...base, timeoutMs: 20 });
      expect(response).toMatchObject({
        status: 'timed-out',
        error: { code: 'TIMEOUT', retryable: true, details: { timeoutMs: 20 } },
      });
    });

    it('falls back to defaultTimeoutMs', async () => {
      const provider = new MockAgentProvider({ replies: [{ delayMs: 5_000 }] });
      const response = await executeAgent(provider, base, { defaultTimeoutMs: 20 });
      expect(response.status).toBe('timed-out');
    });

    it('request.timeoutMs takes precedence over defaultTimeoutMs', async () => {
      const provider = new MockAgentProvider({ replies: [{ delayMs: 30 }] });
      const response = await executeAgent(
        provider,
        { ...base, timeoutMs: 5_000 },
        { defaultTimeoutMs: 1 },
      );
      expect(response.status).toBe('succeeded');
    });

    it('cancels through the request signal', async () => {
      const controller = new AbortController();
      const provider = new MockAgentProvider({ replies: [{ delayMs: 5_000 }] });
      const pending = executeAgent(provider, { ...base, signal: controller.signal });
      setTimeout(() => {
        controller.abort();
      }, 10);
      expect(await pending).toMatchObject({
        status: 'canceled',
        error: { code: 'CANCELED', retryable: false },
      });
    });

    it('does not call the provider if the signal is already aborted', async () => {
      const provider = new MockAgentProvider();
      const response = await executeAgent(provider, { ...base, signal: AbortSignal.abort() });
      expect(response.status).toBe('canceled');
      expect(provider.calls).toHaveLength(0);
    });

    it('treats a rejection after abort as a cancellation, not a failure', async () => {
      const controller = new AbortController();
      const provider = new MockAgentProvider({
        replies: async () => {
          controller.abort();
          return Promise.reject(new Error('killed'));
        },
      });
      const response = await executeAgent(provider, { ...base, signal: controller.signal });
      expect(response.status).toBe('canceled');
    });

    it('reclassifies a provider "canceled" as "timed-out" when the timeout fired', async () => {
      const provider: AgentProvider = {
        id: 'slow',
        displayName: 'Slow',
        capabilities: new MockAgentProvider().capabilities,
        run: (_req, ctx) =>
          new Promise((resolve) => {
            ctx.signal.addEventListener('abort', () => {
              resolve({
                providerId: 'slow',
                status: 'canceled',
                output: 'partial',
                durationMs: 1,
                error: { code: 'CANCELED', message: 'killed', retryable: false },
              });
            });
          }),
      };
      const response = await executeAgent(provider, { ...base, timeoutMs: 10 });
      expect(response).toMatchObject({
        status: 'timed-out',
        output: 'partial',
        error: { code: 'TIMEOUT' },
      });
    });

    it('abandons a provider that ignores the signal after the grace period', async () => {
      const provider = new MockAgentProvider({ replies: [{ delayMs: 5_000, ignoreAbort: true }] });
      const started = Date.now();
      const response = await executeAgent(
        provider,
        { ...base, timeoutMs: 10 },
        { abortGraceMs: 20 },
      );
      expect(response.status).toBe('timed-out');
      expect(Date.now() - started).toBeLessThan(1_000);
    });

    it('prefers the provider response if it finishes within the grace period', async () => {
      const provider = new MockAgentProvider({
        replies: [{ delayMs: 30, ignoreAbort: true, output: 'made it' }],
      });
      const response = await executeAgent(
        provider,
        { ...base, timeoutMs: 5 },
        { abortGraceMs: 1_000 },
      );
      expect(response).toMatchObject({ status: 'succeeded', output: 'made it' });
    });
  });

  describe('events', () => {
    it('emits started, provider events and completed in order, stamped', async () => {
      const events: AgentExecutionEvent[] = [];
      const timestamp = new Date('2026-01-01T00:00:00Z');
      const provider = new MockAgentProvider({
        replies: [
          {
            output: 'answer',
            usage: { inputTokens: 1, outputTokens: 2 },
            events: [{ type: 'tool-call', toolName: 'Read', input: { path: 'a.ts' } }],
          },
        ],
      });

      const response = await executeAgent(
        provider,
        { ...base, model: 'm' },
        { onEvent: (e) => events.push(e), now: () => timestamp },
      );

      expect(events.map((e) => e.type)).toEqual([
        'started',
        'session',
        'tool-call',
        'text',
        'usage',
        'completed',
      ]);
      expect(events[0]).toMatchObject({ type: 'started', mode: 'read-only', model: 'm' });
      expect(events.at(-1)).toMatchObject({ type: 'completed', response });
      for (const event of events) {
        expect(event.providerId).toBe('mock');
        expect(event.timestamp).toBe(timestamp);
      }
    });

    it('emits completed for failures too', async () => {
      const events: AgentExecutionEvent[] = [];
      const provider = new MockAgentProvider({ replies: [{ throws: new Error('x') }] });
      await executeAgent(provider, base, { onEvent: (e) => events.push(e) });
      expect(events.at(-1)).toMatchObject({ type: 'completed', response: { status: 'failed' } });
    });

    it('drops events a provider emits after completion', async () => {
      const events: AgentExecutionEvent[] = [];
      let late: (() => void) | undefined;
      const provider: AgentProvider = {
        id: 'late',
        displayName: 'Late',
        capabilities: new MockAgentProvider().capabilities,
        run: (_req, ctx) => {
          late = () => {
            ctx.emit({ type: 'text', text: 'too late' });
          };
          return Promise.resolve({
            providerId: 'late',
            status: 'succeeded',
            output: '',
            durationMs: 0,
          });
        },
      };
      await executeAgent(provider, base, { onEvent: (e) => events.push(e) });
      late?.();
      expect(events.map((e) => e.type)).toEqual(['started', 'completed']);
    });

    it('isolates listener errors and reports them to the logger', async () => {
      const warn = vi.fn();
      const logger: Logger = { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() };
      const response = await executeAgent(new MockAgentProvider(), base, {
        onEvent: () => {
          throw new Error('listener bug');
        },
        logger,
      });
      expect(response.status).toBe('succeeded');
      expect(warn).toHaveBeenCalledWith('Agent event listener threw', {
        error: 'Error: listener bug',
      });
    });
  });
});
