import { readFileSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import type { TokenUsage } from '../../src/core/agent/response.js';
import { attributeSessionUsage, type ModelUsage } from '../../src/core/agent/usage.js';
import { checkCost, PricingConfigSchema, PricingTable } from '../../src/costs/pricing.js';
import { runCostReport } from '../../src/costs/report.js';
import { budgetUsage } from '../../src/orchestration/budget.js';
import type { WorkflowRunState } from '../../src/persistence/run-store.js';
import { ClaudeStreamParser } from '../../src/providers/claude-code/stream.js';
import { planAndImplement, setup } from '../orchestration/fixtures.js';

const FIXTURES = path.join(import.meta.dirname, '..', 'fixtures', 'claude-code');

const sonnet = (n: Partial<ModelUsage> = {}): ModelUsage => ({
  model: 'claude-sonnet-5-5',
  inputTokens: 100,
  outputTokens: 1000,
  cacheReadInputTokens: 50_000,
  cacheCreationInputTokens: 10_000,
  ...n,
});

/** What the Claude adapter reports: session totals plus the same figures as the call's. */
function reported(costUsd: number, models: ModelUsage[], turnTokens = 1_000): TokenUsage {
  const sum = (
    k: 'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens',
  ) => models.reduce((t, m) => t + m[k], 0);
  return {
    inputTokens: sum('inputTokens') + sum('cacheReadInputTokens') + sum('cacheCreationInputTokens'),
    outputTokens: sum('outputTokens'),
    cacheReadInputTokens: sum('cacheReadInputTokens'),
    cacheCreationInputTokens: sum('cacheCreationInputTokens'),
    costUsd,
    models,
    session: { costUsd, models, turnTokens },
  };
}

describe('attributeSessionUsage', () => {
  const first = reported(1, [sonnet()]);
  const resumed = reported(1.5, [
    sonnet({
      inputTokens: 150,
      outputTokens: 1600,
      cacheReadInputTokens: 80_000,
      cacheCreationInputTokens: 12_000,
    }),
    {
      model: 'claude-haiku-5-5',
      inputTokens: 10,
      outputTokens: 5,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      costUsd: 0.001,
    },
  ]);

  it('keeps a first call as reported', () => {
    expect(attributeSessionUsage(first, undefined)).toMatchObject({
      costUsd: 1,
      attribution: 'invocation',
    });
  });

  it('counts only what a resumed call added when the totals carried over', () => {
    const usage = attributeSessionUsage(resumed, first.session);
    expect(usage.costUsd).toBeCloseTo(0.5);
    expect(usage).toMatchObject({
      attribution: 'session-delta',
      outputTokens: 605,
      cacheReadInputTokens: 30_000,
      cacheCreationInputTokens: 2_000,
      inputTokens: 60 + 30_000 + 2_000,
      session: resumed.session, // the raw totals stay, for the next call
    });
    expect(usage.models?.map((m) => m.model)).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5']);
  });

  it('takes totals that started over as they are, never below zero', () => {
    const restarted = reported(
      0.2,
      [sonnet({ outputTokens: 300, cacheReadInputTokens: 9_000 })],
      9_000,
    );
    expect(attributeSessionUsage(restarted, first.session)).toMatchObject({
      costUsd: 0.2,
      attribution: 'session-restarted',
    });
  });

  it('keeps cost from outside the session (e.g. a failed fallback candidate)', () => {
    const withOutside = { ...resumed, costUsd: 1.5 + 0.25 };
    expect(attributeSessionUsage(withOutside, first.session).costUsd).toBeCloseTo(0.75);
  });

  it('passes usage without session totals through', () => {
    const plain: TokenUsage = { inputTokens: 10, outputTokens: 2, costUsd: 0.3 };
    expect(attributeSessionUsage(plain, first.session)).toBe(plain);
  });
});

describe('engine', () => {
  it('does not count a resumed session’s earlier spend again', async () => {
    const { engine, store, runOptions } = setup({
      replies: [
        {
          structuredOutput: { steps: ['a'], risky: false },
          sessionId: 's-1',
          usage: reported(1, [sonnet()]),
        },
        {
          structuredOutput: { changedFiles: ['x.ts'] },
          usage: reported(1.4, [sonnet({ outputTokens: 2000, cacheReadInputTokens: 90_000 })]),
        },
      ],
    });
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result.status).toBe('succeeded');
    const run = await store.get(result.runId);
    const [planAttempt, implementAttempt] = run?.attempts ?? [];
    expect(implementAttempt?.agent?.sessionId).toBe('s-1');
    expect(implementAttempt?.agent?.usage?.attribution).toBe('session-delta');
    // Before the fix: 1 + 1.4 = 2.4.
    expect(budgetUsage(run?.attempts ?? [], 0).costUsd).toBeCloseTo(1.4);
    expect(planAttempt?.agent?.usage?.costUsd).toBe(1);
  });
});

