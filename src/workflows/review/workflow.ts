import type { ReasoningEffort } from '../../core/agent/request.js';
import { z } from 'zod';

import { ContextBuilder } from '../../context/builder.js';
import type { ContextItem } from '../../context/types.js';
import { collectChanges, trackedDiff } from '../../workspace/changes.js';
import type { GitClient } from '../../workspace/git.js';
import { defineWorkflow } from '../define.js';
import { buildFeaturePrompt, type FeatureContextDependencies } from '../feature/context.js';
import { ChangeSnapshotSchema, FeatureInputSchema, ReviewSchema } from '../feature/schemas.js';
import { stepsFor } from '../steps.js';
import { END, StepError } from '../workflow.js';

export const REVIEW_WORKFLOW_ID = 'change-review';

/** What to review: a directory's changes (committed and not) relative to a base commit. */
export const ReviewInputSchema = FeatureInputSchema.extend({
  /** Checkout to review: the repository, or a task's worktree. Read-only. */
  directory: z.string().min(1),
  /** Resolved commit the changes are measured against. */
  baseCommit: z.string().regex(/^[0-9a-f]{7,64}$/),
});
export type ReviewInput = z.output<typeof ReviewInputSchema>;

export const ReviewResultSchema = z.object({
  directory: z.string(),
  baseCommit: z.string(),
  headCommit: z.string(),
  changes: ChangeSnapshotSchema.omit({ diff: true, diffTruncated: true }),
  review: ReviewSchema,
});
export type ReviewResult = z.output<typeof ReviewResultSchema>;

export interface ReviewWorkflowOptions {
  readonly git: GitClient;
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  readonly timeoutMs?: number;
  /** Diff characters given to the reviewer. Default 60 000. */
  readonly maxDiffChars?: number;
  readonly context?: Omit<
    FeatureContextDependencies,
    'continueImplementationSession' | 'extraItems' | 'builder'
  > & { readonly builder?: ContextBuilder };
}

/**
 * snapshot (Git, read-only) → review (independent reviewer, fresh session,
 * read-only). Reuses the feature workflow's snapshot format, reviewer
 * prompt and review contract. Nothing in the checkout is changed.
 */
export function createReviewWorkflow(options: ReviewWorkflowOptions) {
  const { git } = options;
  const maxDiffChars = options.maxDiffChars ?? 60_000;
  const contextDeps: FeatureContextDependencies = {
    ...options.context,
    builder: options.context?.builder ?? new ContextBuilder(),
    git: options.context?.git ?? git,
    continueImplementationSession: false,
    extraItems: (): ContextItem[] => [
      {
        id: 'review:scope',
        category: 'task-requirements',
        source: 'harness:review',
        origin: 'harness',
        required: true,
        content:
          'This is a standalone review of existing changes: no plan and no acceptance criteria were defined. Return an empty criteria list. Judge the changes on their own terms (correctness, tests, security, maintainability) and against the focus above.',
      },
    ],
  };
  const step = stepsFor(ReviewInputSchema);

  const snapshot = step.tool({
    id: 'snapshot',
    description: 'Collect the changes against the base commit (read-only)',
    output: ChangeSnapshotSchema,
    run: async (ctx) => {
      const { directory, baseCommit } = ctx.input;
      const changes = await collectChanges(git, directory, baseCommit);
      if (!changes.hasChanges) {
        throw new StepError(`No changes against ${baseCommit.slice(0, 12)} to review`, {
          code: 'STEP_ERROR',
          retryable: false,
        });
      }
      let diff = await trackedDiff(git, directory, baseCommit);
      if (changes.untracked.length > 0) {
        diff += `\n# Untracked files (not in the diff; read them directly):\n${changes.untracked.map((f) => `#   ${f}`).join('\n')}\n`;
      }
      return {
        round: 1,
        tree: null,
        commit: changes.headCommit,
        baseCommit,
        files: changes.files.map((f) => ({
          path: f.path,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
        })),
        summary: {
          filesChanged: changes.summary.filesChanged,
          additions: changes.summary.additions,
          deletions: changes.summary.deletions,
          commitsAhead: changes.summary.commitsAhead,
        },
        diff: diff.length > maxDiffChars ? diff.slice(0, maxDiffChars) : diff,
        diffTruncated: diff.length > maxDiffChars,
      };
    },
    next: 'review',
  });

  const review = step.agent({
    id: 'review',
    description: 'Independent reviewer, fresh session, read-only',
    ...(options.agent !== undefined && { agent: options.agent }),
    ...(options.model !== undefined && { model: options.model }),
    ...(options.effort !== undefined && { effort: options.effort }),
    mode: 'read-only',
    output: ReviewSchema,
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    prompt: (ctx) => buildFeaturePrompt('reviewer', ctx, contextDeps),
    next: END,
  });

  return defineWorkflow({
    id: REVIEW_WORKFLOW_ID,
    description: 'Independent read-only review of existing changes',
    input: ReviewInputSchema,
    output: ReviewResultSchema,
    steps: [snapshot, review],
    maxStepExecutions: 4,
    result: (ctx) => {
      const { diff: _diff, diffTruncated: _truncated, ...changes } = ctx.require(snapshot);
      return {
        directory: ctx.input.directory,
        baseCommit: ctx.input.baseCommit,
        headCommit: changes.commit,
        changes,
        review: ctx.require(review),
      };
    },
  });
}
