import type { ValidationPlan } from '../../validation/authorization.js';
import { ValidationRunReportSchema, type ValidationRunner } from '../../validation/runner.js';
import type { ChangeSet, WorkingSnapshot } from '../../workspace/changes.js';
import type { RunWorkspace } from '../../workspace/lifecycle.js';
import { defineWorkflow } from '../define.js';
import { stepsFor } from '../steps.js';
import { z } from 'zod';

import {
  ApprovalDecisionSchema,
  END,
  StepError,
  WorkflowError,
  type WorkflowContext,
} from '../workflow.js';
import { ContextBuilder } from '../../context/builder.js';
import type { ProjectKnowledgeStore } from '../../context/knowledge.js';
import type { CompactionConfig } from '../../context/compaction.js';
import type { ContextItem } from '../../context/types.js';
import type { AgentCapabilities } from '../../core/agent/provider.js';
import type { ProjectMemoryManager } from '../../memory/store.js';
import type { AgentRole } from '../../context/types.js';
import type { GitClient } from '../../workspace/git.js';
import { commitMessage } from './commit-message.js';
import { summarizeFindings } from './compaction.js';
import { buildFeaturePrompt } from './context.js';
import { formatReviewFeedback, formatValidationForCorrection } from './prompts.js';
import {
  BLOCKING_SEVERITIES,
  ChangeSnapshotSchema,
  CorrectionRequestSchema,
  FeatureInputSchema,
  FeatureResultSchema,
  ImplementationPlanSchema,
  ReviewDecisionSchema,
  ReviewSchema,
  type ChangeSnapshot,
  type FeatureInput,
  type ImplementationPlan,
  type Review,
  type ReviewDecision,
} from './schemas.js';

export const FEATURE_WORKFLOW_ID = 'feature-development';
export const FIX_WORKFLOW_ID = 'bug-fix';
export const QUICK_WORKFLOW_ID = 'quick-task';

export type FeatureRole = 'planner' | 'implementer' | 'reviewer' | 'corrector';

/** Default provider per role. Every role is configurable. */
export const DEFAULT_FEATURE_AGENTS: Readonly<Record<FeatureRole, string>> = Object.freeze({
  planner: 'claude-code',
  implementer: 'codex',
  reviewer: 'claude-code',
  corrector: 'codex',
});

/**
 * One correction round at most: plan → implement → review → correct once.
 * Every agent step runs at most once per task, so a feature costs at most four
 * agent calls (plan, implement, review, correct).
 */
export const DEFAULT_MAX_CORRECTIONS = 1;
export const MAX_CORRECTIONS_LIMIT = 1;

/** What the workflow needs from workspace management (`WorkspaceManager` fits). */
export interface FeatureWorkspacePort {
  changes(taskId: string): Promise<ChangeSet>;
  diff(taskId: string): Promise<string>;
  /** The working state as a tree and its changes against the base. */
  snapshot(taskId: string): Promise<WorkingSnapshot>;
  /** Commits everything in the worktree on the task branch; `undefined` if clean. */
  commit(
    taskId: string,
    message: string,
    options?: { author?: { name: string; email: string } },
  ): Promise<string | undefined>;
}

