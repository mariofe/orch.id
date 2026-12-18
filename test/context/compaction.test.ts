import { describe, expect, it } from 'vitest';

import {
  CompactionConfigSchema,
  decideCompaction,
  estimateSessionTokens,
} from '../../src/context/compaction.js';
import type { ContextManifest } from '../../src/context/types.js';
import type { StepAttemptRecord } from '../../src/persistence/run-store.js';
import type { ValidationRunReport } from '../../src/validation/runner.js';
import {
  buildCompactionSummary,
  renderCompactionSummary,
  summarizeFindings,
} from '../../src/workflows/feature/compaction.js';
import { PLAN, REQUEST_CHANGES } from '../workflows/feature/fixtures.js';

const config = (input: object = {}) => CompactionConfigSchema.parse(input);
const resumable = { sessionResume: true };

describe('decideCompaction', () => {
  it('uses the configured context window of the provider', () => {
    const c = config({ contextWindows: { codex: 200_000 }, triggerRatio: 0.5 });
    expect(
      decideCompaction({
        providerId: 'codex',
        capabilities: resumable,
        sessionTokens: 99_999,
        config: c,
      }),
    ).toEqual({
      compact: false,
      sessionTokens: 99_999,
      limit: 100_000,
    });
    expect(
      decideCompaction({
        providerId: 'codex',
        capabilities: resumable,
        sessionTokens: 100_000,
        config: c,
      }),
    ).toMatchObject({
      compact: true,
      limit: 100_000,
      reason: expect.stringMatching(/200000-token context window of codex/),
    });
  });

  it('prefers the configured window over what the adapter reports', () => {
    const c = config({ contextWindows: { codex: 10_000 } });
    const capabilities = { sessionResume: true, contextWindowTokens: 1_000_000 };
    expect(
      decideCompaction({ providerId: 'codex', capabilities, sessionTokens: 7000, config: c })
        .compact,
    ).toBe(true);
    expect(
      decideCompaction({ providerId: 'other', capabilities, sessionTokens: 7000, config: c }),
    ).toMatchObject({ compact: false, limit: 600_000 });
  });

  it('falls back to maxSessionTokens when no window is known', () => {
    const c = config({ maxSessionTokens: 5000 });
    expect(
      decideCompaction({ providerId: 'x', capabilities: resumable, sessionTokens: 4999, config: c })
        .compact,
    ).toBe(false);
    expect(
      decideCompaction({
        providerId: 'x',
        capabilities: resumable,
        sessionTokens: 5000,
        config: c,
      }),
    ).toMatchObject({
      compact: true,
      reason: expect.stringMatching(/maxSessionTokens/),
    });
  });

  it('always starts fresh on providers that cannot resume sessions, even when disabled', () => {
    const decision = decideCompaction({
      providerId: 'x',
      capabilities: { sessionResume: false },
      sessionTokens: 0,
      config: config({ enabled: false }),
    });
    expect(decision).toMatchObject({ compact: true, reason: 'x cannot resume sessions' });
  });

  it('never compacts when disabled', () => {
    expect(
      decideCompaction({
        providerId: 'x',
        capabilities: resumable,
        sessionTokens: 10 ** 9,
        config: config({ enabled: false }),
      }).compact,
    ).toBe(false);
  });
});

describe('estimateSessionTokens', () => {
  const manifest = (mode: 'fresh' | 'continue', usedTokens: number) =>
    ({ session: { mode }, budget: { usedTokens } }) as unknown as ContextManifest;
  const attempt = (
    stepId: string,
    providerId: string,
    extra: {
      mode?: 'fresh' | 'continue';
      prompt?: number;
      output?: number;
      input?: number;
      cached?: number;
    } = {},
  ): StepAttemptRecord => ({
    stepId,
    kind: 'agent',
    visit: 1,
    attempt: 1,
    status: 'succeeded',
    startedAt: '',
    finishedAt: '',
    agent: {
      providerId,
      mode: 'write',
      sessionId: 's',
      ...(extra.input !== undefined && {
        usage: {
          inputTokens: extra.input,
          outputTokens: extra.output ?? 0,
          ...(extra.cached !== undefined && { cacheReadInputTokens: extra.cached }),
        },
      }),
    },
    ...(extra.mode && { context: manifest(extra.mode, extra.prompt ?? 0) }),
  });
  const lineage = { steps: ['implement', 'correct'], providerId: 'codex' };

  it('sums prompts and outputs since the session last started fresh', () => {
    const attempts = [
      attempt('plan', 'claude-code', { mode: 'fresh', prompt: 10_000 }),
      attempt('implement', 'codex', { mode: 'fresh', prompt: 3000, input: 1, output: 500 }),
      attempt('validate', 'codex'),
      attempt('correct', 'codex', { mode: 'continue', prompt: 1000, input: 1, output: 200 }),
    ];
    expect(estimateSessionTokens(attempts, lineage)).toEqual({ tokens: 4700, turns: 2 });
  });

  it('uses reported input (including cache reads) when it is larger', () => {
    const attempts = [
      attempt('implement', 'codex', { mode: 'fresh', prompt: 3000, input: 20_000, cached: 30_000 }),
      attempt('correct', 'codex', { mode: 'continue', prompt: 1000, input: 1000 }),
    ];
    expect(estimateSessionTokens(attempts, lineage).tokens).toBe(50_000);
  });

  it('starts counting again after a compaction (fresh correction)', () => {
    const attempts = [
      attempt('implement', 'codex', { mode: 'fresh', prompt: 90_000 }),
      attempt('correct', 'codex', { mode: 'fresh', prompt: 2000 }),
      attempt('correct', 'codex', { mode: 'continue', prompt: 1000 }),
    ];
    expect(estimateSessionTokens(attempts, lineage)).toEqual({ tokens: 3000, turns: 2 });
  });

  it('ignores other providers and steps', () => {
    const attempts = [attempt('implement', 'claude-code', { mode: 'fresh', prompt: 9000 })];
    expect(estimateSessionTokens(attempts, lineage)).toEqual({ tokens: 0, turns: 0 });
  });
});