describe('Claude stream usage', () => {
  const lines = (...objects: object[]) => objects.map((o) => JSON.stringify(o));
  const init = (apiKeySource: string) => ({
    type: 'system',
    subtype: 'init',
    session_id: 's',
    model: 'claude-sonnet-5-5',
    apiKeySource,
  });
  const result = (uuid: string, cost: number, outputTokens: number) => ({
    type: 'result',
    subtype: 'success',
    is_error: false,
    uuid,
    session_id: 's',
    total_cost_usd: cost,
    usage: {
      input_tokens: 3,
      output_tokens: 40,
      cache_read_input_tokens: 100,
      cache_creation_input_tokens: 0,
    },
    modelUsage: {
      'claude-sonnet-5-5': {
        inputTokens: 30,
        outputTokens,
        cacheReadInputTokens: 1_000,
        cacheCreationInputTokens: 200,
        costUSD: cost - 0.01,
        contextWindow: 1_000_000,
      },
      'claude-haiku-5-5': { inputTokens: 50, outputTokens: 10, costUSD: 0.01 },
    },
  });

  it('reads per-model usage, session totals and billing; a repeated result is not added', () => {
    const events: unknown[] = [];
    const parser = new ClaudeStreamParser((e) => events.push(e));
    for (const line of lines(
      init('none'),
      result('r1', 0.2, 300),
      result('r1', 0.2, 300),
      result('r2', 0.5, 700),
    ))
      parser.push(line);
    const usage = parser.usage;
    expect(usage).toMatchObject({
      costUsd: 0.5,
      outputTokens: 710,
      inputTokens: 80 + 1_000 + 200,
      cacheReadInputTokens: 1_000,
      cacheCreationInputTokens: 200,
      contextWindowTokens: 1_000_000,
      billing: 'subscription',
      session: { costUsd: 0.5, turnTokens: 143 },
    });
    expect(usage?.models).toEqual([
      {
        model: 'claude-sonnet-5-5',
        inputTokens: 30,
        outputTokens: 700,
        cacheReadInputTokens: 1_000,
        cacheCreationInputTokens: 200,
        costUsd: 0.49,
      },
      {
        model: 'claude-haiku-5-5',
        inputTokens: 50,
        outputTokens: 10,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        costUsd: 0.01,
      },
    ]);
    expect(events.filter((e) => (e as { type: string }).type === 'usage')).toHaveLength(2);
  });

  it('adds up the per-result figures of a call with several results', () => {
    const entry = (output: number, cost: number) => ({
      'claude-sonnet-5-5': {
        inputTokens: 1,
        outputTokens: output,
        cacheReadInputTokens: 10,
        cacheCreationInputTokens: 0,
        costUSD: cost,
      },
    });
    const withSince = (uuid: string, total: number, since: object) => ({
      ...result(uuid, total, 1),
      model_usage_since_last_result: since,
    });
    const parser = new ClaudeStreamParser(() => undefined);
    for (const line of lines(
      init('none'),
      withSince('a', 0.3, entry(100, 0.1)),
      withSince('a', 0.3, entry(100, 0.1)),
      withSince('b', 0.6, entry(50, 0.05)),
    ))
      parser.push(line);
    expect(parser.usage).toMatchObject({
      attribution: 'provider',
      outputTokens: 150,
      session: { costUsd: 0.6 },
    });
    expect(parser.usage?.costUsd).toBeCloseTo(0.15);
  });

  it('marks API-key billing', () => {
    const parser = new ClaudeStreamParser(() => undefined);
    for (const line of lines(init('ANTHROPIC_API_KEY'), result('r', 0.1, 10))) parser.push(line);
    expect(parser.usage?.billing).toBe('api-key');
  });
});