export interface FeatureWorkflowOptions {
  readonly workspaces: FeatureWorkspacePort;
  readonly validation: { readonly runner: ValidationRunner; readonly plan: ValidationPlan };
  readonly agents?: Partial<Record<FeatureRole, string>>;
  readonly models?: Partial<Record<FeatureRole, string>>;
  /** Correction rounds after the first implementation: 0 or 1. Default 1. */
  readonly maxCorrections?: number;
  /**
   * Let the corrector continue the implementer's session when both roles use
   * the same provider. Default true. The reviewer never continues any session.
   */
  readonly continueImplementationSession?: boolean;
  /** Per-step timeouts. */
  readonly timeouts?: Partial<Record<FeatureRole | 'validation', number>>;
  /** Diff characters given to the reviewer. Default 60 000. */
  readonly maxDiffChars?: number;
  /** Identity of the harness's commits on the task branch. */
  readonly commitAuthor?: { readonly name: string; readonly email: string };
  /**
   * Context assembly. Default: a new ContextBuilder with default budgets, no
   * project knowledge and no on-demand repository state.
   */
  readonly context?: {
    readonly builder?: ContextBuilder;
    readonly git?: GitClient;
    readonly knowledge?: ProjectKnowledgeStore;
    readonly memory?: ProjectMemoryManager;
    readonly maxTaskRecords?: number;
    readonly compaction?: CompactionConfig;
    readonly capabilities?: (providerId: string) => AgentCapabilities | undefined;
  };
}

const DEFAULT_TIMEOUTS: Readonly<Record<FeatureRole | 'validation', number>> = {
  planner: 15 * 60_000,
  implementer: 45 * 60_000,
  reviewer: 15 * 60_000,
  corrector: 30 * 60_000,
  validation: 60 * 60_000,
};

const DEFAULT_AUTHOR = { name: 'orch.id', email: 'harness@localhost' };

/**
 * Which stages a development workflow has. All variants share the same steps,
 * transitions and invariants; a variant only leaves stages out.
 */
export interface DevelopmentVariant {
  readonly id: string;
  readonly description: string;
  /** Planner step (and acceptance criteria). Required for `review`. */
  readonly plan: boolean;
  /** Independent review after passing validation. */
  readonly review: boolean;
  /** Required validation (and corrections on failure). */
  readonly validation: boolean;
  /** Human approval at the end. */
  readonly approval: boolean;
}

export const FEATURE_VARIANT: DevelopmentVariant = {
  id: 'feature-development',
  description:
    'Plan, implement, validate, review and (if needed) correct once, in an isolated workspace',
  plan: true,
  review: true,
  validation: true,
  approval: true,
};

export const FIX_VARIANT: DevelopmentVariant = {
  id: 'bug-fix',
  description: 'Fix a bug in an isolated workspace, validate it and (if needed) correct once',
  plan: false,
  review: false,
  validation: true,
  approval: false,
};

export function quickVariant(validate: boolean): DevelopmentVariant {
  return {
    id: 'quick-task',
    description: 'One agent makes a small change in an isolated workspace',
    plan: false,
    review: false,
    validation: validate,
    approval: false,
  };
}

/**
 * Result of `fix` and `quick`: like the feature result, without the stages
 * those workflows leave out. Validation, when it ran, must have passed.
 */
export const DevelopmentResultSchema = z.object({
  taskId: z.string(),
  branch: z.string(),
  baseCommit: z.string(),
  headCommit: z.string(),
  plan: ImplementationPlanSchema.nullable(),
  review: ReviewSchema.nullable(),
  validation: ValidationRunReportSchema.refine((report) => report.passed, {
    error: 'required validation did not pass',
  }).nullable(),
  changes: ChangeSnapshotSchema.omit({ diff: true, diffTruncated: true }),
  corrections: z.number().int().nonnegative(),
  approval: ApprovalDecisionSchema.refine((d) => d.approved, {
    error: 'changes were not approved',
  }).nullable(),
});
export type DevelopmentResult = z.output<typeof DevelopmentResultSchema>;

/**
 * Plan → implement → validate → review → (if needed) one correction →
 * validate, then human approval.
 *
 * Every agent step runs at most once: no retries, no re-review. The review
 * sees the validation results, and the single correction gets both the
 * validation failures and the review's findings. The run succeeds only if the
 * latest validation passed, the first review approved or the correction
 * followed it, and a human approved the exact commit on the branch.
 */
export function createFeatureWorkflow(options: FeatureWorkflowOptions) {
  return buildDevelopmentWorkflow(options, FEATURE_VARIANT, FeatureResultSchema);
}

