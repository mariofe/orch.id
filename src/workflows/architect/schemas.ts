import { z } from 'zod';

import { shortText, text } from '../feature/schemas.js';

/*
 * Agent-facing contracts follow the feature workflow's portability rules:
 * every property required (nullable instead of optional), no regex or length
 * keywords in the JSON Schema; limits are refinements.
 */

export const DECISION_ID = /^DEC-[1-9][0-9]?$/;
export const ARCHITECT_CONTEXT_MAX = 4000;
export const ARCHITECT_SUMMARY_MAX = 4000;
/** A decision's text and rationale; longer text is shortened. */
export const ARCHITECT_DECISION_MAX = 2000;
export const ARCHITECT_STEP_MAX = 1000;

export const ArchitectureDecisionSchema = z.object({
  /** `DEC-1`, `DEC-2`, … */
  id: text(10),
  title: text(200),
  decision: text(ARCHITECT_DECISION_MAX),
  rationale: text(ARCHITECT_DECISION_MAX),
  alternatives: z.array(text(500)).max(10),
});

export const ArchitectureProposalSchema = z
  .object({
    title: text(200),
    summary: text(ARCHITECT_SUMMARY_MAX),
    /** Current state and constraints found in the repository. */
    context: text(ARCHITECT_CONTEXT_MAX),
    decisions: z.array(ArchitectureDecisionSchema).min(1).max(20),
    components: z
      .array(
        z.object({
          name: text(200),
          responsibility: text(1000),
          /** Repository-relative paths (existing or planned). */
          paths: z.array(text(300)).max(20),
        }),
      )
      .max(30),
    risks: z
      .array(
        z.object({
          description: text(1000),
          severity: z.enum(['low', 'medium', 'high']),
          mitigation: shortText(1000),
        }),
      )
      .max(20),
    /** Ordered implementation steps. */
    steps: z.array(text(ARCHITECT_STEP_MAX)).min(1).max(30),
    openQuestions: z.array(text(1000)).max(20),
  })
  .superRefine((proposal, ctx) => {
    const ids = new Set<string>();
    proposal.decisions.forEach((d, i) => {
      if (!DECISION_ID.test(d.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['decisions', i, 'id'],
          message: 'must look like DEC-1',
        });
      }
      if (ids.has(d.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['decisions', i, 'id'],
          message: `duplicate id ${d.id}`,
        });
      }
      ids.add(d.id);
    });
  });
export type ArchitectureProposal = z.output<typeof ArchitectureProposalSchema>;

export const CONCERN_SEVERITIES = ['blocker', 'major', 'minor'] as const;

export const CritiqueSchema = z
  .object({
    verdict: z.enum(['sound', 'revise']),
    summary: text(ARCHITECT_SUMMARY_MAX),
    concerns: z
      .array(
        z.object({
          severity: z.enum(CONCERN_SEVERITIES),
          topic: text(200),
          description: text(2000),
          /** Concrete change, or "". */
          suggestion: shortText(2000),
        }),
      )
      .max(30),
  })
  .superRefine((critique, ctx) => {
    const blocking = critique.concerns.filter((c) => c.severity !== 'minor').length;
    if (critique.verdict === 'sound' && blocking > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: 'contradictory critique: "sound" with blocker/major concerns',
      });
    }
    if (critique.verdict === 'revise' && blocking === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['verdict'],
        message: 'contradictory critique: "revise" needs at least one blocker/major concern',
      });
    }
  });
export type Critique = z.output<typeof CritiqueSchema>;

export const CritiqueDecisionSchema = z.object({
  outcome: z.enum(['accepted', 'revise', 'revisions-exhausted']),
  blockingConcerns: z.number().int().nonnegative(),
});
export type CritiqueDecision = z.output<typeof CritiqueDecisionSchema>;

export const ArchitectInputSchema = z.object({
  requirements: z.string().trim().min(1).max(20_000),
  title: z.string().trim().min(1).max(120).optional(),
  /** Commit the proposal is about (project memory is read there). */
  baseCommit: z.string().regex(/^[0-9a-f]{7,64}$/),
});
export type ArchitectInput = z.output<typeof ArchitectInputSchema>;

export const ArchitectResultSchema = z.object({
  proposal: ArchitectureProposalSchema,
  critique: CritiqueSchema,
  /** True when the latest critique found no blocker/major concern. */
  accepted: z.boolean(),
  revisions: z.number().int().nonnegative(),
  baseCommit: z.string(),
});
export type ArchitectResult = z.output<typeof ArchitectResultSchema>;
