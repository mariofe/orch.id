import { z } from 'zod';

import type { AgentErrorCode } from '../core/agent/errors.js';
import type { AgentExecutionMode, ReasoningEffort } from '../core/agent/request.js';
import { HarnessError } from '../core/errors.js';
import type { ContextManifest } from '../context/types.js';
import type { StepAttemptRecord } from '../persistence/run-store.js';
import type { RunWorkspace } from '../workspace/lifecycle.js';

/**
 * Workflow definitions: *what* to run. Pure data plus small deterministic
 * functions written by developers. The engine (`src/orchestration/`) decides
 * *how* to run them.
 *
 * Control flow never comes from an LLM: transition targets are fixed when the
 * workflow is defined, and rules are boolean predicates over *validated*
 * outputs. Agent permissions (`mode`) are fixed per step, too.
 */

/** Transition target that ends the workflow. Cannot collide with a step id. */
export const END = '$end';

export type WorkflowErrorCode =
  /** The workflow definition is inconsistent (checked by `defineWorkflow`). */
  | 'INVALID_DEFINITION'
  /** The run input does not match the workflow's input schema. */
  | 'INVALID_INPUT'
  /** Run options don't fit the workflow (unknown agent, missing capability, …). */
  | 'CONFIGURATION_ERROR'
  /** A step needs a permission the run did not grant (e.g. write mode). */
  | 'PERMISSION_DENIED'
  /** A validation step reported issues. */
  | 'VALIDATION_FAILED'
  /** A human (or the default deny-all handler) rejected an approval gate. */
  | 'APPROVAL_REJECTED'
  /** A tool step's return value did not match its output schema. */
  | 'INVALID_STEP_OUTPUT'
  /** A tool or validation function threw. */
  | 'TOOL_FAILED'
  /** Developer-supplied step code (prompt builder, rule, result) threw. */
  | 'STEP_ERROR'
  /** A transition rule did not return a boolean. */
  | 'INVALID_TRANSITION'
  /** The workflow or a step exceeded its execution budget (loop guard). */
  | 'STEP_LIMIT_EXCEEDED'
  /** The run used up its budget (agent attempts, active time, tokens or cost). Never retried. */
  | 'BUDGET_EXCEEDED'
  /** The final result did not match the workflow's output schema. */
  | 'INVALID_WORKFLOW_OUTPUT'
  /** `resume`: no stored run with that id. */
  | 'RUN_NOT_FOUND'
  /** `resume`: the run finished, has no checkpoint, or the definition changed. */
  | 'NOT_RESUMABLE'
  /** The run is being executed by this or another process. */
  | 'RUN_LOCKED';

export type StepFailureCode = WorkflowErrorCode | AgentErrorCode;

/** Why a step attempt failed. Serialisable; stored in the run state. */
export interface StepFailure {
  readonly code: StepFailureCode;
  readonly message: string;
  /** Default retry policy retries only retryable failures (plus invalid agent output). */
  readonly retryable: boolean;
  readonly details?: Record<string, unknown> | undefined;
}

export class WorkflowError extends HarnessError {
  declare readonly code: WorkflowErrorCode;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: WorkflowErrorCode,
    message: string,
    options: ErrorOptions & { details?: Record<string, unknown> } = {},
  ) {
    super(code, message, options.cause === undefined ? undefined : { cause: options.cause });
    this.details = options.details;
  }
}

/**
 * Thrown by tool or validation code to fail a step with a specific code and
 * retry behaviour. Any other exception becomes a non-retryable `TOOL_FAILED`.
 */
export class StepError extends Error {
  readonly failure: StepFailure;

  constructor(
    message: string,
    options: {
      code?: StepFailureCode;
      retryable?: boolean;
      details?: Record<string, unknown>;
    } = {},
  ) {
    super(message);
    this.name = 'StepError';
    this.failure = {
      code: options.code ?? 'TOOL_FAILED',
      message,
      retryable: options.retryable ?? false,
      ...(options.details && { details: options.details }),
    };
  }
}

/** Anything that identifies a step and its output type. */
export interface StepRef<TOut> {
  readonly id: string;
  readonly outputSchema: z.ZodType<TOut>;
}

/** Read-only view of a run, given to step functions and rules. */
export interface WorkflowContext<TInput> {
  readonly runId: string;
  readonly workflowId: string;
  readonly input: TInput;
  /** Latest successful (validated) output of a step, if it has run. */
  output<T>(step: StepRef<T>): T | undefined;
  /** Like `output`, but throws if the step has not produced output yet. */
  require<T>(step: StepRef<T>): T;
  /** Copies of all attempt records so far (read-only history, e.g. token usage per turn). */
  attempts(): readonly StepAttemptRecord[];
  /** The provider session an agent step produced in this run, if any. */
  session(stepId: string): { readonly providerId: string; readonly sessionId: string } | undefined;
  /** How many times a step has been entered in this run. */
  visits(step: StepRef<unknown> | string): number;
  /** Directory agent steps run in (the task worktree when the run has a workspace). */
  readonly workingDirectory: string | undefined;
  /** The run's isolated Git workspace, if it has one. */
  readonly workspace: RunWorkspace | undefined;
  /** Set when this step was entered through another step's `onFailure`. */
  readonly failure: { readonly stepId: string; readonly failure: StepFailure } | undefined;
}

export interface StepContext<TInput> extends WorkflowContext<TInput> {
  /** 1-based attempt number within the current visit. */
  readonly attempt: number;
  /** Aborted on workflow cancellation or step timeout. */
  readonly signal: AbortSignal;
}

