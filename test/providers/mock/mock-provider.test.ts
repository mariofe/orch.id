import { describe, expect, it } from 'vitest';

import type { AgentExecutionEvent } from '../../../src/core/agent/events.js';
import { executeAgent } from '../../../src/core/agent/execute.js';
import { MockAgentProvider } from '../../../src/providers/mock/mock-provider.js';

const base = { prompt: 'hi', workingDirectory: process.cwd() };

describe('MockAgentProvider', () => {
  it('supports every capability by default and allows overrides', () => {
    expect(new MockAgentProvider().capabilities).toEqual({
      modelSelection: true,
      sessionResume: true,
      structuredOutput: true,
      writeMode: true,
      streaming: true,
      tokenUsage: true,
      reasoningEfforts: ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    });
    expect(
      new MockAgentProvider({ capabilities: { writeMode: false } }).capabilities.writeMode,
    ).toBe(false);
  });

  it('echoes the prompt when no replies are configured', async () => {
    const response = await executeAgent(new MockAgentProvider(), base);
    expect(response.output).toBe('mock response: hi');
  });

  it('consumes queued replies in order and records calls', async () => {
    const provider = new MockAgentProvider({ replies: [{ output: '1' }, { output: '2' }] });
    expect((await executeAgent(provider, { ...base, prompt: 'a' })).output).toBe('1');
    expect((await executeAgent(provider, { ...base, prompt: 'b' })).output).toBe('2');
    expect(provider.calls.map((c) => [c.index, c.request.prompt])).toEqual([
      [0, 'a'],
      [1, 'b'],
    ]);
  });

  it('fails loudly when the queue is exhausted', async () => {
    const provider = new MockAgentProvider({ replies: [{ output: 'only' }] });
    await executeAgent(provider, base);
    const response = await executeAgent(provider, base);
    expect(response.error).toMatchObject({
      code: 'PROVIDER_FAILURE',
      message: expect.stringContaining('no reply queued for call #1'),
    });
  });

  it('uses the fallback reply when the queue is exhausted', async () => {
    const provider = new MockAgentProvider({ replies: [], fallbackReply: { output: 'fallback' } });
    expect((await executeAgent(provider, base)).output).toBe('fallback');
  });

  it('supports enqueue and reset', async () => {
    const provider = new MockAgentProvider({ replies: [] }).enqueue({ output: 'queued' });
    expect((await executeAgent(provider, base)).output).toBe('queued');
    provider.enqueue({ output: 'dropped' });
    provider.reset();
    expect(provider.calls).toHaveLength(0);
    expect((await executeAgent(provider, base)).status).toBe('failed');
  });

  it('computes replies with a handler', async () => {
    const provider = new MockAgentProvider({
      replies: (request, call) => ({ output: `${request.mode}:${call.index}:${request.prompt}` }),
    });
    expect((await executeAgent(provider, { ...base, mode: 'write' })).output).toBe('write:0:hi');
  });

  it('supports async handlers', async () => {
    const provider = new MockAgentProvider({
      replies: () => Promise.resolve({ output: 'async' }),
    });
    expect((await executeAgent(provider, base)).output).toBe('async');
  });

  describe('session ids', () => {
    it('generates sequential ids for new sessions', async () => {
      const provider = new MockAgentProvider();
      expect((await executeAgent(provider, base)).sessionId).toBe('mock-session-1');
      expect((await executeAgent(provider, base)).sessionId).toBe('mock-session-2');
    });

    it('keeps the requested session id', async () => {
      const provider = new MockAgentProvider();
      expect((await executeAgent(provider, { ...base, sessionId: 'abc' })).sessionId).toBe('abc');
    });

    it('can report an explicit id or none', async () => {
      const provider = new MockAgentProvider({
        replies: [{ sessionId: 'x' }, { sessionId: null }],
      });
      expect((await executeAgent(provider, base)).sessionId).toBe('x');
      expect(await executeAgent(provider, base)).not.toHaveProperty('sessionId');
    });

    it('reports none without session support', async () => {
      const provider = new MockAgentProvider({ capabilities: { sessionResume: false } });
      expect(await executeAgent(provider, base)).not.toHaveProperty('sessionId');
    });
  });

  it('omits usage and events when those capabilities are disabled', async () => {
    const events: AgentExecutionEvent[] = [];
    const provider = new MockAgentProvider({
      capabilities: { streaming: false, tokenUsage: false },
      replies: [{ usage: { inputTokens: 1, outputTokens: 1 } }],
    });
    const response = await executeAgent(provider, base, { onEvent: (e) => events.push(e) });
    expect(response).not.toHaveProperty('usage');
    expect(events.map((e) => e.type)).toEqual(['started', 'completed']);
  });

  it('does not emit a session event when resuming the same session', async () => {
    const events: AgentExecutionEvent[] = [];
    await executeAgent(
      new MockAgentProvider(),
      { ...base, sessionId: 's' },
      { onEvent: (e) => events.push(e) },
    );
    expect(events.some((e) => e.type === 'session')).toBe(false);
  });

  it('honours cancellation during its simulated delay', async () => {
    const controller = new AbortController();
    const provider = new MockAgentProvider({ replies: [{ delayMs: 5_000 }] });
    const pending = executeAgent(provider, { ...base, signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 10);
    const response = await pending;
    expect(response).toMatchObject({ status: 'canceled', sessionId: 'mock-session-1' });
    expect(response.durationMs).toBeLessThan(1_000);
  });

  it('can be used directly without executeAgent', async () => {
    const provider = new MockAgentProvider({ replies: [{ output: 'direct' }] });
    const request = { ...base, mode: 'read-only' as const };
    const response = await provider.run(request, {
      signal: new AbortController().signal,
      emit: () => undefined,
    });
    expect(response).toMatchObject({ providerId: 'mock', status: 'succeeded', output: 'direct' });
  });
});