describe('Claude Code 2.1.348, live: a session resumed with --resume', () => {
  // Recorded with two Haiku calls; the second resumed the first's session.
  const parse = (file: string) => {
    const parser = new ClaudeStreamParser(() => undefined);
    for (const line of readFileSync(path.join(FIXTURES, file), 'utf8').split('\n'))
      parser.push(line);
    return parser.usage;
  };
  const first = parse('resume-cost-call1.jsonl');
  const second = parse('resume-cost-call2.jsonl');

  it('reports session totals that include the earlier call', () => {
    expect(first?.session?.costUsd).toBeCloseTo(0.00066899, 8);
    expect(second?.session?.costUsd).toBeCloseTo(0.00066899 + 0.00004902, 8);
  });

  it('gives each call only its own cost and tokens', () => {
    expect(second).toMatchObject({
      attribution: 'provider',
      billing: 'subscription',
      outputTokens: 3,
      cacheReadInputTokens: 3_952,
      cacheCreationInputTokens: 39,
    });
    expect(second?.costUsd).toBeCloseTo(0.00004902, 8);
    // The engine leaves provider-attributed usage alone.
    expect(attributeSessionUsage(second ?? never(), first?.session)).toBe(second);
  });

  it('agrees with the session-total fallback for CLIs without per-result figures', () => {
    const { attribution: _a, ...withoutOwn } = second ?? never();
    const fallback = attributeSessionUsage(
      {
        ...withoutOwn,
        costUsd: second?.session?.costUsd ?? 0,
        models: second?.session?.models ?? [],
      },
      first?.session,
    );
    expect(fallback.attribution).toBe('session-delta');
    expect(fallback.costUsd).toBeCloseTo(0.00004902, 8);
    expect(fallback.outputTokens).toBe(3);
  });

  it('matches list prices exactly once the 1-hour cache writes are known', () => {
    const table = new PricingTable();
    for (const usage of [first, second]) {
      const [model] = usage?.models ?? [];
      const calc = model && table.calculate(model);
      expect(calc?.usd).toBeCloseTo(usage?.costUsd ?? -1, 10);
      expect(calc?.usd1h).toBe(calc?.usd);
    }
  });
});

function never(): never {
  throw new Error('missing usage');
}

describe('pricing', () => {
  const table = new PricingTable();

  it('matches model ids by longest prefix and accepts overrides', () => {
    expect(table.lookup('claude-sonnet-5-5')?.key).toBe('claude-sonnet-5-5');
    expect(table.lookup('claude-sonnet-5-20260101')?.key).toBe('claude-sonnet-5');
    expect(table.lookup('claude-opus-4-7[1m]')?.key).toBe('claude-opus-4-7');
    expect(table.lookup('gpt-5')).toBeUndefined();
    const custom = new PricingTable(
      PricingConfigSchema.parse({
        models: {
          'claude-sonnet-5-5': {
            input: 1,
            output: 1,
            cacheWrite5m: 1,
            cacheWrite1h: 1,
            cacheRead: 1,
          },
        },
      }),
    );
    expect(custom.calculate(sonnet())?.usd).toBeCloseTo(61_100 / 1e6);
  });

  it('calculates from token counts with both cache-write rates', () => {
    // 100×2 + 1000×10 + 50 000×0.10 + 10 000×2.5 (5m) / ×4 (1h), per million
    const cost = table.calculate(sonnet());
    expect(cost?.usd).toBeCloseTo((200 + 10_000 + 5_000 + 25_000) / 1e6);
    expect(cost?.usd1h).toBeCloseTo((200 + 10_000 + 5_000 + 40_000) / 1e6);
  });

  it('flags reported costs outside the calculated range by more than the threshold', () => {
    const calc = { usd: 1, usd1h: 1.3 };
    expect(checkCost(1.2, calc, 0.2)).toMatchObject({
      divergence: 0,
      diverges: false,
      primaryUsd: 1.2,
    });
    expect(checkCost(1.5, calc, 0.2)).toMatchObject({ diverges: false, primaryUsd: 1.5 });
    // Sonnet billed at Opus rates, or a 100x unit mismatch:
    expect(checkCost(2.5, calc, 0.2)).toMatchObject({ diverges: true, primaryUsd: 1 });
    expect(checkCost(0.01, calc, 0.2)).toMatchObject({ diverges: true, primaryUsd: 1 });
    expect(checkCost(undefined, calc, 0.2)).toMatchObject({ primaryUsd: 1, reportedUsd: null });
    expect(checkCost(0.4, undefined, 0.2)).toMatchObject({ primaryUsd: 0.4, calculatedUsd: null });
  });
});

