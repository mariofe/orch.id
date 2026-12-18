import { describe, expect, it } from 'vitest';

import { renderMarkdown } from '../../src/evaluation/markdown.js';
import { buildReport, summarize } from '../../src/evaluation/report.js';
import {
  BenchmarkResultsSchema,
  runKey,
  type BenchmarkResults,
  type RunRecord,
} from '../../src/evaluation/results.js';

interface Spec {
  success?: boolean;
  calls?: number;
  ms?: number;
  tokens?: number | null;
  corrections?: number;
  regression?: boolean;
  claimed?: boolean;
  interventions?: number;
  valid?: boolean;
  judge?: 'met' | 'not-met';
}

function run(taskId: string, strategyId: string, repetition: number, spec: Spec = {}): RunRecord {
  const success = spec.success ?? true;
  const claimed = spec.claimed ?? success;
  const checksPass = success || (!claimed && !spec.regression);
  return {
    key: runKey(taskId, strategyId, repetition),
    taskId,
    strategyId,
    repetition,
    order: 0,
    startedAt: '2026-12-18T10:00:00.000Z',
    finishedAt: '2026-12-18T10:01:00.000Z',
    valid: spec.valid ?? true,
    excludedReason: spec.valid === false ? 'harness error: boom' : null,
    workflow: {
      status: claimed ? 'succeeded' : 'failed',
      errorCode: claimed ? null : 'STEP_LIMIT_EXCEEDED',
      errorMessage: null,
      failedStep: null,
    },
    evaluation: {
      commit: 'c',
      filesChanged: 1,
      checks: {},
      criteria: [{ id: 'AC-1', status: success ? 'met' : 'unmet', failing: [] }],
      regressions: spec.regression ? ['r'] : [],
      validationPassed: success,
      durationMs: 10,
    },
    outcome: {
      success,
      firstPass: success && (spec.corrections ?? 0) === 0,
      criteriaMet: success ? 1 : 0,
      criteriaChecked: 1,
      regression: spec.regression ?? false,
      claimedSuccess: claimed,
      falseSuccess: claimed && !success,
      missedSuccess: !claimed && checksPass && !success,
    },
    usage: {
      durationMs: spec.ms ?? 60_000,
      activeMs: spec.ms ?? 60_000,
      llmCalls: spec.calls ?? 1,
      callsByRole: { implementer: spec.calls ?? 1 },
      tokens: spec.tokens === undefined ? 1000 : spec.tokens,
      tokenCoverage: spec.tokens === null ? 0 : 1,
      costUsd: null,
      corrections: spec.corrections ?? 0,
      validationRounds: 1,
      reviewRounds: 0,
      humanInterventions: spec.interventions ?? 0,
    },
    agents: { implementer: { providerId: 'p', model: null } },
    contamination: { suspected: false, evidence: [] },
    judge: spec.judge
      ? {
          providerId: 'j',
          status: 'completed',
          error: null,
          criteria: [{ id: 'AC-1', verdict: spec.judge, rationale: 'x' }],
          llmCalls: 1,
          tokens: 10,
        }
      : null,
  };
}

const strategy = (id: string) => ({
  id,
  description: `${id} strategy`,
  stages: { plan: false, review: false, validation: true, approval: false },
  agents: { implementer: 'p' },
  models: {},
  maxCorrections: null,
  session: 'resume' as const,
  context: {
    id: 'standard',
    description: '',
    maxTokens: 24000,
    repositoryState: true,
    compaction: true,
  },
  roles: ['implementer'],
  notes: [],
});

function results(
  runs: RunRecord[],
  strategies = ['simple', 'heavy'],
  repetitions = 10,
): BenchmarkResults {
  return BenchmarkResultsSchema.parse({
    schemaVersion: 1,
    suite: { id: 'suite', file: '/s.json', fingerprint: 'f'.repeat(64) },
    createdAt: 'x',
    updatedAt: 'x',
    settings: {
      strategies: strategies.map(strategy),
      tasks: ['t1', 't2'],
      repetitions,
      seed: 1,
      baseline: strategies[0],
      judge: null,
      order: runs.map((r) => r.key),
    },
    environment: { harnessVersion: '0', node: 'v24', platform: 'test', providers: [] },
    tasks: [
      {
        id: 't1',
        title: 'Task 1',
        tags: ['small'],
        criteria: ['AC-1'],
        expected: { minCompletionRate: 0.9 },
      },
      { id: 't2', title: 'Task 2', tags: [], criteria: ['AC-1'], expected: {} },
    ],
    baselines: {},
    runs,
  });
}

const many = (task: string, strategyId: string, n: number, spec: (i: number) => Spec) =>
  Array.from({ length: n }, (_, i) => run(task, strategyId, i + 1, spec(i)));

