import path from 'node:path';

import { z } from 'zod';

import { ValidationRunReportSchema } from '../../validation/runner.js';
import { ApprovalDecisionSchema } from '../workflow.js';

/*
 * Schemas sent to agents as structured-output contracts stay portable across
 * providers: every property required (nullable instead of optional), no regex
 * patterns, string limits checked by refinements (not emitted as JSON Schema).
 */

/** Non-empty text of at most `max` characters. */
/** Appended where agent text was cut to fit its limit. */
export const SHORTENED_MARKER = ' … [shortened]';

/**
 * Agent text longer than its limit is shortened, with a marker, instead of failing
 * the step: each agent step runs once, and one long field shouldn't throw away the
 * whole answer. Empty text is still rejected.
 */
export function clipText(value: string, max: number): string {
  if (value.length <= max) return value;
  const kept = value
    .slice(0, Math.max(0, max - SHORTENED_MARKER.length))
    .replace(/[\uD800-\uDBFF]$/, '')
    .trimEnd();
  return `${kept}${SHORTENED_MARKER}`;
}

export const text = (max: number) =>
  z
    .string()
    .refine((value) => value.trim().length > 0, { error: 'must contain non-whitespace text' })
    .transform((value) => clipText(value, max));
export const shortText = (max: number) => z.string().transform((value) => clipText(value, max));

export const ACCEPTANCE_CRITERION_ID = /^AC-[1-9][0-9]?$/;

export const AcceptanceCriterionSchema = z.object({
  /** `AC-1`, `AC-2`, … */
  id: z.string(),
  description: text(1000),
  /** How a reviewer can check it (a test, a command, an observable behaviour). */
  verification: text(1000),
});

export const AffectedAreaSchema = z.object({
  /** Repository-relative file or directory. */
  path: text(500),
  change: z.enum(['create', 'modify', 'delete', 'unknown']),
  reason: shortText(1000),
});

export const RiskSchema = z.object({
  description: text(1000),
  severity: z.enum(['low', 'medium', 'high']),
  mitigation: shortText(1000),
});

export const ImplementationPlanSchema = z
  .object({
    summary: text(4000),
    approach: text(8000),
    acceptanceCriteria: z.array(AcceptanceCriterionSchema).min(1).max(20),
    affectedAreas: z.array(AffectedAreaSchema).min(1).max(50),
    risks: z.array(RiskSchema).max(20),
    steps: z.array(text(1000)).min(1).max(30),
  })
  // The planner is asked once, so small mistakes are normalized instead of
  // rejected: criteria are numbered AC-1… in order, and affected areas that are
  // not repository-relative are dropped (they are only hints for the implementer).
  .transform((plan) => ({
    ...plan,
    acceptanceCriteria: plan.acceptanceCriteria.map((c, i) => ({
      ...c,
      id: `AC-${String(i + 1)}`,
    })),
    affectedAreas: plan.affectedAreas.filter(
      (area) => !path.isAbsolute(area.path) && !area.path.split(/[\\/]/).includes('..'),
    ),
  }));
export type ImplementationPlan = z.output<typeof ImplementationPlanSchema>;

export const FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const;
/** Severities that block approval. */
export const BLOCKING_SEVERITIES: ReadonlySet<string> = new Set(['blocker', 'major']);

export const ReviewFindingSchema = z.object({
  severity: z.enum(FINDING_SEVERITIES),
  category: z.enum([
    'correctness',
    'requirements',
    'tests',
    'security',
    'performance',
    'maintainability',
    'other',
  ]),
  /** Repository-relative file, or "" when not tied to a file. */
  file: shortText(500),
  line: z.number().int().positive().nullable(),
  description: text(2000),
  /** Concrete fix, or "". */
  suggestion: shortText(2000),
});
export type ReviewFinding = z.output<typeof ReviewFindingSchema>;

export const CriterionAssessmentSchema = z.object({
  /** Id of a plan acceptance criterion. */
  id: z.string(),
  status: z.enum(['met', 'not-met', 'unclear']),
  evidence: text(2000),
});

/**
 * The reviewer's verdict. The review is asked for once, so contradictions are
 * not schema errors: `decideReview` resolves them deterministically (an
 * "approve" with blocker/major findings or unmet criteria is not an approval).
 */
