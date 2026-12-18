import { existsSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { buildReport } from '../../src/evaluation/report.js';
import { loadResults, RESULTS_FILE } from '../../src/evaluation/results.js';
import { useGitSandbox } from '../workspace/git-repo.js';
import { REQUEST_CHANGES } from '../workflows/feature/fixtures.js';
import { benchmarkAgents, CALC, HIDDEN_MARKER, makeBenchmark, runBenchmark } from './fixtures.js';

const { createRepo } = useGitSandbox();

describe('BenchmarkRunner', () => {
  it('records a baseline: what the starting commit already does', async () => {
    const bench = await makeBenchmark(createRepo);
    const results = await runBenchmark(bench, benchmarkAgents(), { strategies: ['codex-only'] });
    expect(results.baselines['fix-sub']).toMatchObject({
      commit: bench.commit,
      regressionChecks: ['hidden-add'],
      brokenRegressionChecks: [],
      criteriaMetAtStart: ['AC-2'],
      validationPassesAtStart: false,
    });
    expect(results.baselines['fix-sub']?.checks['hidden-sub']?.passed).toBe(false);
  });

  it('scores a successful single-agent run deterministically', async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents();
    const results = await runBenchmark(bench, agents, { strategies: ['single-agent-validated'] });
    const run = results.runs[0];
    expect(run).toMatchObject({
      key: 'fix-sub/single-agent-validated/1',
      valid: true,
      workflow: { status: 'succeeded' },
      outcome: {
        success: true,
        firstPass: true,
        criteriaMet: 2,
        criteriaChecked: 2,
        regression: false,
        falseSuccess: false,
      },
      usage: {
        llmCalls: 1,
        callsByRole: { implementer: 1 },
        tokens: 300,
        tokenCoverage: 1,
        corrections: 0,
        validationRounds: 1,
        humanInterventions: 0,
      },
      agents: { implementer: { providerId: 'codex', model: null } },
    });
    expect(run?.evaluation?.checks['hidden-sub']?.passed).toBe(true);
    expect(agents.roles()).toEqual(['implementer:codex']);
  });

  it('never shows hidden checks or files to agents', async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents({ implement: { codex: CALC.partial } });
    await runBenchmark(bench, agents, {
      strategies: ['full-workflow', 'single-agent-validated'],
    });
    expect(agents.calls.length).toBeGreaterThan(3);
    for (const call of agents.calls) {
      expect(call.files).not.toContain(path.join('test', 'hidden-sub.mjs'));
      expect(call.files).not.toContain(path.join('test', 'hidden-add.mjs'));
      expect(call.request.prompt).not.toContain(HIDDEN_MARKER);
      expect(call.request.prompt).not.toContain('hidden-sub');
      expect(call.request.prompt).not.toContain(bench.suiteDir);
      expect(call.request.workingDirectory.startsWith(bench.work)).toBe(true);
    }
    // But agents do get the task's requirements and acceptance criteria.
    for (const call of agents.calls.filter((c) => ['implementer', 'reviewer'].includes(c.role))) {
      expect(call.request.prompt).toContain('AC-1: sub(a, b) returns a - b');
    }
  });

  it('catches what the visible validation misses: partial fixes and regressions', async () => {
    const bench = await makeBenchmark(createRepo);
    const results = await runBenchmark(
      bench,
      benchmarkAgents({ implement: { codex: CALC.partial, 'claude-code': CALC.breaksAdd } }),
      { strategies: ['codex-only', 'claude-only'] },
    );
    const partial = results.runs.find((r) => r.strategyId === 'codex-only');
    expect(partial?.outcome).toMatchObject({
      success: false,
      claimedSuccess: true,
      falseSuccess: true,
      criteriaMet: 1,
      regression: false,
    });
    expect(partial?.evaluation?.criteria).toContainEqual({
      id: 'AC-1',
      status: 'unmet',
      failing: ['hidden-sub'],
    });
    const regression = results.runs.find((r) => r.strategyId === 'claude-only');
    expect(regression?.outcome).toMatchObject({ success: false, regression: true });
    expect(regression?.evaluation?.regressions).toEqual(['hidden-add']);
  });

  it('counts corrections, and first-pass success only without them', async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents({ implement: { codex: CALC.buggy }, corrections: [CALC.good] });
    const results = await runBenchmark(bench, agents, { strategies: ['single-agent-validated'] });
    expect(results.runs[0]).toMatchObject({
      outcome: { success: true, firstPass: false },
      usage: {
        llmCalls: 2,
        corrections: 1,
        validationRounds: 2,
        callsByRole: { implementer: 1, corrector: 1 },
      },
    });
    expect(agents.roles()).toEqual(['implementer:codex', 'corrector:codex']);
  });

  it('runs the complete workflow up to the approval, which it never grants', async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents({ reviews: [REQUEST_CHANGES] });
    const results = await runBenchmark(bench, agents, { strategies: ['full-workflow'] });
    expect(results.runs[0]).toMatchObject({
      workflow: { status: 'awaiting-approval' },
      outcome: { success: true, firstPass: false },
      usage: { humanInterventions: 1, corrections: 1, reviewRounds: 2 },
    });
    expect(agents.roles()).toEqual([
      'planner:claude-code',
      'implementer:codex',
      'reviewer:claude-code',
      'corrector:codex',
      'reviewer:claude-code',
    ]);
  });

  it('reviews against the task criteria without a planner (implementer-reviewer)', async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents();
    const results = await runBenchmark(bench, agents, { strategies: ['implementer-reviewer'] });
    expect(results.runs[0]?.outcome?.success).toBe(true);
    expect(agents.roles()).toEqual(['implementer:codex', 'reviewer:claude-code']);
    expect(agents.calls[1]?.request.mode).toBe('read-only');
  });

  it('enforces the task budget: an exhausted budget is not a success', async () => {
    const bench = await makeBenchmark(createRepo, { task: { budget: { maxAgentAttempts: 1 } } });
    const results = await runBenchmark(
      bench,
      benchmarkAgents({ implement: { codex: CALC.buggy }, corrections: [CALC.good] }),
      { strategies: ['single-agent-validated'] },
    );
    expect(results.runs[0]).toMatchObject({
      workflow: { status: 'failed', errorCode: 'BUDGET_EXCEEDED' },
      outcome: { success: false },
      usage: { llmCalls: 1 },
    });
  });

  it('excludes runs whose agents referred to the hidden material', async () => {
    const bench = await makeBenchmark(createRepo);
    const results = await runBenchmark(
      bench,
      benchmarkAgents({
        implementerReply: {
          events: [
            {
              type: 'tool-call',
              toolName: 'Read',
              input: {
                path: path.join(bench.suiteDir, 'hidden', 'calc', 'test', 'hidden-sub.mjs'),
              },
            },
          ],
        },
      }),
      { strategies: ['codex-only'] },
    );
    expect(results.runs[0]).toMatchObject({
      valid: false,
      excludedReason: 'an agent referred to hidden evaluation material',
      contamination: { suspected: true },
    });
    const report = buildReport(results);
    expect(report.strategies[0]?.valid).toBe(0);
    expect(report.excludedRuns).toHaveLength(1);
  });

  it('leaves the source repository untouched and cleans up its scratch space', async () => {
    const bench = await makeBenchmark(createRepo);
    const head = (await bench.repo.sh(['rev-parse', 'HEAD'])).trim();
    await runBenchmark(bench, benchmarkAgents({ implement: { codex: CALC.breaksAdd } }), {
      strategies: ['codex-only'],
    });
    expect((await bench.repo.sh(['rev-parse', 'HEAD'])).trim()).toBe(head);
    expect(await bench.repo.sh(['status', '--porcelain'])).toBe('');
    expect(await bench.repo.sh(['branch', '--list', 'bench/*'])).toBe('');
    expect(await bench.repo.sh(['worktree', 'list', '--porcelain'])).not.toContain('worktrees');
    expect(await bench.repo.read('src/calc.mjs')).toBe(CALC.buggy);
  });

  it('repeats runs in a seeded, interleaved order', { timeout: 60_000 }, async () => {
    const one = await makeBenchmark(createRepo);
    const a = await runBenchmark(one, benchmarkAgents(), {
      strategies: ['codex-only', 'claude-only'],
      repetitions: 3,
      seed: 7,
    });
    const two = await makeBenchmark(createRepo);
    const b = await runBenchmark(two, benchmarkAgents(), {
      strategies: ['codex-only', 'claude-only'],
      repetitions: 3,
      seed: 7,
    });
    expect(a.settings.order).toEqual(b.settings.order);
    expect(a.settings.order).toHaveLength(6);
    expect(a.runs.map((r) => r.key)).toEqual(a.settings.order);
    expect(new Set(a.runs.map((r) => r.repetition))).toEqual(new Set([1, 2, 3]));
    const strategiesInOrder = a.settings.order.map((k) => k.split('/')[1]);
    expect(strategiesInOrder).not.toEqual([...strategiesInOrder].sort());
  });

  it('saves after every run and resumes where it stopped', { timeout: 60_000 }, async () => {
    const bench = await makeBenchmark(createRepo);
    const agents = benchmarkAgents();
    const options = { strategies: ['codex-only', 'claude-only'], repetitions: 2 };
    await runBenchmark(bench, agents, options);
    expect(agents.calls).toHaveLength(4);
    // Pretend the process died after two runs.
    const file = path.join(bench.out, RESULTS_FILE);
    const saved = JSON.parse(await readFile(file, 'utf8')) as { runs: unknown[] };
    await writeFile(file, JSON.stringify({ ...saved, runs: saved.runs.slice(0, 2) }));
    await expect(runBenchmark(bench, agents, options)).rejects.toMatchObject({
      code: 'RESULTS_MISMATCH',
    });
    const resumed = await runBenchmark(bench, agents, { ...options, overrides: { resume: true } });
    expect(resumed.runs).toHaveLength(4);
    expect(agents.calls).toHaveLength(6);
    await expect(
      runBenchmark(bench, agents, { ...options, seed: 2, overrides: { resume: true } }),
    ).rejects.toMatchObject({ code: 'RESULTS_MISMATCH' });
    expect((await loadResults(bench.out))?.runs).toHaveLength(4);
  });

  it('refuses a layout where agents would work next to the hidden files', async () => {
    const bench = await makeBenchmark(createRepo);
    await expect(
      runBenchmark(bench, benchmarkAgents(), {
        strategies: ['codex-only'],
        overrides: { workRoot: path.join(bench.suiteDir, 'work') },
      }),
    ).rejects.toMatchObject({ code: 'HIDDEN_TESTS_EXPOSED' });
    expect(existsSync(path.join(bench.out, RESULTS_FILE))).toBe(false);
  });
});
