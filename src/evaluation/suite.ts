import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { HarnessError } from '../core/errors.js';
import { RunBudgetSchema } from '../orchestration/budget.js';
import { ValidationCommandSchema } from '../validation/commands.js';
import { ACCEPTANCE_CRITERION_ID } from '../workflows/feature/schemas.js';
import { StrategySpecSchema } from './strategies.js';

/*
 * A benchmark suite is a JSON file written by the person running the
 * benchmark. Paths in it are relative to the file. Hidden checks and their
 * files are used only by the evaluator, after every agent of a run has exited.
 */

export class BenchmarkError extends HarnessError {
  // Narrows the code to this module's codes.
  // eslint-disable-next-line @typescript-eslint/no-useless-constructor
  constructor(
    code:
      | 'INVALID_SUITE'
      | 'SUITE_NOT_FOUND'
      | 'HIDDEN_TESTS_EXPOSED'
      | 'SNAPSHOT_FAILED'
      | 'RESULTS_MISMATCH'
      | 'UNKNOWN_STRATEGY',
    message: string,
  ) {
    super(code, message);
  }
}

const Id = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'must be lowercase kebab-case');

/** A command the evaluator runs. Same shape and limits as validation commands. */
export const HiddenCheckSchema = ValidationCommandSchema.extend({
  /**
   * `acceptance`: shows (part of) the task is done; expected to fail at the
   * starting commit. `regression`: existing behaviour; must pass at the
   * starting commit, and a failure afterwards is a regression.
   */
  purpose: z.enum(['acceptance', 'regression']),
});
export type HiddenCheck = z.output<typeof HiddenCheckSchema>;

export const BenchmarkCriterionSchema = z.strictObject({
  id: z.string().regex(ACCEPTANCE_CRITERION_ID, 'must look like AC-1'),
  description: z.string().trim().min(1).max(1000),
  /** Shown to agents as how it will be verified. Must not reveal hidden tests. */
  verification: z.string().trim().min(1).max(1000).default('Verified by automated checks.'),
  /**
   * Ids of validation commands or hidden checks that must all pass for the
   * criterion to be met. Without any, the criterion is "unchecked": only an
   * optional LLM judge can assess it, and that never counts as success.
   */
  checks: z.array(Id).default([]),
});

export const ExpectedMetricsSchema = z.strictObject({
  minCompletionRate: z.number().min(0).max(1).optional(),
  minFirstPassRate: z.number().min(0).max(1).optional(),
  minCriteriaSatisfaction: z.number().min(0).max(1).optional(),
  maxRegressionRate: z.number().min(0).max(1).optional(),
  maxMedianDurationMs: z.number().int().positive().optional(),
  maxMeanLlmCalls: z.number().positive().optional(),
  maxMeanTokens: z.number().positive().optional(),
  maxMeanCorrections: z.number().min(0).optional(),
});
export type ExpectedMetrics = z.output<typeof ExpectedMetricsSchema>;

export const BenchmarkTaskSchema = z
  .strictObject({
    id: Id,
    title: z.string().trim().min(1).max(120),
    tags: z.array(z.string().min(1).max(40)).max(20).default([]),
    /** A local Git repository (path relative to the suite file). Never a URL. */
    repository: z
      .string()
      .min(1)
      .refine((p) => !/^[a-z][a-z0-9+.-]*:\/\//i.test(p) && !/^[^/\\]+@[^/\\]+:/.test(p), {
        error: 'must be a local path, not a URL: benchmarks never fetch from remotes',
      }),
    /** The starting commit. A full or abbreviated SHA, so the snapshot is reproducible. */
    commit: z.string().regex(/^[0-9a-f]{7,40}$/, 'must be a commit SHA (7 to 40 hex digits)'),
    requirements: z.string().trim().min(1).max(20_000),
    acceptanceCriteria: z.array(BenchmarkCriterionSchema).min(1).max(20),
    /** Visible validation: given to workflows that validate, and re-run by the evaluator. */
    validation: z.strictObject({
      commands: z.array(ValidationCommandSchema).min(1),
      failFast: z.boolean().default(false),
    }),
    hidden: z
      .strictObject({
        /** Directory (relative to the suite file) copied over the evaluation checkout. */
        files: z.string().min(1).optional(),
        checks: z.array(HiddenCheckSchema).default([]),
      })
      .prefault({}),
    budget: RunBudgetSchema.optional(),
    maxCorrections: z.number().int().min(0).max(10).optional(),
    expected: ExpectedMetricsSchema.default({}),
  })
  .superRefine((task, ctx) => {
    const ids = new Set<string>();
    for (const [list, commands] of [
      ['validation', task.validation.commands],
      ['hidden', task.hidden.checks],
    ] as const) {
      commands.forEach((c, i) => {
        if (ids.has(c.id)) {
          ctx.addIssue({
            code: 'custom',
            path: [list, list === 'validation' ? 'commands' : 'checks', i, 'id'],
            message: `duplicate check id "${c.id}"`,
          });
        }
        ids.add(c.id);
      });
    }
    const criteria = new Set<string>();
    task.acceptanceCriteria.forEach((criterion, i) => {
      if (criteria.has(criterion.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['acceptanceCriteria', i, 'id'],
          message: `duplicate criterion "${criterion.id}"`,
        });
      }
      criteria.add(criterion.id);
      for (const check of criterion.checks) {
        if (!ids.has(check)) {
          ctx.addIssue({
            code: 'custom',
            path: ['acceptanceCriteria', i, 'checks'],
            message: `unknown check "${check}"`,
          });
        }
      }
    });
  });