describe('runCostReport', () => {
  const attempt = (
    stepId: string,
    startedAt: string,
    sessionId: string,
    usage: TokenUsage,
  ): WorkflowRunState['attempts'][number] => ({
    stepId,
    kind: 'agent',
    visit: 1,
    attempt: 1,
    status: 'succeeded',
    startedAt,
    finishedAt: startedAt,
    agent: { providerId: 'claude-code', mode: 'write', sessionId, usage },
  });
  const run = (attempts: WorkflowRunState['attempts'], resumes?: string[]): WorkflowRunState => ({
    runId: 'r',
    workflowId: 'w',
    status: 'succeeded',
    input: {},
    outputs: {},
    visits: {},
    stepExecutions: 0,
    sessions: {},
    attempts,
    transitions: [],
    createdAt: 't',
    updatedAt: 't',
    ...(resumes && { resumes: resumes.map((at) => ({ at, fromStatus: 'failed', stepId: 'x' })) }),
  });

  // List-price costs of these token counts, so nothing diverges.
  const fair = (m: ModelUsage) => new PricingTable().calculate(m)?.usd ?? 0;
  const a = sonnet();
  const b = sonnet({ outputTokens: 4_000, cacheReadInputTokens: 0, cacheCreationInputTokens: 0 });
  const usageOf = (m: ModelUsage, billing: TokenUsage['billing'] = 'api-key'): TokenUsage => ({
    ...reported(fair(m), [{ ...m, costUsd: fair(m) }]),
    billing,
  });

  it('separates this execution from the session total and adds up per model', () => {
    const report = runCostReport(
      run(
        [
          attempt('implement', '2026-01-01T00:00:00Z', 's-1', usageOf(a)),
          attempt('correct', '2026-01-02T00:00:00Z', 's-1', {
            ...usageOf(b),
            attribution: 'session-delta',
          }),
        ],
        ['2026-01-02T00:00:00Z'],
      ),
      new PricingTable(),
    );
    expect(report.executions).toBe(2);
    expect(report.run.primaryUsd).toBeCloseTo(fair(b));
    expect(report.total.primaryUsd).toBeCloseTo(fair(a) + fair(b));
    expect(report.total.diverges).toBe(false);
    expect(report.total.models).toHaveLength(1);
    expect(report.total.models[0]?.outputTokens).toBe(5_000);
    expect(report.total.cacheHitRatio).toBeCloseTo(50_000 / (200 + 50_000 + 10_000));
    expect(report.sessions).toEqual([
      expect.objectContaining({
        sessionId: 's-1',
        calls: 2,
        costUsd: expect.closeTo(fair(a) + fair(b)) as number,
      }),
    ]);
    expect(report).toMatchObject({ billing: 'api-key', attributedCalls: 1 });
  });

  it('shows the calculated cost first when the provider’s figure is off', () => {
    const wrong: TokenUsage = {
      ...reported(fair(a) * 5, [{ ...a, costUsd: fair(a) * 5 }]),
      billing: 'subscription',
    };
    const report = runCostReport(run([attempt('implement', 't', 's', wrong)]), new PricingTable());
    expect(report.run).toMatchObject({ diverges: true });
    expect(report.run.primaryUsd).toBeCloseTo(fair(a));
    expect(report.run.reportedUsd).toBeCloseTo(fair(a) * 5);
    expect(report.billing).toBe('subscription');
  });

  it('builds the total from the same per-model checks as the lines', () => {
    const haiku: ModelUsage = {
      model: 'claude-haiku-5-5',
      inputTokens: 10_000,
      outputTokens: 1_000,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    };
    const haikuFair = fair(haiku);
    const usage: TokenUsage = {
      ...reported(fair(a) + 0.4, [
        { ...a, costUsd: fair(a) },
        { ...haiku, costUsd: 0.4 }, // priced far above its list price
      ]),
    };
    const report = runCostReport(run([attempt('implement', 't', 's', usage)]), new PricingTable());
    const lines = Object.fromEntries(report.total.models.map((l) => [l.model, l]));
    expect(lines['claude-haiku-5-5']).toMatchObject({ diverges: true });
    expect(lines['claude-haiku-5-5']?.primaryUsd).toBeCloseTo(haikuFair);
    expect(lines['claude-sonnet-5-5']).toMatchObject({ diverges: false });
    expect(report.total.diverges).toBe(true);
    expect(report.total.primaryUsd).toBeCloseTo(fair(a) + haikuFair);
    expect(report.total.reportedUsd).toBeCloseTo(fair(a) + 0.4);
  });

  it('keeps costs without a per-model breakdown and counts calls without any', () => {
    const report = runCostReport(
      run([
        attempt('a', 't', 's1', { inputTokens: 1, outputTokens: 1, costUsd: 0.3 }),
        attempt('b', 't', 's2', { inputTokens: 1, outputTokens: 1 }),
      ]),
      new PricingTable(),
    );
    expect(report.total).toMatchObject({
      primaryUsd: 0.3,
      reportedUsd: 0.3,
      calculatedUsd: null,
      callsWithoutCost: 1,
    });
    expect(report.billing).toBe('unknown');
  });
});
