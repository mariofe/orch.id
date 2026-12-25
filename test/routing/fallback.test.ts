import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { AgentExecutionEvent } from '../../src/core/agent/events.js';
import { executeAgent } from '../../src/core/agent/execute.js';
import { AgentRegistry } from '../../src/core/agent/registry.js';
import { InMemoryRecordStore } from '../../src/persistence/record-store.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { ProviderAvailability } from '../../src/routing/availability.js';
import { RateLimitCooldowns, type Cooldown } from '../../src/routing/cooldowns.js';
import {
  decodeSession,
  encodeSession,
  FallbackAgentProvider,
  fallbackProviderId,
} from '../../src/routing/fallback-provider.js';
import { FALLBACK_SAFE_CODES } from '../../src/routing/config.js';

const cwd = process.cwd();
const rateLimited = {
  error: { code: 'RATE_LIMITED' as const, message: '429 too many requests', retryable: true },
};

function clock(start = '2026-12-18T10:00:00Z') {
  let now = new Date(start).getTime();
  return { now: () => new Date(now), advance: (ms: number) => (now += ms) };
}

function setup(a: MockAgentProvider, b: MockAgentProvider, time = clock()) {
  const agents = new AgentRegistry([a, b]);
  const cooldowns = new RateLimitCooldowns(new InMemoryRecordStore<Cooldown>(), time.now);
  const chain = [
    { providerId: a.id, model: 'model-a' },
    { providerId: b.id, model: null },
  ];
  const provider = new FallbackAgentProvider({
    chain,
    agents,
    fallbackOn: FALLBACK_SAFE_CODES,
    cooldowns,
    cooldownMs: 60_000,
  });
  return { agents, cooldowns, provider, time };
}