export type BenchmarkTask = z.output<typeof BenchmarkTaskSchema>;

export const BenchmarkSuiteSchema = z
  .strictObject({
    id: Id,
    description: z.string().max(2000).optional(),
    /** Strategies defined by this suite (in addition to the built-in ones). */
    strategies: z.array(StrategySpecSchema).default([]),
    /** Strategies run when none are chosen on the command line. */
    defaultStrategies: z.array(Id).min(1).optional(),
    /** Strategy the others are compared against. Default: the first one run. */
    baseline: Id.optional(),
    defaults: z
      .strictObject({
        budget: RunBudgetSchema.optional(),
        maxCorrections: z.number().int().min(0).max(10).optional(),
        repetitions: z.number().int().min(1).max(100).optional(),
      })
      .prefault({}),
    tasks: z.array(BenchmarkTaskSchema).min(1).max(500),
  })
  .superRefine((suite, ctx) => {
    const seen = new Set<string>();
    suite.tasks.forEach((t, i) => {
      if (seen.has(t.id))
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', i, 'id'],
          message: `duplicate task "${t.id}"`,
        });
      seen.add(t.id);
    });
  });
export type BenchmarkSuite = z.output<typeof BenchmarkSuiteSchema>;

export interface ResolvedTask {
  readonly task: BenchmarkTask;
  /** Absolute, real path of the source repository. */
  readonly repository: string;
  /** Absolute, real path of the hidden files directory, if any. */
  readonly hiddenFiles: string | null;
}

export interface LoadedSuite {
  readonly file: string;
  /** Real path of the directory holding the suite file. */
  readonly directory: string;
  readonly suite: BenchmarkSuite;
  readonly tasks: readonly ResolvedTask[];
  /** sha256 of the canonical suite plus every hidden file's path and content. */
  readonly fingerprint: string;
}

/** Reads, validates and resolves a suite file. Runs nothing. */
export async function loadBenchmarkSuite(file: string): Promise<LoadedSuite> {
  const absolute = path.resolve(file);
  if (!existsSync(absolute)) {
    throw new BenchmarkError('SUITE_NOT_FOUND', `No benchmark suite at ${absolute}`);
  }
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(absolute, 'utf8'));
  } catch (error) {
    throw new BenchmarkError(
      'INVALID_SUITE',
      `${absolute} is not valid JSON: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const parsed = BenchmarkSuiteSchema.safeParse(raw);
  if (!parsed.success) {
    throw new BenchmarkError(
      'INVALID_SUITE',
      `${absolute}: ${parsed.error.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ')}`,
    );
  }
  const directory = await realpath(path.dirname(absolute));
  const tasks: ResolvedTask[] = [];
  const hash = createHash('sha256');
  hash.update(canonicalJson(parsed.data));
  for (const task of parsed.data.tasks) {
    const repository = await existingDirectory(
      path.resolve(directory, task.repository),
      `task ${task.id}: repository`,
    );
    let hiddenFiles: string | null = null;
    if (task.hidden.files !== undefined) {
      hiddenFiles = await existingDirectory(
        path.resolve(directory, task.hidden.files),
        `task ${task.id}: hidden.files`,
      );
      if (isInside(hiddenFiles, repository)) {
        throw new BenchmarkError(
          'HIDDEN_TESTS_EXPOSED',
          `task ${task.id}: hidden files (${hiddenFiles}) are inside the task repository; keep them outside it`,
        );
      }
      for (const [relative, content] of await readTree(hiddenFiles)) {
        hash.update(`\0${task.id}\0${relative}\0`);
        hash.update(content);
      }
    }
    tasks.push({ task, repository, hiddenFiles });
  }
  return {
    file: absolute,
    directory,
    suite: parsed.data,
    tasks,
    fingerprint: hash.digest('hex'),
  };
}

/** Every regular file under `root`, as [relative path, content], sorted. Symlinks are refused. */
export async function readTree(root: string): Promise<[string, Buffer][]> {
  const files: [string, Buffer][] = [];
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) {
        throw new BenchmarkError(
          'INVALID_SUITE',
          `Hidden files must not contain symlinks: ${full}`,
        );
      }
      if (entry.isDirectory()) await walk(full);
      else if (entry.isFile()) {
        files.push([path.relative(root, full).split(path.sep).join('/'), await readFile(full)]);
      }
    }
  };
  await walk(root);
  return files;
}

export function isInside(child: string, parent: string): boolean {
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

async function existingDirectory(candidate: string, label: string): Promise<string> {
  const info = await stat(candidate).catch(() => undefined);
  if (!info?.isDirectory()) {
    throw new BenchmarkError('INVALID_SUITE', `${label}: no directory at ${candidate}`);
  }
  return realpath(candidate);
}

/** JSON with sorted keys, for fingerprints. */
export function canonicalJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) =>
    v !== null && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b)),
        )
      : v,
  );
}
