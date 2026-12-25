import { z } from 'zod';

import { ReasoningEffortSchema } from '../../core/agent/request.js';
import { StoredRoutingSchema } from '../../routing/router.js';

import { isTerminal, type WorkflowRunStatus } from '../../orchestration/state-machine.js';
import type { RecordStore } from '../../persistence/record-store.js';
import type { WorkflowRunState } from '../../persistence/run-store.js';
import { ValidationRunReportSchema } from '../../validation/runner.js';
import {
  AcceptanceCriterionSchema,
  ChangeSnapshotSchema,
  CorrectionRequestSchema,
  ImplementationPlanSchema,
  ReviewSchema,
} from './schemas.js';

/**
 * Durable, compact state of one feature task, derived from the run state at
 * every checkpoint. It answers "where is this task?" without the verbose
 * material (diffs, command output, agent reports), which goes to the
 * archive. The original requirements and acceptance criteria are stored
 * verbatim in their own fields, never inside a generated summary.
 */
export const FeatureTaskStateSchema = z.strictObject({
  version: z.literal(1),
  taskId: z.string(),
  runId: z.string(),
  /** The user's requirements, exactly as given. */
  requirements: z.strictObject({ text: z.string(), title: z.string().nullable() }),
  /** From the approved plan; empty until planning succeeded. */
  acceptanceCriteria: z.array(AcceptanceCriterionSchema),
  plan: ImplementationPlanSchema.nullable(),
  /** Step the run is at (or ended at). */
  stage: z.string().nullable(),
  /** Steps that completed at least once, in order of first completion. */
  completedStages: z.array(z.string()),
  /** Provider session per agent step, latest. */
  sessions: z.record(z.string(), z.strictObject({ providerId: z.string(), sessionId: z.string() })),
  workspace: z
    .strictObject({ path: z.string(), branch: z.string(), repositoryRoot: z.string() })
    .nullable(),
  baseCommit: z.string().nullable(),
  validation: z
    .strictObject({
      passed: z.boolean(),
      results: z.array(
        z.strictObject({
          id: z.string(),
          kind: z.string(),
          status: z.string(),
          exitCode: z.number().nullable(),
          diagnostics: z.number(),
          logPath: z.string().nullable(),
        }),
      ),
    })
    .nullable(),
  review: z
    .strictObject({
      verdict: z.enum(['approve', 'request-changes']),
      summary: z.string(),
      findings: ReviewSchema.shape.findings,
      criteria: ReviewSchema.shape.criteria,
    })
    .nullable(),
  corrections: z.strictObject({
    used: z.number().int().nonnegative(),
    max: z.number().int().nonnegative(),
    rounds: CorrectionRequestSchema.shape.rounds,
  }),
  /** Context compactions so far (fresh sessions that replaced a long one). */
  compactions: z.array(
    z.strictObject({
      at: z.string(),
      stepId: z.string(),
      reason: z.string(),
      sessionTokens: z.number(),
      limit: z.number(),
    }),
  ),
  status: z.enum(['pending', 'running', 'awaiting-approval', 'succeeded', 'failed', 'canceled']),
  /** Final outcome once the run ended. */
  final: z
    .strictObject({
      status: z.enum(['succeeded', 'failed', 'canceled']),
      headCommit: z.string().nullable(),
      error: z.strictObject({ code: z.string(), message: z.string() }).nullable(),
    })
    .nullable(),
  /** Archive ids of verbose material, per kind. */
  archived: z.array(z.string()),
  /** Settings needed to rebuild the same workflow when resuming. */
  options: z.strictObject({
    /** Which workflow the task runs (records before this field: `feature`). */
    workflow: z.enum(['feature', 'fix', 'quick', 'review', 'architect']).default('feature'),
    repository: z.string(),
    base: z.string(),
    agents: z.record(z.string(), z.string()),
    models: z.record(z.string(), z.string()),
    /** Reasoning effort per role (records before this field: none). */
    efforts: z.record(z.string(), ReasoningEffortSchema).default({}),
    maxCorrections: z.number().int().nonnegative(),
    maxRevisions: z.number().int().nonnegative().default(0),
    /** Per-role step timeouts (ms), plus `validation`. */
    timeouts: z.record(z.string(), z.number()).default({}),
    cleanup: z.enum(['keep', 'remove-if-unchanged']),
    continueImplementationSession: z.boolean(),
    /** Fingerprint of the validation plan the run was started with; null without validation. */
    validationFingerprint: z.string().nullable(),
    /** Which configured commands were selected, so a resume selects the same. */
    validationSelection: z
      .strictObject({ only: z.array(z.string()).nullable(), failFast: z.boolean().nullable() })
      .nullable()
      .default(null),
    /** What `review` looked at: a task's branch, or the repository against a base. */
    reviewTarget: z
      .strictObject({ taskId: z.string().nullable(), base: z.string().nullable() })
      .nullable()
      .default(null),
    /** Category, provider chains and budget chosen by routing; a resume reuses them. */
    routing: StoredRoutingSchema.nullable().default(null),
  }),
  updatedAt: z.string(),
});
export type FeatureTaskState = z.output<typeof FeatureTaskStateSchema>;
export type FeatureTaskOptions = FeatureTaskState['options'];

/** Verbose material moved out of the task state: diffs, command output, agent reports. */
export const ArchivedOutputSchema = z.strictObject({
  taskId: z.string(),
  runId: z.string(),
  stepId: z.string(),
  visit: z.number().int().positive(),
  archivedAt: z.string(),
  data: z.unknown(),
});
export type ArchivedOutput = z.output<typeof ArchivedOutputSchema>;

