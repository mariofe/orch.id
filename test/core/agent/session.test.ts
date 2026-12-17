import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { createAgentSession } from '../../../src/core/agent/session.js';
import { MockAgentProvider } from '../../../src/providers/mock/mock-provider.js';

const defaults = { workingDirectory: process.cwd(), mode: 'write' as const, model: 'm' };

describe('createAgentSession', () => {
  it('requires session support', () => {
    const provider = new MockAgentProvider({ capabilities: { sessionResume: false } });
    expect(() => createAgentSession(provider, defaults)).toThrow(
      expect.objectContaining({ code: 'UNSUPPORTED_CAPABILITY' }),
    );
  });

  it('continues the conversation with the session id from the first turn', async () => {
    const provider = new MockAgentProvider();
    const session = createAgentSession(provider, defaults);
    expect(session.id).toBeUndefined();

    await session.send('first');
    expect(session.id).toBe('mock-session-1');
    await session.send('second');

    expect(provider.calls.map((c) => c.request.sessionId)).toEqual([undefined, 'mock-session-1']);
    expect(provider.calls[1]?.request).toMatchObject({
      prompt: 'second',
      mode: 'write',
      model: 'm',
    });
    expect(session.turnCount).toBe(2);
    expect(session.providerId).toBe('mock');
  });

  it('adopts a new session id if the provider forks the session', async () => {
    const provider = new MockAgentProvider({ replies: [{}, { sessionId: 'forked' }, {}] });
    const session = createAgentSession(provider, defaults);
    await session.send('a');
    await session.send('b');
    await session.send('c');
    expect(provider.lastCall?.request.sessionId).toBe('forked');
  });

  it('resumes an existing session', async () => {
    const provider = new MockAgentProvider();
    const session = createAgentSession(provider, defaults, { sessionId: 'existing' });
    await session.send('again');
    expect(provider.lastCall?.request.sessionId).toBe('existing');
  });

  it('refuses concurrent turns', async () => {
    const provider = new MockAgentProvider({ fallbackReply: { delayMs: 20 } });
    const session = createAgentSession(provider, defaults);
    const first = session.send('one');
    expect(session.busy).toBe(true);
    await expect(session.send('two')).rejects.toMatchObject({ code: 'SESSION_BUSY' });
    await first;
    expect(session.busy).toBe(false);
  });

  it('refuses to continue when a successful turn returned no session id', async () => {
    const provider = new MockAgentProvider({ replies: [{ sessionId: null }] });
    const session = createAgentSession(provider, defaults);
    await session.send('one');
    await expect(session.send('two')).rejects.toMatchObject({ code: 'SESSION_UNAVAILABLE' });
  });

  it('allows retrying after a failed first turn that established nothing', async () => {
    const provider = new MockAgentProvider({
      replies: [{ throws: new Error('flaky') }, { output: 'ok' }],
    });
    const session = createAgentSession(provider, defaults);
    expect((await session.send('one')).status).toBe('failed');
    expect((await session.send('one again')).status).toBe('succeeded');
    expect(session.id).toBe('mock-session-1');
  });

  it('releases the busy flag when a turn rejects', async () => {
    const session = createAgentSession(new MockAgentProvider(), defaults);
    await expect(session.send('   ')).rejects.toMatchObject({ code: 'INVALID_REQUEST' });
    expect(session.busy).toBe(false);
  });

  it('supports per-turn structured output', async () => {
    const provider = new MockAgentProvider({ replies: [{ structuredOutput: { ok: true } }] });
    const session = createAgentSession(provider, defaults);
    const response = await session.send('check', { outputSchema: z.object({ ok: z.boolean() }) });
    expect(response.structuredOutput?.ok).toBe(true);
  });
});
