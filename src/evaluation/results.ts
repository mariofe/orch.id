import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { writeFileAtomic } from '../persistence/atomic-file.js';
import { BenchmarkError } from './suite.js';

/*
 * The results file (`results.json` in the output directory) holds everything
 * a report needs: the settings, the environment, the baselines and one record
 * per run. It is rewritten atomically after every run, so an interrupted
 * benchmark keeps its finished runs and can be resumed.
 */

export const RESULTS_FILE = 'results.json';

const CheckOutcomeSchema = z.object({
  id: z.string(),
  source: z.enum(['validation', 'hidden']),
  purpose: z.enum(['validation', 'acceptance', 'regression']),
  passed: z.boolean(),
  status: z.string(),
  exitCode: z.number().nullable(),
  durationMs: z.number(),
});

export const TaskBaselineSchema = z.object({
  taskId: z.string(),
  commit: z.string(),
  checks: z.record(z.string(), CheckOutcomeSchema),
  regressionChecks: z.array(z.string()),
  brokenRegressionChecks: z.array(z.string()),
  criteriaMetAtStart: z.array(z.string()),
  validationPassesAtStart: z.boolean(),
});

const RoleAgentSchema = z.object({ providerId: z.string(), model: z.string().nullable() });

export const JudgeResultSchema = z.object({
  providerId: z.string(),
  status: z.enum(['completed', 'failed']),
  error: z.string().nullable(),
  criteria: z.array(
    z.object({
      id: z.string(),
      verdict: z.enum(['met', 'not-met', 'unclear']),
      rationale: z.string(),
    }),
  ),
  llmCalls: z.number(),
  tokens: z.number().nullable(),
});
export type JudgeResult = z.output<typeof JudgeResultSchema>;

export const RunRecordSchema = z.object({
  key: z.string(),
  taskId: z.string(),
  strategyId: z.string(),
  repetition: z.number().int().min(1),
  /** Position in the (seeded) execution order. */
  order: z.number().int().min(0),
  startedAt: z.string(),
  finishedAt: z.string(),
  /** Invalid runs (harness errors, suspected hidden-test access) are excluded from metrics. */
  valid: z.boolean(),
  excludedReason: z.string().nullable(),
  workflow: z.object({
    status: z.enum(['succeeded', 'failed', 'canceled', 'awaiting-approval', 'not-started']),
    errorCode: z.string().nullable(),
    errorMessage: z.string().nullable(),
    failedStep: z.string().nullable(),
  }),
  evaluation: z
    .object({
      commit: z.string(),
      filesChanged: z.number().int().min(0),
      checks: z.record(z.string(), CheckOutcomeSchema),
      criteria: z.array(
        z.object({
          id: z.string(),
          status: z.enum(['met', 'unmet', 'unchecked']),
          failing: z.array(z.string()),
        }),
      ),
      regressions: z.array(z.string()),
      validationPassed: z.boolean(),
      durationMs: z.number(),
    })
    .nullable(),
  outcome: z
    .object({
      /** The workflow delivered a result and every deterministic check passed. */
      success: z.boolean(),
      /** Success without any correction round. */
      firstPass: z.boolean(),
      criteriaMet: z.number().int().min(0),
      criteriaChecked: z.number().int().min(0),
      regression: z.boolean(),
      /** The workflow succeeded (or reached approval). */
      claimedSuccess: z.boolean(),
      /** Claimed success, but the evaluator's checks failed. */
      falseSuccess: z.boolean(),
      /** The checks pass, but the workflow did not deliver (failed or stopped). */
      missedSuccess: z.boolean(),
    })
    .nullable(),
  usage: z.object({
    durationMs: z.number(),
    activeMs: z.number(),
    llmCalls: z.number().int().min(0),
    callsByRole: z.record(z.string(), z.number().int().min(0)),
    /** Input + output tokens over the calls that reported them; null if none did. */
    tokens: z.number().nullable(),
    /** Calls that reported tokens / all calls. */
    tokenCoverage: z.number().min(0).max(1),
    costUsd: z.number().nullable(),
    corrections: z.number().int().min(0),
    validationRounds: z.number().int().min(0),
    reviewRounds: z.number().int().min(0),
    humanInterventions: z.number().int().min(0),
  }),
  agents: z.record(z.string(), RoleAgentSchema),
  contamination: z.object({ suspected: z.boolean(), evidence: z.array(z.string()) }),
  judge: JudgeResultSchema.nullable(),
});
export type RunRecord = z.output<typeof RunRecordSchema>;

export const ResultsStrategySchema = z.object({
  id: z.string(),
  description: z.string(),
  stages: z.object({
    plan: z.boolean(),
    review: z.boolean(),
    validation: z.boolean(),
    approval: z.boolean(),
  }),
  agents: z.record(z.string(), z.string()),
  models: z.record(z.string(), z.string()),
  maxCorrections: z.number().nullable(),
  session: z.enum(['resume', 'fresh']),
  context: z.object({
    id: z.string(),
    description: z.string(),
    maxTokens: z.number(),
    repositoryState: z.boolean(),
    compaction: z.boolean(),
  }),
  roles: z.array(z.string()),
  notes: z.array(z.string()),
});

export const BenchmarkResultsSchema = z.object({
  schemaVersion: z.literal(1),
  suite: z.object({ id: z.string(), file: z.string(), fingerprint: z.string() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  settings: z.object({
    strategies: z.array(ResultsStrategySchema),
    tasks: z.array(z.string()),
    repetitions: z.number().int().min(1),
    seed: z.number().int(),
    baseline: z.string(),
    judge: z.string().nullable(),
    /** Run keys in execution order. */
    order: z.array(z.string()),
  }),
  environment: z.object({
    harnessVersion: z.string(),
    node: z.string(),
    platform: z.string(),
    providers: z.array(
      z.object({ id: z.string(), version: z.string().nullable(), available: z.boolean() }),
    ),
  }),
  /** Task metadata the report needs (titles, tags, expectations). */
  tasks: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      tags: z.array(z.string()),
      criteria: z.array(z.string()),
      expected: z.record(z.string(), z.number()),
    }),
  ),
  baselines: z.record(z.string(), TaskBaselineSchema),
  runs: z.array(RunRecordSchema),
});
export type BenchmarkResults = z.output<typeof BenchmarkResultsSchema>;

export function runKey(taskId: string, strategyId: string, repetition: number): string {
  return `${taskId}/${strategyId}/${String(repetition)}`;
}

export async function loadResults(directory: string): Promise<BenchmarkResults | undefined> {
  const file = path.join(directory, RESULTS_FILE);
  if (!existsSync(file)) return undefined;
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new BenchmarkError(
      'RESULTS_MISMATCH',
      `${file} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = BenchmarkResultsSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BenchmarkError(
      'RESULTS_MISMATCH',
      `${file} is not a benchmark results file: ${parsed.error.issues
        .slice(0, 3)
        .map((i) => `${i.path.join('.')}: ${i.message}`)
        .join('; ')}`,
    );
  }
  return parsed.data;
}

export async function saveResults(directory: string, results: BenchmarkResults): Promise<void> {
  await writeFileAtomic(
    path.join(directory, RESULTS_FILE),
    `${JSON.stringify(BenchmarkResultsSchema.parse(results), null, 2)}\n`,
  );
}
