import type { ValidationPlan } from '../../validation/authorization.js';
import {
  ValidationRunReportSchema,
  type ValidationRunner,
  type ValidationRunReport,
} from '../../validation/runner.js';
import type { ChangeSet } from '../../workspace/changes.js';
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

export const DEFAULT_MAX_CORRECTIONS = 3;
export const MAX_CORRECTIONS_LIMIT = 10;

/** What the workflow needs from workspace management (`WorkspaceManager` fits). */
export interface FeatureWorkspacePort {
  changes(taskId: string): Promise<ChangeSet>;
  diff(taskId: string): Promise<string>;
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
  /** Correction rounds after the first implementation. Default 3, max 10. */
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
  /** Identity of the harness's per-round commits on the task branch. */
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

const DEFAULT_AUTHOR = { name: 'codexclaude-harness', email: 'harness@localhost' };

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
  description: 'Plan, implement, validate, review and correct a feature in an isolated workspace',
  plan: true,
  review: true,
  validation: true,
  approval: true,
};

export const FIX_VARIANT: DevelopmentVariant = {
  id: 'bug-fix',
  description: 'Fix a bug in an isolated workspace, validate it and correct it within a budget',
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
 * Plan → implement → validate → review, with up to `maxCorrections`
 * correction rounds, then human approval.
 *
 * Every transition is a rule over validated output. The run succeeds only if
 * the latest validation passed, the latest review approved the exact commit
 * that is on the branch, and a human approved.
 */
export function createFeatureWorkflow(options: FeatureWorkflowOptions) {
  return buildDevelopmentWorkflow(options, FEATURE_VARIANT, FeatureResultSchema);
}

/**
 * Implement → validate, with up to `maxCorrections` correction rounds, then
 * commit. Succeeds only if the latest validation passed on the committed
 * result. No planner, no reviewer: inspect it with `harness diff`.
 */
export function createFixWorkflow(options: FeatureWorkflowOptions) {
  return buildDevelopmentWorkflow(options, FIX_VARIANT, DevelopmentResultSchema);
}

/**
 * One implementation turn, committed on the task branch. With `validate`,
 * the configured validation must pass (corrections per `maxCorrections`,
 * default 0).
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
      `maxCorrections must be an integer from 0 to ${String(MAX_CORRECTIONS_LIMIT)}`,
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

  const step = stepsFor(FeatureInputSchema);

  const plan = step.agent({
    id: 'plan',
    description: 'Planner analyses the repository and requirements',
    agent: agents.planner,
    ...model('planner'),
    mode: 'read-only',
    output: ImplementationPlanSchema,
    retry: { maxAttempts: 2 },
    timeoutMs: timeouts.planner,
    prompt: promptFor('planner'),
    next: 'implement',
  });

  const implement = step.agent({
    id: 'implement',
    description: 'Implementation agent changes the isolated workspace',
    agent: agents.implementer,
    ...model('implementer'),
    mode: 'write',
    // Only rate limits are retried: a write step may have partly applied changes.
    retry: { maxAttempts: 2, delayMs: 30_000, retryOn: (f) => f.code === 'RATE_LIMITED' },
    timeoutMs: timeouts.implementer,
    prompt: promptFor('implementer'),
    next: variant.validation ? 'validate' : 'snapshot',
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
    next: [
      { to: 'snapshot', label: 'checks passed', when: (report) => report.passed },
      { to: 'prepare-correction', label: 'checks failed', when: (report) => !report.passed },
    ],
  });

  const snapshot = step.tool({
    id: 'snapshot',
    description: 'Commit the round on the task branch and collect the diff',
    output: ChangeSnapshotSchema,
    maxVisits: rounds,
    run: async (ctx): Promise<ChangeSnapshot> => {
      const workspace = requireWorkspace(ctx);
      const round = ctx.visits('snapshot');
      await workspaces.commit(
        workspace.taskId,
        `${ctx.input.title ?? 'harness task'} (round ${String(round)})`,
        { author },
      );
      const changes = await workspaces.changes(workspace.taskId);
      const diff = await workspaces.diff(workspace.taskId);
      return {
        round,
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
    next: variant.review ? 'review' : 'final-check',
  });

  const review = step.agent({
    id: 'review',
    description: 'Independent reviewer, fresh session, read-only',
    agent: agents.reviewer,
    ...model('reviewer'),
    mode: 'read-only',
    output: ReviewSchema,
    // Contradictory or malformed reviews are INVALID_OUTPUT and asked again.
    retry: { maxAttempts: 2 },
    // One re-review per round if the review skipped acceptance criteria.
    maxVisits: rounds * 2,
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
    maxVisits: rounds * 2,
    run: (ctx) =>
      decideReview(
        // Criteria given with the task take precedence over the planner's.
        ctx.input.acceptanceCriteria
          ? { acceptanceCriteria: ctx.input.acceptanceCriteria }
          : ctx.require(plan),
        ctx.require(review),
        ctx.require(validate),
      ),
    next: [
      { to: 'final-check', label: 'approved', when: (d) => d.outcome === 'approved' },
      { to: 'review', label: 'review incomplete', when: (d) => d.outcome === 'review-invalid' },
      {
        to: 'prepare-correction',
        label: 'changes requested',
        when: (d) => d.outcome === 'changes-requested',
      },
    ],
  });

  const finalCheck = step.validation({
    id: 'final-check',
    description: 'Re-check invariants before asking a human',
    validate: async (ctx) => {
      const issues: string[] = [];
      if (variant.validation && !ctx.require(validate).passed) {
        issues.push('The latest required validation did not pass');
      }
      if (variant.review && ctx.require(reviewDecision).outcome !== 'approved')
        issues.push('The latest review did not approve');
      const reviewed = ctx.require(snapshot);
      const current = await workspaces.changes(requireWorkspace(ctx).taskId);
      if (current.headCommit !== reviewed.commit) {
        issues.push(
          `The branch moved after review (${reviewed.commit.slice(0, 12)} → ${current.headCommit.slice(0, 12)})`,
        );
      }
      if (current.summary.uncommitted) {
        issues.push(
          `Uncommitted changes appeared after the ${variant.review ? 'review' : 'commit'}`,
        );
      }
      if (current.summary.commitsAhead === 0) issues.push('The implementation produced no changes');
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
    description: 'Collect findings for the next correction, within the budget',
    output: CorrectionRequestSchema,
    maxVisits: rounds,
    run: (ctx) => {
      const report = ctx.require(validate);
      // Review only runs after passing validation, so a failed latest
      // validation is always the newer finding.
      let source: 'validation' | 'review';
      let feedback: string;
      if (!report.passed) {
        source = 'validation';
        feedback = formatValidationForCorrection(report);
      } else {
        const decision = ctx.require(reviewDecision);
        if (decision.outcome !== 'changes-requested') {
          throw new StepError(
            `Inconsistent state: correction requested after "${decision.outcome}"`,
            {
              code: 'STEP_ERROR',
            },
          );
        }
        source = 'review';
        feedback = formatReviewFeedback(ctx.require(review));
      }
      const used = ctx.visits('correct');
      if (used >= maxCorrections) {
        throw new StepError(
          `${source === 'validation' ? 'Required validation failed' : 'The review requested changes'} and all ${String(maxCorrections)} correction attempts are used`,
          { code: 'STEP_LIMIT_EXCEEDED', details: { source, feedback } },
        );
      }
      const previous = ctx.output({
        id: 'prepare-correction',
        outputSchema: CorrectionRequestSchema,
      });
      const summary = summarizeFindings(source, {
        report,
        ...(source === 'review' && { review: ctx.require(review) }),
      });
      return {
        attempt: used + 1,
        maxAttempts: maxCorrections,
        source,
        feedback,
        rounds: [
          ...(previous?.rounds ?? []),
          {
            attempt: used + 1,
            after: used === 0 ? 'implementation' : `correction ${String(used)}`,
            source,
            summary,
          },
        ],
      };
    },
    next: 'correct',
  });

  const correct = step.agent({
    id: 'correct',
    description: 'Correction agent addresses validation or review findings',
    agent: agents.corrector,
    ...model('corrector'),
    mode: 'write',
    maxVisits: Math.max(1, maxCorrections),
    retry: { maxAttempts: 2, delayMs: 30_000, retryOn: (f) => f.code === 'RATE_LIMITED' },
    timeoutMs: timeouts.corrector,
    ...(continueSession && { sessionFrom: 'implement' }),
    prompt: promptFor('corrector'),
    next: 'validate',
  });

  const corrections = variant.validation || variant.review;
  const steps = [
    ...(variant.plan ? [plan] : []),
    implement,
    ...(variant.validation ? [validate] : []),
    snapshot,
    ...(variant.review ? [review, reviewDecision] : []),
    finalCheck,
    ...(variant.approval ? [finalApproval] : []),
    ...(corrections ? [prepareCorrection, correct] : []),
  ];
  return defineWorkflow({
    id: variant.id,
    description: variant.description,
    // A review without a planner assesses the criteria given with the task.
    input:
      variant.review && !variant.plan
        ? FeatureInputSchema.refine((input) => input.acceptanceCriteria !== undefined, {
            error: `The ${variant.id} workflow reviews against given acceptance criteria; none were given`,
            path: ['acceptanceCriteria'],
          })
        : FeatureInputSchema,
    output,
    steps,
    // plan, implement, final-check, final-approval + per round at most:
    // validate, snapshot, 2× review, 2× decision, prepare, correct.
    maxStepExecutions: 4 + rounds * 8,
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

export type FeatureWorkflow = ReturnType<typeof createFeatureWorkflow>;

/**
 * A development workflow with any combination of stages (for experiments such
 * as benchmarks). The invariants are the same as for the named variants: a
 * review follows passing validation, a review without a planner needs given
 * acceptance criteria, and approval is decided only by the approval handler.
 */
export function createDevelopmentWorkflow(
  options: Omit<FeatureWorkflowOptions, 'validation'> & {
    readonly validation?: FeatureWorkflowOptions['validation'];
  },
  variant: DevelopmentVariant,
) {
  if (variant.review && !variant.validation) {
    throw new WorkflowError('INVALID_DEFINITION', 'A review needs validation to pass first');
  }
  return buildDevelopmentWorkflow(options, variant, DevelopmentResultSchema);
}

/** Deterministic: checks the review covers the plan and agrees with validation. */
export function decideReview(
  plan: Pick<ImplementationPlan, 'acceptanceCriteria'>,
  review: Review,
  validation: ValidationRunReport,
): ReviewDecision {
  const expected = plan.acceptanceCriteria.map((c) => c.id);
  const assessed = review.criteria.map((c) => c.id);
  const problems = [
    ...expected
      .filter((id) => !assessed.includes(id))
      .map((id) => `criterion ${id} was not assessed`),
    ...assessed.filter((id) => !expected.includes(id)).map((id) => `unknown criterion ${id}`),
  ];
  const blockingFindings = review.findings.filter((f) =>
    BLOCKING_SEVERITIES.has(f.severity),
  ).length;
  const unmetCriteria = review.criteria.filter((c) => c.status !== 'met').map((c) => c.id);
  if (problems.length > 0) {
    return { outcome: 'review-invalid', problems, blockingFindings, unmetCriteria };
  }
  if (!validation.passed) {
    // Unreachable through the workflow (review follows passing validation); never approve.
    return {
      outcome: 'changes-requested',
      problems: ['validation did not pass'],
      blockingFindings,
      unmetCriteria,
    };
  }
  return {
    outcome: review.verdict === 'approve' ? 'approved' : 'changes-requested',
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
      `Changes: ${String(snapshot?.summary.filesChanged ?? 0)} files, +${String(snapshot?.summary.additions ?? 0)}/-${String(snapshot?.summary.deletions ?? 0)} at ${snapshot?.commit.slice(0, 12) ?? '?'} (base ${workspace.baseCommit.slice(0, 12)})`,
      `Validation: passed (${checks})`,
      `Review: ${review?.verdict ?? '?'}: ${review?.summary ?? ''}`,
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