/**
 * Implement → validate, with at most one correction, then commit. Succeeds
 * only if the latest validation passed on the committed result. No reviewer:
 * inspect it with `harness diff`.
 */
export function createFixWorkflow(options: FeatureWorkflowOptions) {
  return buildDevelopmentWorkflow(options, FIX_VARIANT, DevelopmentResultSchema);
}

/**
 * One implementation turn, committed on the task branch. With `validate`,
 * the configured validation must pass (one correction with
 * `maxCorrections: 1`, default 0).
 */
export function createQuickWorkflow(
  options: Omit<FeatureWorkflowOptions, 'validation'> & {
    readonly validation?: FeatureWorkflowOptions['validation'];
  },
) {
  const validate = options.validation !== undefined;
  return buildDevelopmentWorkflow(
    { ...options, maxCorrections: options.maxCorrections ?? 0 },
    quickVariant(validate),
    DevelopmentResultSchema,
  );
}

/** Where a development run goes after the last check of a round. */
export const RoundDecisionSchema = z.object({
  action: z.enum(['finish', 'correct']),
  /** Why a correction is needed (empty when finishing). */
  reasons: z.array(z.string()),
});
export type RoundDecision = z.output<typeof RoundDecisionSchema>;

function buildDevelopmentWorkflow<TOutput>(
  options: Omit<FeatureWorkflowOptions, 'validation'> & {
    readonly validation?: FeatureWorkflowOptions['validation'];
  },
  variant: DevelopmentVariant,
  output: z.ZodType<TOutput>,
) {
  const maxCorrections = options.maxCorrections ?? DEFAULT_MAX_CORRECTIONS;
  if (
    !Number.isInteger(maxCorrections) ||
    maxCorrections < 0 ||
    maxCorrections > MAX_CORRECTIONS_LIMIT
  ) {
    throw new WorkflowError(
      'INVALID_DEFINITION',
      `maxCorrections must be 0 or ${String(MAX_CORRECTIONS_LIMIT)}`,
    );
  }
  if (variant.validation && (options.validation?.plan.commands.length ?? 0) === 0) {
    throw new WorkflowError(
      'INVALID_DEFINITION',
      `The ${variant.id} workflow needs at least one validation command`,
    );
  }
  const agents = { ...DEFAULT_FEATURE_AGENTS, ...options.agents };
  const timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts };
  const model = (role: FeatureRole) => {
    const value = options.models?.[role];
    return value === undefined ? {} : { model: value };
  };
  const continueSession =
    (options.continueImplementationSession ?? true) && agents.corrector === agents.implementer;
  const maxDiffChars = options.maxDiffChars ?? 60_000;
  const author = options.commitAuthor ?? DEFAULT_AUTHOR;
  const validationOptions = options.validation;
  const { workspaces } = options;
  const contextDeps = {
    builder: options.context?.builder ?? new ContextBuilder(),
    continueImplementationSession: continueSession,
    ...(options.context?.git && { git: options.context.git }),
    ...(options.context?.knowledge && { knowledge: options.context.knowledge }),
    ...(options.context?.memory && { memory: options.context.memory }),
    ...(options.context?.maxTaskRecords !== undefined && {
      maxTaskRecords: options.context.maxTaskRecords,
    }),
    memoryCache: new Map<string, Promise<ContextItem[]>>(),
    ...(options.context?.compaction && { compaction: options.context.compaction }),
    ...(options.context?.capabilities && { capabilities: options.context.capabilities }),
  };
  const promptFor = (role: AgentRole) => (ctx: Parameters<typeof buildFeaturePrompt>[1]) =>
    buildFeaturePrompt(role, ctx, contextDeps);
  const rounds = maxCorrections + 1;
  const corrections = maxCorrections > 0 && (variant.validation || variant.review);

  const step = stepsFor(FeatureInputSchema);

  // Agent steps have no retry policy: each runs once per visit, and each is
  // visited at most once. A failed agent call fails the run (Retry starts over).
  const plan = step.agent({
    id: 'plan',
    description: 'Planner analyses the repository and requirements',
    agent: agents.planner,
    ...model('planner'),
    mode: 'read-only',
    output: ImplementationPlanSchema,
    maxVisits: 1,
    timeoutMs: timeouts.planner,
    prompt: promptFor('planner'),
    next: 'implement',
  });

  const afterChange = variant.validation ? 'validate' : 'snapshot';

  const implement = step.agent({
    id: 'implement',
    description: 'Implementation agent changes the isolated workspace',
    agent: agents.implementer,
    ...model('implementer'),
    mode: 'write',
    maxVisits: 1,
    timeoutMs: timeouts.implementer,
    prompt: promptFor('implementer'),
    next: afterChange,
  });

  const validate = step.tool({
    id: 'validate',
    description: 'Deterministic validation commands (exit codes only)',
    output: ValidationRunReportSchema,
    maxVisits: rounds,
    timeoutMs: timeouts.validation,
    run: (ctx) => {
      if (!validationOptions) throw new StepError('No validation plan', { retryable: false });
      return validationOptions.runner.run(validationOptions.plan, {
        cwd: requireWorkspace(ctx).path,
        signal: ctx.signal,
        label: ctx.runId,
      });
    },
    next: 'snapshot',
  });

  const snapshot = step.tool({
    id: 'snapshot',
    description: 'Commit the round on the task branch with a descriptive message, collect the diff',
    output: ChangeSnapshotSchema,
    maxVisits: rounds,
    run: async (ctx): Promise<ChangeSnapshot> => {
      const workspace = requireWorkspace(ctx);
      const round = ctx.visits('snapshot');
      const before = await workspaces.snapshot(workspace.taskId);
      const correction =
        round > 1
          ? ctx.output({ id: 'prepare-correction', outputSchema: CorrectionRequestSchema })
          : undefined;
      const report =
        round > 1
          ? ctx.output({ id: 'correct', outputSchema: z.string() })
          : ctx.output({ id: 'implement', outputSchema: z.string() });
      await workspaces.commit(
        workspace.taskId,
        commitMessage({
          taskId: workspace.taskId,
          title: ctx.input.title,
          requirements: ctx.input.requirements,
          round,
          plan: variant.plan
            ? ctx.output({ id: 'plan', outputSchema: ImplementationPlanSchema })
            : undefined,
          report,
          correction,
          files: round > 1 ? changedSince(ctx.output(SNAPSHOT_REF), before) : before.files,
        }),
        { author },
      );
      // Committing does not change the content, so the tree stays the same.
      const changes = await workspaces.snapshot(workspace.taskId);
      const { diff } = changes;
      return {
        round,
        tree: changes.tree,
        commit: changes.headCommit,
        baseCommit: workspace.baseCommit,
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
    // The review runs once, on the first round. A corrected round is not re-reviewed.
    next: variant.review
      ? [
          { to: 'review', label: 'first round', when: (s) => s.round === 1 },
          { to: 'decide', label: 'corrected', when: (s) => s.round > 1 },
        ]
      : 'decide',
  });

  const review = step.agent({
    id: 'review',
    description: 'Independent reviewer, fresh session, read-only',
    agent: agents.reviewer,
    ...model('reviewer'),
    mode: 'read-only',
    output: ReviewSchema,
    maxVisits: 1,
    timeoutMs: timeouts.reviewer,
    // No sessionFrom: always a fresh session. The reviewer profile admits
    // only requirements, acceptance criteria, repository state (Git's diff),
    // execution results and project knowledge; never implementer/corrector output.
    prompt: promptFor('reviewer'),
    next: 'review-decision',
  });

  const reviewDecision = step.tool({
    id: 'review-decision',
    description: 'Deterministic interpretation of the review',
    output: ReviewDecisionSchema,
    maxVisits: 1,
    run: (ctx) => decideReview(criteriaOf(ctx), ctx.require(review)),
    next: 'decide',
  });

  const decide = step.tool({
    id: 'decide',
    description: 'Finish, or correct once if validation failed or the review requested changes',
    output: RoundDecisionSchema,
    maxVisits: rounds,
    run: (ctx): RoundDecision => {
      const corrected = ctx.visits('correct') > 0;
      const reasons: string[] = [];
      if (variant.validation && !ctx.require(validate).passed) {
        reasons.push('Required validation failed');
      }
      if (variant.review && !corrected && ctx.require(reviewDecision).outcome !== 'approved') {
        reasons.push('The review requested changes');
      }
      if (reasons.length === 0) return { action: 'finish', reasons };
      if (corrected || !corrections) {
        const feedback = variant.validation ? ctx.output(VALIDATE_REF) : undefined;
        throw new StepError(
          `${reasons.join(' and ')}${corrected ? ' after the correction' : ' and corrections are off'}`,
          {
            code: 'STEP_LIMIT_EXCEEDED',
            details: {
              source: reasons[0]?.startsWith('Required') ? 'validation' : 'review',
              feedback:
                feedback && !feedback.passed
                  ? formatValidationForCorrection(feedback)
                  : formatReviewFeedback(ctx.require(review)),
            },
          },
        );
      }
      return { action: 'correct', reasons };
    },
    // Without corrections, decide never answers 'correct' (it fails the run instead).
    next: corrections
      ? [
          { to: 'final-check', label: 'done', when: (d) => d.action === 'finish' },
          {
            to: 'prepare-correction',
            label: 'needs a correction',
            when: (d) => d.action === 'correct',
          },
        ]
      : 'final-check',
  });

  const finalCheck = step.validation({
    id: 'final-check',
    description: 'Re-check invariants before asking a human',
    validate: async (ctx) => {
      const issues: string[] = [];
      if (variant.validation && !ctx.require(validate).passed) {
        issues.push('The latest required validation did not pass');
      }
      if (
        variant.review &&
        ctx.visits('correct') === 0 &&
        ctx.require(reviewDecision).outcome !== 'approved'
      ) {
        issues.push('The review did not approve');
      }
      const checked = ctx.require(snapshot);
      const current = await workspaces.snapshot(requireWorkspace(ctx).taskId);
      if (current.tree !== checked.tree) {
        issues.push(
          `The files changed after the last ${variant.review ? 'validation or review' : 'validation'}`,
        );
      }
      if (current.headCommit !== checked.commit) {
        issues.push(
          `The branch moved (${checked.commit.slice(0, 12)} → ${current.headCommit.slice(0, 12)})`,
        );
      }
      if (current.summary.filesChanged === 0) issues.push('The implementation produced no changes');
      return { passed: issues.length === 0, issues };
    },
    next: variant.approval ? 'final-approval' : END,
  });

  const finalApproval = step.approval({
    id: 'final-approval',
    description: 'A human approves the final changes',
    request: (ctx) => approvalRequest(ctx),
    next: END,
  });

  const prepareCorrection = step.tool({
    id: 'prepare-correction',
    description: 'Collect validation failures and review findings for the correction',
    output: CorrectionRequestSchema,
    maxVisits: 1,
    run: (ctx) => {
      const report = variant.validation ? ctx.require(validate) : undefined;
      const decision = variant.review ? ctx.require(reviewDecision) : undefined;
      const reviewed = decision !== undefined && decision.outcome !== 'approved';
      const failed = report !== undefined && !report.passed;
      const source: 'validation' | 'review' = reviewed ? 'review' : 'validation';
      const parts = [
        ...(failed ? [formatValidationForCorrection(report)] : []),
        ...(reviewed ? [formatReviewFeedback(ctx.require(review))] : []),
      ];
      return {
        attempt: 1,
        maxAttempts: maxCorrections,
        source,
        feedback: parts.join('\n\n'),
        rounds: [
          {
            attempt: 1,
            after: 'implementation',
            source,
            summary: summarizeFindings(source, {
              ...(report && { report }),
              ...(reviewed && { review: ctx.require(review) }),
            }),
          },
        ],
      };
    },
    next: 'correct',
  });

  const correct = step.agent({
    id: 'correct',
    description: 'Correction agent addresses validation failures and review findings, once',
    agent: agents.corrector,
    ...model('corrector'),
    mode: 'write',
    maxVisits: 1,
    timeoutMs: timeouts.corrector,
    ...(continueSession && { sessionFrom: 'implement' }),
    prompt: promptFor('corrector'),
    next: afterChange,
  });

  const steps = [
    ...(variant.plan ? [plan] : []),
    implement,
    ...(variant.validation ? [validate] : []),
    snapshot,
    ...(variant.review ? [review, reviewDecision] : []),
    decide,
    finalCheck,
    ...(variant.approval ? [finalApproval] : []),
    ...(corrections ? [prepareCorrection, correct] : []),
  ];
  return defineWorkflow({
    id: variant.id,
    description: variant.description,
    input: FeatureInputSchema,
    output,
    steps,
    // plan, implement, review, review-decision, prepare, correct, final-check,
    // final-approval, plus validate, snapshot and decide per round.
    maxStepExecutions: 8 + rounds * 3,
    ...(variant.plan ? {} : { start: 'implement' }),
    result: (ctx) => {
      const workspace = requireWorkspace(ctx);
      const { diff: _diff, diffTruncated: _truncated, ...changes } = ctx.require(snapshot);
      return {
        taskId: workspace.taskId,
        branch: workspace.branch,
        baseCommit: workspace.baseCommit,
        headCommit: changes.commit,
        plan: variant.plan ? ctx.require(plan) : null,
        review: variant.review ? ctx.require(review) : null,
        validation: variant.validation ? ctx.require(validate) : null,
        changes,
        corrections: ctx.visits('correct'),
        approval: variant.approval ? ctx.require(finalApproval) : null,
      };
    },
  });
}

const VALIDATE_REF = { id: 'validate', outputSchema: ValidationRunReportSchema } as const;
const SNAPSHOT_REF = { id: 'snapshot', outputSchema: ChangeSnapshotSchema } as const;

/** Files whose change against the base differs from the previous round's. */
function changedSince(
  previous: ChangeSnapshot | undefined,
  current: WorkingSnapshot,
): WorkingSnapshot['files'] {
  const key = (f: {
    path: string;
    status: string;
    additions: number | null;
    deletions: number | null;
  }) => `${f.path}\0${f.status}\0${String(f.additions)}\0${String(f.deletions)}`;
  const before = new Set((previous?.files ?? []).map(key));
  const paths = new Set(current.files.map((f) => f.path));
  return [
    ...current.files.filter((f) => !before.has(key(f))),
    // Files the correction reverted to the base no longer appear in the diff.
    ...(previous?.files ?? [])
      .filter((f) => !paths.has(f.path))
      .map((f) => ({
        ...f,
        status: 'modified' as const,
        additions: null,
        deletions: null,
        binary: false,
      })),
  ];
}

/** The criteria a review is checked against: given ones, else the planner's, else none. */
function criteriaOf(
  ctx: WorkflowContext<FeatureInput>,
): Pick<ImplementationPlan, 'acceptanceCriteria'> {
  if (ctx.input.acceptanceCriteria) return { acceptanceCriteria: ctx.input.acceptanceCriteria };
  const plan = ctx.output({ id: 'plan', outputSchema: ImplementationPlanSchema });
  return { acceptanceCriteria: plan?.acceptanceCriteria ?? [] };
}

export type FeatureWorkflow = ReturnType<typeof createFeatureWorkflow>;

/**
 * A development workflow with any combination of stages (for experiments such
 * as benchmarks). The invariants are the same as for the named variants: each
 * agent step runs at most once, and approval is decided only by the approval
 * handler.
 */
export function createDevelopmentWorkflow(
  options: Omit<FeatureWorkflowOptions, 'validation'> & {
    readonly validation?: FeatureWorkflowOptions['validation'];
  },
  variant: DevelopmentVariant,
) {
  return buildDevelopmentWorkflow(options, variant, DevelopmentResultSchema);
}

/**
 * Deterministic: approves only when the reviewer approved, reported no
 * blocker/major findings, and assessed every expected criterion as met. A criterion the review skipped counts as
 * unmet (there is no second review to ask); unknown ids are ignored.
 */
export function decideReview(
  plan: Pick<ImplementationPlan, 'acceptanceCriteria'>,
  review: Review,
): ReviewDecision {
  const expected = plan.acceptanceCriteria.map((c) => c.id);
  const assessed = new Map(review.criteria.map((c) => [c.id, c.status]));
  const problems = expected
    .filter((id) => !assessed.has(id))
    .map((id) => `criterion ${id} was not assessed`);
  const blockingFindings = review.findings.filter((f) =>
    BLOCKING_SEVERITIES.has(f.severity),
  ).length;
  const unmetCriteria = expected.filter((id) => assessed.get(id) !== 'met');
  const approved =
    review.verdict === 'approve' && blockingFindings === 0 && unmetCriteria.length === 0;
  return {
    outcome: approved ? 'approved' : 'changes-requested',
    problems,
    blockingFindings,
    unmetCriteria,
  };
}

function requireWorkspace(ctx: WorkflowContext<FeatureInput>): RunWorkspace {
  if (!ctx.workspace) {
    throw new StepError('The feature workflow must run in an isolated workspace', {
      code: 'CONFIGURATION_ERROR',
    });
  }
  return ctx.workspace;
}

function approvalRequest(ctx: WorkflowContext<FeatureInput>) {
  const workspace = requireWorkspace(ctx);
  const snapshot = ctx.output({ id: 'snapshot', outputSchema: ChangeSnapshotSchema });
  const review = ctx.output({ id: 'review', outputSchema: ReviewSchema });
  const report = ctx.output({ id: 'validate', outputSchema: ValidationRunReportSchema });
  const corrections = ctx.visits('correct');
  const checks = report?.results.map((r) => `${r.id}: ${r.status}`).join(', ') ?? 'none';
  return {
    title: `Approve changes on ${workspace.branch}?`,
    summary: [
      `Requirements: ${ctx.input.title ?? ctx.input.requirements.slice(0, 200)}`,
      `Changes: ${String(snapshot?.summary.filesChanged ?? 0)} files, +${String(snapshot?.summary.additions ?? 0)}/-${String(snapshot?.summary.deletions ?? 0)}, at ${snapshot?.commit.slice(0, 12) ?? '?'} on ${workspace.branch} (base ${workspace.baseCommit.slice(0, 12)})`,
      `Validation: passed (${checks})`,
      `Review: ${review?.verdict ?? '?'}: ${review?.summary ?? ''}`,
      ...(corrections > 0 && review
        ? ['The correction after the review was validated, not reviewed again.']
        : []),
      `Corrections used: ${String(corrections)}`,
      `Worktree: ${workspace.path}`,
    ].join('\n'),
    details: {
      taskId: workspace.taskId,
      branch: workspace.branch,
      worktree: workspace.path,
      baseCommit: workspace.baseCommit,
      commit: snapshot?.commit ?? null,
      files: snapshot?.files ?? [],
      validation:
        report?.results.map((r) => ({ id: r.id, status: r.status, durationMs: r.durationMs })) ??
        [],
      review: review ?? null,
      corrections,
    },
  };
}