export interface RetryPolicy {
  /** Total attempts per visit, including the first. 1–10. */
  readonly maxAttempts: number;
  /** Fixed delay between attempts. */
  readonly delayMs?: number;
  /**
   * Which failures to retry. Default: `failure.retryable`, plus invalid agent
   * output (`INVALID_OUTPUT`, `INVALID_RESPONSE`). Never called for cancellation.
   */
  retryOn?(failure: StepFailure): boolean;
}

export interface TransitionRule<TInput, TOut> {
  /** Fixed target: a step id or `END`. Validated by `defineWorkflow`. */
  readonly to: string;
  /** Human-readable label, recorded with the transition. */
  readonly label?: string;
  /** Deterministic predicate over the step's validated output. */
  when(output: TOut, context: WorkflowContext<TInput>): boolean;
}

interface StepBase<TInput, TOut> extends StepRef<TOut> {
  readonly description?: string;
  /** Per-attempt timeout. */
  readonly timeoutMs?: number;
  readonly retry?: RetryPolicy;
  /** Max times this step may be entered in one run (loop guard). */
  readonly maxVisits?: number;
  /**
   * Where to go after success: a fixed target, or rules evaluated in order
   * (first match wins). Without a match: the next step in definition order,
   * or `END` after the last step.
   */
  readonly next?: string | readonly TransitionRule<TInput, TOut>[];
  /** Go here after a failure (once retries are exhausted) instead of failing the run. */
  readonly onFailure?: string;
}

/** A prompt with the record of the context that went into it. */
export interface AgentPrompt {
  readonly text: string;
  readonly context?: ContextManifest;
  /**
   * Start a new provider session even if `sessionFrom` has one, e.g. after
   * the context was compacted into the prompt. Developer code decides this;
   * it can only drop a session, never pick another one.
   */
  readonly freshSession?: boolean;
  /**
   * Continue the session of this step instead of the step's `sessionFrom`
   * (e.g. the latest correction rather than the original implementation).
   * Only honoured for steps that declare `sessionFrom`, and only for a
   * session of the same provider.
   */
  readonly sessionFrom?: string;
}
export type AgentPromptResult = string | AgentPrompt;

export interface AgentStep<TInput, TOut> extends StepBase<TInput, TOut> {
  readonly kind: 'agent';
  /** Provider id; falls back to the workflow's, then the engine's default agent. */
  readonly agent?: string;
  readonly model?: string;
  readonly effort?: ReasoningEffort;
  /** Fixed permission level. The run must allow writes for `write` steps. */
  readonly mode: AgentExecutionMode;
  /** True when `outputSchema` is sent to the agent as a structured-output contract. */
  readonly structured: boolean;
  /** Continue the agent session of an earlier agent step (same provider). */
  readonly sessionFrom?: string;
  /**
   * Builds the prompt. May be async, and may return the context manifest of a
   * `ContextBuilder` build, which the engine records with the attempt.
   */
  prompt(context: StepContext<TInput>): AgentPromptResult | Promise<AgentPromptResult>;
}

export interface ToolStep<TInput, TOut> extends StepBase<TInput, TOut> {
  readonly kind: 'tool';
  run(context: StepContext<TInput>): TOut | Promise<TOut>;
}

/** What a validation function returns. Validated at runtime. */
export const ValidationResultSchema = z.object({
  passed: z.boolean(),
  issues: z.array(z.string()).optional(),
  /**
   * Structured, plain-data details (e.g. a command validation report). Kept in
   * the step output and, on failure, in `failure.details` for recovery steps.
   */
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ValidationResult = z.input<typeof ValidationResultSchema>;

/** Output of a validation step. */
export const ValidationReportSchema = z.object({
  passed: z.boolean(),
  issues: z.array(z.string()),
  details: z.record(z.string(), z.unknown()).optional(),
});
export type ValidationReport = z.output<typeof ValidationReportSchema>;

export interface ValidationStep<TInput> extends StepBase<TInput, ValidationReport> {
  readonly kind: 'validation';
  validate(context: StepContext<TInput>): ValidationResult | Promise<ValidationResult>;
}

export interface ApprovalContent {
  readonly title: string;
  readonly summary: string;
  readonly details?: Record<string, unknown>;
}

/** Decision returned by an approval handler. Validated at runtime; anything else is a rejection. */
export const ApprovalDecisionSchema = z.object({
  approved: z.boolean(),
  approver: z.string().min(1).optional(),
  comment: z.string().optional(),
  /**
   * Not decided now (e.g. no one at a terminal): the run pauses in
   * `awaiting-approval`, its checkpoint intact, and `resume` asks again.
   * Only counts together with `approved: false`.
   */
  deferred: z.boolean().optional(),
});
export type ApprovalDecision = z.output<typeof ApprovalDecisionSchema>;

export interface ApprovalStep<TInput> extends StepBase<TInput, ApprovalDecision> {
  readonly kind: 'approval';
  request(context: StepContext<TInput>): ApprovalContent;
}

export type WorkflowStep<TInput> =
  | AgentStep<TInput, unknown>
  | ToolStep<TInput, unknown>
  | ValidationStep<TInput>
  | ApprovalStep<TInput>;

export type StepKind = WorkflowStep<unknown>['kind'];

export interface WorkflowDefinition<TInput, TOutput> {
  readonly id: string;
  readonly description?: string;
  readonly inputSchema: z.ZodType<TInput>;
  readonly outputSchema: z.ZodType<TOutput>;
  readonly steps: readonly WorkflowStep<TInput>[];
  /** First step. Default: the first in `steps`. */
  readonly start: string;
  /** Default provider id for agent steps that don't name one. */
  readonly defaultAgent?: string;
  /** Upper bound on step executions (visits) per run; guarantees termination. */
  readonly maxStepExecutions: number;
  /** Builds the workflow's output from step outputs; validated by `outputSchema`. */
  result(context: WorkflowContext<TInput>): unknown;
}
