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
export const text = (max: number) =>
  z.string().superRefine((value, ctx) => {
    if (value.trim().length === 0)
      ctx.addIssue({ code: 'custom', message: 'must contain non-whitespace text' });
    else if (value.length > max)
      ctx.addIssue({
        code: 'custom',
        message: `must be at most ${max} characters (received ${value.length})`,
      });
  });
export const shortText = (max: number) =>
  z.string().refine((s) => s.length <= max, { error: `at most ${String(max)} characters` });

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
  .superRefine((plan, ctx) => {
    const ids = new Set<string>();
    plan.acceptanceCriteria.forEach((criterion, i) => {
      if (!ACCEPTANCE_CRITERION_ID.test(criterion.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['acceptanceCriteria', i, 'id'],
          message: 'must look like AC-1',
        });
      }
      if (ids.has(criterion.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['acceptanceCriteria', i, 'id'],
          message: `duplicate id ${criterion.id}`,
        });
      }
      ids.add(criterion.id);
    });
    plan.affectedAreas.forEach((area, i) => {
      if (path.isAbsolute(area.path) || area.path.split(/[\\/]/).includes('..')) {
        ctx.addIssue({
          code: 'custom',
          path: ['affectedAreas', i, 'path'],
          message: 'must be repository-relative',
        });
      }
    });
  });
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
 * The reviewer's verdict. Contradictions are schema errors (so the agent is
 * asked again): approving with blocking findings or criteria that are not
 * met, or requesting changes without naming anything to change.
 */
export const ReviewSchema = z
  .object({
    verdict: z.enum(['approve', 'request-changes']),
    summary: text(4000),
    criteria: z.array(CriterionAssessmentSchema).max(20),
    findings: z.array(ReviewFindingSchema).max(50),
  })
  .superRefine((review, ctx) => {
    const blocking = review.findings.filter((f) => BLOCKING_SEVERITIES.has(f.severity));
    const unmet = review.criteria.filter((c) => c.status !== 'met');
    if (review.verdict === 'approve' && blocking.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: 'contradictory review: "approve" with blocker/major findings',
      });
    }
    if (review.verdict === 'approve' && unmet.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: `contradictory review: "approve" but criteria not met: ${unmet.map((c) => c.id).join(', ')}`,
      });
    }
    if (review.verdict === 'request-changes' && blocking.length === 0 && unmet.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message:
          'contradictory review: "request-changes" without blocker/major findings or unmet criteria',
      });
    }
    const ids = new Set<string>();
    review.criteria.forEach((c, i) => {
      if (ids.has(c.id))
        ctx.addIssue({ code: 'custom', path: ['criteria', i, 'id'], message: `duplicate ${c.id}` });
      ids.add(c.id);
    });
  });
export type Review = z.output<typeof ReviewSchema>;

/** Deterministic interpretation of a review against the plan (tool step output). */
export const ReviewDecisionSchema = z.object({
  outcome: z.enum(['approved', 'changes-requested', 'review-invalid']),
  /** Why a review was invalid (e.g. criteria missing). */
  problems: z.array(z.string()),
  blockingFindings: z.number().int().nonnegative(),
  unmetCriteria: z.array(z.string()),
});
export type ReviewDecision = z.output<typeof ReviewDecisionSchema>;

export const ChangeSnapshotSchema = z.object({
  round: z.number().int().positive(),
  /** Commit on the task branch that the review looked at. */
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
   * present they are what the reviewer assesses, instead of the planner's.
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
  plan: ImplementationPlanSchema,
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