describe('summarize', () => {
  it('computes rates with intervals, cost per success, and excludes invalid runs', () => {
    const s = summarize([
      run('t', 's', 1, { success: true, calls: 2, tokens: 100 }),
      run('t', 's', 2, { success: false, calls: 4, tokens: null, claimed: true }),
      run('t', 's', 3, { success: true, corrections: 1, calls: 3, tokens: 300, interventions: 1 }),
      run('t', 's', 4, { valid: false, calls: 99 }),
    ]);
    expect(s).toMatchObject({
      runs: 4,
      valid: 3,
      excluded: 1,
      completion: { count: 2, n: 3 },
      firstPass: { count: 1, n: 3 },
      falseSuccess: { count: 1, n: 3 },
      llmCalls: { mean: 3, median: 3 },
      tokens: { mean: 200, measuredRuns: 2 },
      corrections: { mean: 1 / 3 },
      humanInterventions: { total: 1 },
      perSuccess: { llmCalls: 4.5, tokens: null },
    });
    expect(s.completion.ci95?.low).toBeGreaterThan(0);
    expect(s.criteriaSatisfaction).toBeCloseTo(2 / 3);
  });

  it('reports the judge separately, with its agreement with the checks', () => {
    const s = summarize([
      run('t', 's', 1, { success: true, judge: 'met' }),
      run('t', 's', 2, { success: false, claimed: true, judge: 'met' }),
    ]);
    expect(s.completion.count).toBe(1);
    expect(s.judge).toEqual({ assessedRuns: 2, criteriaMetRate: 1, agreementWithChecks: 0.5 });
  });
});

describe('buildReport', () => {
  it('says when more orchestration does not pay off', () => {
    const report = buildReport(
      results([
        ...many('t1', 'simple', 10, (i) => ({ success: i < 8, calls: 1, ms: 60_000 })),
        ...many('t1', 'heavy', 10, (i) => ({ success: i < 9, calls: 4, ms: 200_000 })),
      ]),
    );
    const c = report.comparisons[0];
    expect(c).toMatchObject({
      strategyId: 'heavy',
      baselineId: 'simple',
      verdict: 'no-measurable-difference',
    });
    expect(c?.ratios.llmCalls).toBe(4);
    expect(c?.assessment).toMatch(/does not pay off/);
    expect(c?.assessment).toMatch(/4\.00× the LLM calls/);
  });

  it('says when it does, and how much it costs', () => {
    const report = buildReport(
      results([
        ...many('t1', 'simple', 10, (i) => ({ success: i < 2 })),
        ...many('t1', 'heavy', 10, () => ({ success: true, calls: 3 })),
      ]),
    );
    expect(report.comparisons[0]).toMatchObject({ verdict: 'better' });
    expect(report.comparisons[0]?.assessment).toMatch(/Completes more tasks than simple \(\+80 pp/);
  });

  it('gives no verdict on too few runs, and warns', () => {
    const report = buildReport(
      results(
        [
          ...many('t1', 'simple', 2, () => ({ success: false })),
          ...many('t1', 'heavy', 2, () => ({})),
        ],
        ['simple', 'heavy'],
        2,
      ),
    );
    expect(report.comparisons[0]?.verdict).toBe('insufficient-data');
    expect(report.warnings[0]).toMatch(/2 repetition\(s\) per task/);
  });

  it('finds the cheapest strategy among the best per task', () => {
    const report = buildReport(
      results([
        ...many('t1', 'simple', 5, () => ({ calls: 1 })),
        ...many('t1', 'heavy', 5, () => ({ calls: 5 })),
        ...many('t2', 'simple', 5, () => ({ success: false })),
        ...many('t2', 'heavy', 5, () => ({ calls: 5 })),
      ]),
    );
    expect(report.tasks.find((t) => t.taskId === 't1')?.best).toEqual({
      completionRate: 1,
      strategies: ['simple', 'heavy'],
      cheapest: 'simple',
    });
    expect(report.tasks.find((t) => t.taskId === 't2')?.best.cheapest).toBe('heavy');
  });

  it('checks task expectations and can switch the baseline', () => {
    const data = results([
      ...many('t1', 'simple', 5, (i) => ({ success: i < 3 })),
      ...many('t1', 'heavy', 5, () => ({})),
    ]);
    const report = buildReport(data, { baseline: 'heavy' });
    expect(report.expectations).toEqual([
      {
        taskId: 't1',
        strategyId: 'simple',
        metric: 'minCompletionRate',
        expected: 0.9,
        actual: 0.6,
        met: false,
      },
      {
        taskId: 't1',
        strategyId: 'heavy',
        metric: 'minCompletionRate',
        expected: 0.9,
        actual: 1,
        met: true,
      },
    ]);
    expect(report.comparisons[0]?.strategyId).toBe('simple');
    expect(() => buildReport(data, { baseline: 'nope' })).toThrow(/Baseline "nope"/);
  });

  it('renders Markdown with the same numbers', () => {
    const report = buildReport(
      results([
        ...many('t1', 'simple', 5, (i) => ({ success: i < 4 })),
        ...many('t1', 'heavy', 5, () => ({ calls: 3 })),
        run('t1', 'heavy', 6, { valid: false }),
      ]),
      { now: () => new Date('2026-12-18T12:00:00Z') },
    );
    const md = renderMarkdown(report);
    expect(md).toMatch(/^# Benchmark: suite\n\nGenerated 2026-12-18T12:00:00\.000Z/);
    expect(md).toMatch(/\| \*\*simple\*\* \| 5 \| 80% \(38%–96%\) \|/);
    expect(md).toMatch(/\| \*\*heavy\*\* \| 5 \(\+1 excluded\) \| 100% \(57%–100%\) \|/);
    expect(md).toMatch(/- \*\*heavy\*\* \(no measurable difference\): /);
    expect(md).toMatch(/\| t1 _\(small\)_ \| 4\/5 \| \*\*5\/5\*\* \| heavy \|/);
    expect(md).toMatch(/## Excluded runs\n\n- t1\/heavy\/6: harness error: boom/);
    expect(md).not.toMatch(/## LLM judge/);
  });
});
