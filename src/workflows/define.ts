import type { z } from 'zod';

import { END, WorkflowError, type WorkflowDefinition, type WorkflowStep } from './workflow.js';

export const MAX_ATTEMPTS_LIMIT = 10;
export const DEFAULT_MAX_STEP_EXECUTIONS = 100;
export const MAX_STEP_EXECUTIONS_LIMIT = 1_000;

const ID_PATTERN = /^[a-z][a-z0-9-]*$/;

export interface WorkflowSpec<TInput, TOutput> {
  readonly id: string;
  readonly description?: string;
  readonly input: z.ZodType<TInput>;
  readonly output: z.ZodType<TOutput>;
  readonly steps: readonly WorkflowStep<TInput>[];
  readonly start?: string;
  readonly defaultAgent?: string;
  readonly maxStepExecutions?: number;
  readonly result: WorkflowDefinition<TInput, TOutput>['result'];
}

/**
 * Validates and freezes a workflow. All structural problems surface here, at
 * definition time, instead of mid-run: duplicate or malformed ids, unknown
 * transition targets, unbounded retries, invalid session references.
 */
export function defineWorkflow<TInput, TOutput>(
  spec: WorkflowSpec<TInput, TOutput>,
): WorkflowDefinition<TInput, TOutput> {
  const problems: string[] = [];
  const ids = new Set<string>();

  if (!ID_PATTERN.test(spec.id)) problems.push(`workflow id "${spec.id}" must match ${ID_PATTERN}`);
  if (spec.steps.length === 0) problems.push('a workflow needs at least one step');

  for (const step of spec.steps) {
    if (!ID_PATTERN.test(step.id)) problems.push(`step id "${step.id}" must match ${ID_PATTERN}`);
    if (ids.has(step.id)) problems.push(`duplicate step id "${step.id}"`);
    ids.add(step.id);
  }

  const isTarget = (target: string) => target === END || ids.has(target);
  const byId = new Map(spec.steps.map((s) => [s.id, s]));

  for (const step of spec.steps) {
    const where = `step "${step.id}"`;
    if (typeof step.next === 'string') {
      if (!isTarget(step.next)) problems.push(`${where}: unknown next target "${step.next}"`);
    } else if (step.next) {
      for (const rule of step.next) {
        if (!isTarget(rule.to)) problems.push(`${where}: unknown rule target "${rule.to}"`);
      }
    }
    if (step.onFailure !== undefined && !ids.has(step.onFailure)) {
      problems.push(`${where}: unknown onFailure target "${step.onFailure}"`);
    }
    if (step.onFailure === step.id && step.maxVisits === undefined) {
      problems.push(`${where}: routing failures to itself requires maxVisits`);
    }
    if (step.retry) {
      const { maxAttempts, delayMs } = step.retry;
      if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > MAX_ATTEMPTS_LIMIT) {
        problems.push(
          `${where}: retry.maxAttempts must be an integer from 1 to ${MAX_ATTEMPTS_LIMIT}`,
        );
      }
      if (delayMs !== undefined && (!Number.isFinite(delayMs) || delayMs < 0)) {
        problems.push(`${where}: retry.delayMs must be >= 0`);
      }
    }
    if (step.timeoutMs !== undefined && !(Number.isInteger(step.timeoutMs) && step.timeoutMs > 0)) {
      problems.push(`${where}: timeoutMs must be a positive integer`);
    }
    if (step.maxVisits !== undefined && !(Number.isInteger(step.maxVisits) && step.maxVisits > 0)) {
      problems.push(`${where}: maxVisits must be a positive integer`);
    }
    if (step.kind === 'agent' && step.sessionFrom !== undefined) {
      const source = byId.get(step.sessionFrom);
      if (source?.kind !== 'agent') {
        problems.push(`${where}: sessionFrom "${step.sessionFrom}" is not an agent step`);
      }
    }
  }

  const start = spec.start ?? spec.steps[0]?.id ?? '';
  if (spec.steps.length > 0 && !ids.has(start)) problems.push(`unknown start step "${start}"`);

  const maxStepExecutions = spec.maxStepExecutions ?? DEFAULT_MAX_STEP_EXECUTIONS;
  if (
    !Number.isInteger(maxStepExecutions) ||
    maxStepExecutions < 1 ||
    maxStepExecutions > MAX_STEP_EXECUTIONS_LIMIT
  ) {
    problems.push(`maxStepExecutions must be an integer from 1 to ${MAX_STEP_EXECUTIONS_LIMIT}`);
  }

  if (problems.length > 0) {
    throw new WorkflowError(
      'INVALID_DEFINITION',
      `Invalid workflow "${spec.id}":\n- ${problems.join('\n- ')}`,
      { details: { problems } },
    );
  }

  return Object.freeze({
    id: spec.id,
    ...(spec.description !== undefined && { description: spec.description }),
    inputSchema: spec.input,
    outputSchema: spec.output,
    steps: Object.freeze([...spec.steps]),
    start,
    ...(spec.defaultAgent !== undefined && { defaultAgent: spec.defaultAgent }),
    maxStepExecutions,
    result: spec.result,
  });
}