export const ReviewSchema = z.object({
  verdict: z.enum(['approve', 'request-changes']),
  summary: text(4000),
  criteria: z.array(CriterionAssessmentSchema).max(20),
  findings: z.array(ReviewFindingSchema).max(50),
});
export type Review = z.output<typeof ReviewSchema>;

/** Deterministic interpretation of a review against the plan (tool step output). */
export const ReviewDecisionSchema = z.object({
  outcome: z.enum(['approved', 'changes-requested']),
  /** Gaps in the review (e.g. criteria it did not assess, which count as unmet). */
  problems: z.array(z.string()),
  blockingFindings: z.number().int().nonnegative(),
  unmetCriteria: z.array(z.string()),
});
export type ReviewDecision = z.output<typeof ReviewDecisionSchema>;

export const ChangeSnapshotSchema = z.object({
  round: z.number().int().positive(),
  /**
   * Tree of the uncommitted working state that was validated and reviewed.
   * `null` for the standalone review, which writes nothing to the repository.
   */
  tree: z.string().nullable(),
  /** HEAD of the task branch (the base: the harness does not commit). */
  commit: z.string(),
  baseCommit: z.string(),
  files: z.array(
    z.object({
      path: z.string(),
      status: z.string(),
      additions: z.number().nullable(),
      deletions: z.number().nullable(),
    }),
  ),
  summary: z.object({
    filesChanged: z.number(),
    additions: z.number(),
    deletions: z.number(),
    commitsAhead: z.number(),
  }),
  diff: z.string(),
  diffTruncated: z.boolean(),
});
export type ChangeSnapshot = z.output<typeof ChangeSnapshotSchema>;

export const CorrectionRequestSchema = z.object({
  /** 1-based correction attempt this request starts. */
  attempt: z.number().int().positive(),
  maxAttempts: z.number().int().nonnegative(),
  source: z.enum(['validation', 'review']),
  /** Findings, formatted for the correcting agent. */
  feedback: z.string(),
  /**
   * Every correction round so far, this one last: what was tried and why it
   * failed. Kept in the run state, so it survives compaction and resumes.
   */
  rounds: z
    .array(
      z.object({
        attempt: z.number().int().positive(),
        /** Whose code the findings are about: `implementation` or `correction N`. */
        after: z.string(),
        source: z.enum(['validation', 'review']),
        summary: z.string().max(1000),
      }),
    )
    .default([]),
});
export type CorrectionRequest = z.output<typeof CorrectionRequestSchema>;

export const FeatureInputSchema = z.object({
  /** What to build, in the user's words. */
  requirements: z.string().trim().min(1).max(20_000),
  /** Short title for branch names and commits. */
  title: z.string().trim().min(1).max(120).optional(),
  /**
   * Acceptance criteria given with the task (e.g. by a benchmark). When
   * present they are what the reviewer assesses.
   */
  acceptanceCriteria: z
    .array(AcceptanceCriterionSchema)
    .min(1)
    .max(20)
    .superRefine((criteria, ctx) => {
      const ids = new Set<string>();
      criteria.forEach((c, i) => {
        if (!ACCEPTANCE_CRITERION_ID.test(c.id) || ids.has(c.id)) {
          ctx.addIssue({
            code: 'custom',
            path: [i, 'id'],
            message: 'must be a unique id like AC-1',
          });
        }
        ids.add(c.id);
      });
    })
    .optional(),
});
export type FeatureInput = z.output<typeof FeatureInputSchema>;

export const FeatureResultSchema = z.object({
  taskId: z.string(),
  branch: z.string(),
  baseCommit: z.string(),
  headCommit: z.string(),
  /** Present only for benchmark strategies with a planner. */
  plan: ImplementationPlanSchema.nullable(),
  review: ReviewSchema,
  validation: ValidationRunReportSchema.refine((report) => report.passed, {
    error: 'required validation did not pass',
  }),
  changes: ChangeSnapshotSchema.omit({ diff: true, diffTruncated: true }),
  corrections: z.number().int().nonnegative(),
  approval: ApprovalDecisionSchema.refine((d) => d.approved, {
    error: 'changes were not approved',
  }),
});
export type FeatureResult = z.output<typeof FeatureResultSchema>;