describe('compaction summary', () => {
  const failing: ValidationRunReport = {
    passed: false,
    canceled: false,
    results: [
      {
        id: 'unit',
        kind: 'unit-test',
        command: 'node test.mjs',
        argv: ['node', 'test.mjs'],
        cwd: '.',
        exitCode: 1,
        durationMs: 5,
        status: 'failed',
        passed: false,
        output: 'lots of noise '.repeat(500),
        outputTruncated: true,
        outputLines: 900,
        diagnostics: [
          { file: 'src/greet.mjs', line: 2, severity: 'error', message: 'expected comma' },
        ],
        logPath: '/logs/unit.log',
      },
    ],
    summary: { passed: 0, failed: 1, skipped: 0 },
    durationMs: 5,
    cwd: '/w',
    logDirectory: '/logs',
    plan: { source: 'code', authorization: 'code', fingerprint: 'f' },
  };

  it('keeps decisions, state, unresolved issues, files and failed approaches, but no raw output', () => {
    const summary = buildCompactionSummary({
      plan: PLAN,
      validation: failing,
      correctionsUsed: 2,
      correction: {
        attempt: 3,
        maxAttempts: 3,
        source: 'validation',
        feedback: 'full feedback',
        rounds: [
          {
            attempt: 1,
            after: 'implementation',
            source: 'review',
            summary: 'review requested changes: missing tests',
          },
          {
            attempt: 2,
            after: 'correction 1',
            source: 'validation',
            summary: 'validation failed: unit',
          },
          {
            attempt: 3,
            after: 'correction 2',
            source: 'validation',
            summary: summarizeFindings('validation', { report: failing }),
          },
        ],
      },
    });
    expect(summary.decisions[0]).toBe(`Approach: ${PLAN.approach}`);
    expect(summary.implementationState).toEqual(
      expect.arrayContaining(['Latest validation failed: unit failed', 'Corrections used: 2 of 3']),
    );
    expect(summary.unresolvedIssues).toEqual(
      expect.arrayContaining([expect.stringContaining('unit: src/greet.mjs:2 expected comma')]),
    );
    expect(summary.fileReferences).toContain('src/greet.mjs');
    expect(summary.failedApproaches).toEqual([
      'Round 1 (code after implementation): review requested changes: missing tests',
      'Round 2 (code after correction 1): validation failed: unit',
    ]);
    const text = renderCompactionSummary(summary);
    expect(text).not.toContain('lots of noise');
    expect(text).not.toContain('full feedback');
  });

  it('has no place for requirements or acceptance criteria', () => {
    const summary = buildCompactionSummary({
      plan: PLAN,
      review: REQUEST_CHANGES,
      correctionsUsed: 0,
    });
    expect(Object.keys(summary).sort()).toEqual([
      'decisions',
      'failedApproaches',
      'fileReferences',
      'implementationState',
      'unresolvedIssues',
    ]);
    const text = renderCompactionSummary(summary);
    expect(text).toMatch(/requirements and acceptance criteria are given separately/);
    for (const criterion of PLAN.acceptanceCriteria)
      expect(text).not.toContain(criterion.description);
  });

  it('summarizes findings briefly', () => {
    expect(summarizeFindings('validation', { report: failing })).toBe(
      'validation failed: unit (unit-test) failed, exit 1: src/greet.mjs:2 expected comma',
    );
    expect(summarizeFindings('review', { review: REQUEST_CHANGES })).toMatch(
      /^review requested changes: \[major\]/,
    );
  });
});