describe('FallbackAgentProvider', () => {
  it('switches to the next provider on a rate limit, records a cooldown and says so', async () => {
    const a = new MockAgentProvider({ id: 'alpha', replies: [rateLimited] });
    const b = new MockAgentProvider({
      id: 'beta',
      replies: [
        { output: 'done by beta', sessionId: 's-1', usage: { inputTokens: 10, outputTokens: 5 } },
      ],
    });
    const { provider, cooldowns } = setup(a, b);
    const events: AgentExecutionEvent[] = [];
    const response = await executeAgent(
      provider,
      { prompt: 'do it', workingDirectory: cwd, mode: 'write' },
      { onEvent: (e) => events.push(e) },
    );
    expect(response.status).toBe('succeeded');
    expect(response.output).toBe('done by beta');
    expect(response.sessionId).toBe('beta:s-1');
    expect(a.calls[0]?.request.model).toBe('model-a');
    expect(b.calls[0]?.request.model).toBeUndefined();
    expect(b.calls[0]?.request.mode).toBe('write');
    // The cooldown is for the model that ran out, not the whole provider.
    expect(await cooldowns.active('alpha', 'model-a')).toMatchObject({
      model: 'model-a',
      reason: expect.stringMatching(/rate limited or out of credits/),
    });
    expect(await cooldowns.active('alpha')).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'diagnostic',
        level: 'warn',
        message: expect.stringMatching(
          /alpha \(model-a\) failed with RATE_LIMITED; falling back to beta/,
        ),
      }),
    );
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'text',
        text: 'done by beta',
        actualProviderId: 'beta',
      }),
    );
  });

  it.each(['TIMEOUT', 'PROVIDER_FAILURE', 'INVALID_RESPONSE', 'CANCELED'] as const)(
    'does not fall back after %s (the agent may already have changed things)',
    async (code) => {
      const a = new MockAgentProvider({
        id: 'alpha',
        replies: [{ error: { code, message: 'x', retryable: false } }],
      });
      const b = new MockAgentProvider({ id: 'beta' });
      const { provider } = setup(a, b);
      const response = await executeAgent(provider, {
        prompt: 'p',
        workingDirectory: cwd,
        mode: 'write',
      });
      expect(response.status).not.toBe('succeeded');
      expect(b.calls).toHaveLength(0);
    },
  );

  it('falls back only on the configured codes', async () => {
    const a = new MockAgentProvider({
      id: 'alpha',
      replies: [{ error: { code: 'AUTHENTICATION_FAILED', message: 'login', retryable: false } }],
    });
    const b = new MockAgentProvider({ id: 'beta' });
    const agents = new AgentRegistry([a, b]);
    const provider = new FallbackAgentProvider({
      chain: [
        { providerId: 'alpha', model: null },
        { providerId: 'beta', model: null },
      ],
      agents,
      fallbackOn: ['RATE_LIMITED'],
    });
    const response = await executeAgent(provider, { prompt: 'p', workingDirectory: cwd });
    expect(response.error?.code).toBe('AUTHENTICATION_FAILED');
    expect(b.calls).toHaveLength(0);
  });

  it('returns the last failure when every candidate fails, with their usage summed', async () => {
    const usage = { inputTokens: 3, outputTokens: 1, costUsd: 0.01 };
    const a = new MockAgentProvider({ id: 'alpha', replies: [{ ...rateLimited, usage }] });
    const b = new MockAgentProvider({ id: 'beta', replies: [{ ...rateLimited, usage }] });
    const { provider, cooldowns } = setup(a, b);
    const response = await executeAgent(provider, { prompt: 'p', workingDirectory: cwd });
    expect(response.error?.code).toBe('RATE_LIMITED');
    expect(response.usage).toEqual({
      inputTokens: 6,
      outputTokens: 2,
      costUsd: 0.02,
      contextUsedTokens: 4,
    });
    expect((await cooldowns.list()).map((c) => c.providerId)).toEqual(['alpha', 'beta']);
  });

  it('continues a session only with the provider that owns it, never falling back mid-session', async () => {
    const a = new MockAgentProvider({ id: 'alpha' });
    const b = new MockAgentProvider({ id: 'beta', replies: [rateLimited] });
    const { provider } = setup(a, b);
    const response = await executeAgent(provider, {
      prompt: 'continue',
      workingDirectory: cwd,
      sessionId: encodeSession('beta', 'abc'),
    });
    expect(response.status).toBe('failed');
    expect(b.calls[0]?.request.sessionId).toBe('abc');
    expect(a.calls).toHaveLength(0);
    const foreign = await executeAgent(provider, {
      prompt: 'x',
      workingDirectory: cwd,
      sessionId: 'gamma:1',
    });
    expect(foreign.error?.code).toBe('SESSION_UNAVAILABLE');
    expect(decodeSession('codex:a:b')).toEqual({ providerId: 'codex', sessionId: 'a:b' });
    expect(decodeSession('plain')).toBeUndefined();
  });

  it('switches to another model of the same provider when one runs out of credits', async () => {
    const claude = new MockAgentProvider({
      id: 'claude',
      replies: (request) =>
        request.model === 'opus'
          ? {
              error: {
                code: 'RATE_LIMITED',
                message: 'Credit balance is too low',
                retryable: true,
              },
            }
          : { output: `done by ${request.model ?? '?'}`, sessionId: 's-2' },
    });
    const agents = new AgentRegistry([claude]);
    const cooldowns = new RateLimitCooldowns(new InMemoryRecordStore<Cooldown>());
    const provider = new FallbackAgentProvider({
      chain: [
        { providerId: 'claude', model: 'opus' },
        { providerId: 'claude', model: 'sonnet' },
      ],
      agents,
      fallbackOn: ['RATE_LIMITED'],
      cooldowns,
      cooldownMs: 60_000,
    });
    const first = await executeAgent(provider, { prompt: 'p', workingDirectory: cwd });
    expect(first.output).toBe('done by sonnet');
    expect(claude.calls.map((c) => c.request.model)).toEqual(['opus', 'sonnet']);
    // Later calls, including a continued session, start with the model that has credits.
    const next = await executeAgent(provider, {
      prompt: 'again',
      workingDirectory: cwd,
      ...(first.sessionId !== undefined && { sessionId: first.sessionId }),
    });
    expect(next.status).toBe('succeeded');
    expect(claude.calls.map((c) => c.request.model)).toEqual(['opus', 'sonnet', 'sonnet']);
  });

  it('tries providers that are cooling down last', async () => {
    const a = new MockAgentProvider({ id: 'alpha' });
    const b = new MockAgentProvider({ id: 'beta' });
    const { provider, cooldowns, time } = setup(a, b);
    await cooldowns.record('alpha', 60_000, 'rate limited', 'model-a');
    await executeAgent(provider, { prompt: 'p', workingDirectory: cwd });
    expect([a.calls.length, b.calls.length]).toEqual([0, 1]);
    time.advance(61_000);
    await executeAgent(provider, { prompt: 'p', workingDirectory: cwd });
    expect([a.calls.length, b.calls.length]).toEqual([1, 1]);
  });

  it('advertises only what every candidate supports, and no model selection', async () => {
    const a = new MockAgentProvider({
      id: 'alpha',
      capabilities: { contextWindowTokens: 200_000 },
    });
    const b = new MockAgentProvider({
      id: 'beta',
      capabilities: {
        writeMode: false,
        contextWindowTokens: 100_000,
        reasoningEfforts: ['low', 'high', 'max'],
      },
    });
    const { provider } = setup(a, b);
    expect(provider.capabilities).toMatchObject({
      writeMode: false,
      modelSelection: false,
      contextWindowTokens: 100_000,
      reasoningEfforts: ['low', 'high', 'max'],
    });
    await expect(
      executeAgent(provider, { prompt: 'p', workingDirectory: cwd, effort: 'minimal' }),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(
      (await executeAgent(provider, { prompt: 'p', workingDirectory: cwd, effort: 'high' })).status,
    ).toBe('succeeded');
    expect(a.calls[0]?.request.effort).toBe('high');
    await expect(
      executeAgent(provider, { prompt: 'p', workingDirectory: cwd, mode: 'write' }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
    await expect(
      executeAgent(provider, { prompt: 'p', workingDirectory: cwd, model: 'x' }),
    ).rejects.toMatchObject({
      code: 'UNSUPPORTED_CAPABILITY',
    });
  });

  it('passes structured output through and validates it', async () => {
    const a = new MockAgentProvider({ id: 'alpha', replies: [rateLimited] });
    const b = new MockAgentProvider({ id: 'beta', replies: [{ structuredOutput: { ok: true } }] });
    const { provider } = setup(a, b);
    const response = await executeAgent(provider, {
      prompt: 'p',
      workingDirectory: cwd,
      outputSchema: z.object({ ok: z.boolean() }),
    });
    expect(response.structuredOutput).toEqual({ ok: true });
  });

  it('has a stable id per chain and settings', () => {
    const chain = [
      { providerId: 'a', model: null },
      { providerId: 'b', model: 'm' },
    ];
    expect(fallbackProviderId(chain, ['RATE_LIMITED'])).toBe(
      fallbackProviderId([...chain], ['RATE_LIMITED']),
    );
    expect(fallbackProviderId(chain, ['RATE_LIMITED'])).toMatch(/^fallback-[0-9a-f]{10}$/);
    expect(fallbackProviderId(chain, ['RATE_LIMITED'])).not.toBe(
      fallbackProviderId([...chain].reverse(), ['RATE_LIMITED']),
    );
  });
});

describe('ProviderAvailability', () => {
  const needs = { write: true, structuredOutput: false };

  it('reports why a candidate cannot be used', async () => {
    const time = clock();
    const healthy = new MockAgentProvider({ id: 'healthy', health: { available: true } });
    const broken = new MockAgentProvider({
      id: 'broken',
      health: { available: false, problems: ['not signed in'] },
    });
    const readOnly = new MockAgentProvider({ id: 'reader', capabilities: { writeMode: false } });
    const pinned = new MockAgentProvider({ id: 'pinned', capabilities: { models: ['small'] } });
    const plain = new MockAgentProvider({ id: 'plain' });
    const agents = new AgentRegistry([healthy, broken, readOnly, pinned, plain]);
    const cooldowns = new RateLimitCooldowns(new InMemoryRecordStore<Cooldown>(), time.now);
    await cooldowns.record('plain', 1000, 'rate limited: 429');
    const availability = new ProviderAvailability({ agents, cooldowns, now: time.now });
    const check = (id: string, model: string | null = null, health = true) =>
      availability.check(id, needs, model, { health });

    expect(await check('healthy')).toMatchObject({ status: 'available' });
    expect(await check('broken')).toMatchObject({ status: 'unavailable', reason: 'not signed in' });
    expect(await check('reader')).toMatchObject({ status: 'unsupported', reason: 'no write mode' });
    expect(await check('pinned', 'large')).toMatchObject({
      status: 'unsupported',
      reason: expect.stringMatching(/not one of small/),
    });
    expect(await check('plain')).toMatchObject({
      status: 'cooling-down',
      reason: expect.stringMatching(/rate limited: 429.*until/),
    });
    expect(await check('nope')).toMatchObject({ status: 'unregistered' });
    expect(await check('healthy', null, false)).toMatchObject({
      status: 'unverified',
      reason: 'checks skipped',
    });
    time.advance(2000);
    expect(await check('plain')).toMatchObject({ status: 'unverified', reason: 'no health check' });
  });

  it('caches health checks', async () => {
    const time = clock();
    const provider = new MockAgentProvider({ id: 'p', health: { available: true } });
    const availability = new ProviderAvailability({
      agents: new AgentRegistry([provider]),
      cacheMs: 1000,
      now: time.now,
    });
    await availability.check('p', needs, null, { health: true });
    await availability.check('p', needs, null, { health: true });
    expect(provider.healthChecks).toBe(1);
    time.advance(1500);
    await availability.check('p', needs, null, { health: true });
    expect(provider.healthChecks).toBe(2);
  });
});

describe('RateLimitCooldowns', () => {
  it('keeps the later expiry and forgets expired entries', async () => {
    const time = clock();
    const cooldowns = new RateLimitCooldowns(new InMemoryRecordStore<Cooldown>(), time.now);
    await cooldowns.record('a', 10_000, 'first');
    await cooldowns.record('a', 1_000, 'shorter');
    expect((await cooldowns.active('a'))?.reason).toBe('first');
    await cooldowns.record('b', 0, 'ignored');
    expect(await cooldowns.list()).toHaveLength(1);
    time.advance(10_001);
    expect(await cooldowns.active('a')).toBeUndefined();
    expect(await cooldowns.list()).toEqual([]);
  });
});