/** Steps whose output is verbose (archived, summarized in the task state). */
const ARCHIVED_STEPS = ['implement', 'correct', 'validate', 'snapshot', 'review'] as const;

const parsed = <T>(schema: z.ZodType<T>, value: unknown): T | null => {
  const result = schema.safeParse(value);
  return result.success ? result.data : null;
};

/** Pure projection of a feature run's state onto the task state. */
export function projectFeatureTaskState(
  state: WorkflowRunState,
  options: FeatureTaskOptions,
  archived: readonly string[] = [],
): FeatureTaskState {
  const input = z
    .object({ requirements: z.string(), title: z.string().optional() })
    .parse(state.input);
  const plan = parsed(ImplementationPlanSchema, state.outputs['plan']);
  const report = parsed(ValidationRunReportSchema, state.outputs['validate']);
  const review = parsed(ReviewSchema, state.outputs['review']);
  const correction = parsed(CorrectionRequestSchema, state.outputs['prepare-correction']);
  const snapshot = parsed(ChangeSnapshotSchema, state.outputs['snapshot']);

  const completed: string[] = [];
  for (const attempt of state.attempts) {
    if (attempt.status === 'succeeded' && !completed.includes(attempt.stepId))
      completed.push(attempt.stepId);
  }
  const compactions = state.attempts.flatMap((a) =>
    a.context?.compaction
      ? [
          {
            at: a.startedAt,
            stepId: a.stepId,
            reason: a.context.compaction.reason,
            sessionTokens: a.context.compaction.sessionTokens,
            limit: a.context.compaction.limit,
          },
        ]
      : [],
  );
  const status: WorkflowRunStatus = state.status;
  const output = isTerminal(status)
    ? z.object({ headCommit: z.string() }).safeParse(state.output)
    : undefined;
  return {
    version: 1,
    taskId: state.workspace?.taskId ?? state.runId,
    runId: state.runId,
    requirements: { text: input.requirements, title: input.title ?? null },
    acceptanceCriteria: plan?.acceptanceCriteria ?? [],
    plan,
    stage: state.resumePoint?.stepId ?? state.currentStepId ?? null,
    completedStages: completed,
    sessions: { ...state.sessions },
    workspace: state.workspace
      ? {
          path: state.workspace.path,
          branch: state.workspace.branch,
          repositoryRoot: state.workspace.repositoryRoot,
        }
      : null,
    baseCommit: state.workspace?.baseCommit ?? snapshot?.baseCommit ?? null,
    validation: report && {
      passed: report.passed,
      results: report.results.map((r) => ({
        id: r.id,
        kind: r.kind,
        status: r.status,
        exitCode: r.exitCode ?? null,
        diagnostics: r.diagnostics.length,
        logPath: r.logPath ?? null,
      })),
    },
    review: review && {
      verdict: review.verdict,
      summary: review.summary,
      findings: review.findings,
      criteria: review.criteria,
    },
    corrections: {
      used: state.visits['correct'] ?? 0,
      max: options.maxCorrections,
      rounds: correction?.rounds ?? [],
    },
    compactions,
    status,
    final:
      status === 'succeeded' || status === 'failed' || status === 'canceled'
        ? {
            status,
            headCommit: output?.success ? output.data.headCommit : null,
            error: state.error ? { code: state.error.code, message: state.error.message } : null,
          }
        : null,
    archived: [...archived],
    options,
    updatedAt: state.updatedAt,
  };
}

/**
 * Keeps a task's state (and archive) in step with its run: pass `checkpoint`
 * as the engine's `onCheckpoint`. Saves are serialized and atomic (by the
 * store); a failed save is reported by the engine and retried at the next
 * checkpoint, and the run state itself stays the source of truth.
 */
export class FeatureTaskRecorder {
  readonly #archivedVisits = new Map<string, number>();
  #archived: string[] = [];

  constructor(
    private readonly tasks: RecordStore<FeatureTaskState>,
    private readonly archive: RecordStore<ArchivedOutput>,
    private readonly options: FeatureTaskOptions,
    private readonly now: () => Date = () => new Date(),
  ) {}

  /** Continue a task: keep the archive entries already recorded. */
  async restore(taskId: string): Promise<void> {
    const record = await this.tasks.get(taskId);
    if (!record) return;
    this.#archived = [...record.data.archived];
    for (const id of this.#archived) {
      const match = /^.+\.([a-z-]+)\.(\d+)$/.exec(id);
      if (match?.[1] && match[2]) {
        this.#archivedVisits.set(
          match[1],
          Math.max(this.#archivedVisits.get(match[1]) ?? 0, Number(match[2])),
        );
      }
    }
  }

  readonly checkpoint = async (state: WorkflowRunState): Promise<void> => {
    const taskId = state.workspace?.taskId ?? state.runId;
    for (const stepId of ARCHIVED_STEPS) {
      const visit = state.visits[stepId] ?? 0;
      const output = state.outputs[stepId];
      if (output === undefined || visit === 0 || (this.#archivedVisits.get(stepId) ?? 0) >= visit)
        continue;
      // The output belongs to the latest visit only once that visit succeeded.
      const done = state.attempts.some(
        (a) => a.stepId === stepId && a.visit === visit && a.status === 'succeeded',
      );
      if (!done) continue;
      const id = `${taskId}.${stepId}.${String(visit)}`;
      await this.archive.put(id, {
        taskId,
        runId: state.runId,
        stepId,
        visit,
        archivedAt: this.now().toISOString(),
        data: output,
      });
      this.#archivedVisits.set(stepId, visit);
      this.#archived.push(id);
    }
    await this.tasks.put(taskId, projectFeatureTaskState(state, this.options, this.#archived));
  };
}
