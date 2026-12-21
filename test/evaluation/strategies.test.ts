import { describe, expect, it } from 'vitest';

import {
  BUILTIN_STRATEGIES,
  DEFAULT_STRATEGY_IDS,
  resolveStrategy,
  StrategySpecSchema,
  variantFor,
} from '../../src/evaluation/strategies.js';

const defaults = {
  planner: 'alpha',
  implementer: 'beta',
  reviewer: 'alpha',
  corrector: 'beta',
} as const;
const resolve = (id: string, custom: Parameters<typeof resolveStrategy>[1]['custom'] = []) =>
  resolveStrategy(id, { defaults, custom });

describe('strategies', () => {
  it('covers every comparison asked for', () => {
    const ids = BUILTIN_STRATEGIES.map((s) => s.id);
    for (const id of [
      'codex-only',
      'claude-only',
      'single-agent-validated',
      'planner-implementer',
      'implementer-reviewer',
      'full-workflow',
      'single-agent-fresh',
      'context-minimal',
      'context-extended',
    ]) {
      expect(ids).toContain(id);
    }
    expect(DEFAULT_STRATEGY_IDS.every((id) => ids.includes(id))).toBe(true);
  });

  it('resolves stages, providers and roles', () => {
    expect(resolve('codex-only')).toMatchObject({
      stages: { plan: false, review: false, validation: false, approval: false },
      agents: { implementer: 'codex' },
      roles: ['implementer'],
      maxCorrections: 0,
    });
    expect(resolve('single-agent-validated')).toMatchObject({
      agents: { implementer: 'beta', corrector: 'beta' },
      roles: ['implementer', 'corrector'],
      session: 'resume',
      maxCorrections: null,
    });
    expect(resolve('full-workflow')).toMatchObject({
      agents: defaults,
      roles: ['implementer', 'reviewer', 'corrector'],
    });
    expect(resolve('planner-implementer').roles).toEqual(['planner', 'implementer', 'corrector']);
    expect(resolve('implementer-reviewer').roles).toEqual(['implementer', 'reviewer', 'corrector']);
  });

  it('uses the configured providers, not built-in preferences, for multi-agent strategies', () => {
    const other = resolveStrategy('planner-implementer', {
      defaults: { planner: 'x', implementer: 'y', reviewer: 'x', corrector: 'y' },
    });
    expect(other.agents).toMatchObject({ planner: 'x', implementer: 'y', corrector: 'y' });
  });

  it('varies session and context on top of the same workflow', () => {
    expect(resolve('single-agent-fresh')).toMatchObject({
      session: 'fresh',
      stages: { validation: true },
    });
    expect(resolve('context-minimal').context).toMatchObject({
      id: 'minimal',
      repositoryState: false,
    });
    expect(resolve('context-extended').context.maxTokens).toBe(64_000);
  });

  it('notes settings that have no effect', () => {
    expect(resolve('planner-implementer').notes).toEqual([]);
    const mixed = resolve('x', [
      { id: 'x', extends: 'single-agent-validated', agents: { corrector: 'alpha' } },
    ]);
    expect(mixed.notes[0]).toMatch(/session "resume" has no effect/);
  });

  it('extends and overrides custom strategies', () => {
    const custom = [
      {
        id: 'validated-alpha',
        extends: 'single-agent-validated',
        provider: 'alpha',
        models: { implementer: 'big' },
      },
      { id: 'cheap', extends: 'validated-alpha', maxCorrections: 1, context: 'minimal' },
    ];
    expect(resolve('cheap', custom)).toMatchObject({
      agents: { implementer: 'alpha', corrector: 'alpha' },
      models: { implementer: 'big' },
      maxCorrections: 1,
      context: { id: 'minimal' },
    });
    expect(() => resolve('nope')).toThrow(/Unknown strategy "nope"/);
    expect(() =>
      resolve('a', [
        { id: 'a', extends: 'b' },
        { id: 'b', extends: 'a' },
      ]),
    ).toThrow(/cycle/);
    expect(() => resolve('r', [{ id: 'r', stages: { review: true, validation: false } }])).toThrow(
      /a review needs validation/,
    );
    expect(() => resolve('c', [{ id: 'c', context: 'huge' }])).toThrow(/Unknown context strategy/);
  });

  it('refuses specs that try to set anything else', () => {
    expect(StrategySpecSchema.safeParse({ id: 'x', approve: true }).success).toBe(false);
    expect(
      StrategySpecSchema.safeParse({ id: 'x', models: { implementer: '--dangerous' } }).success,
    ).toBe(false);
    expect(StrategySpecSchema.safeParse({ id: 'x', provider: '../bin/sh' }).success).toBe(false);
  });

  it('maps to a workflow variant', () => {
    expect(variantFor(resolve('full-workflow'))).toMatchObject({
      id: 'benchmark-full-workflow',
      plan: false,
      review: true,
      validation: true,
      approval: true,
    });
  });
});
