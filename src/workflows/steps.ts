import { z } from 'zod';

import type { AgentExecutionMode } from '../core/agent/request.js';
import {
  ApprovalDecisionSchema,
  ValidationReportSchema,
  type AgentStep,
  type ApprovalStep,
  type ToolStep,
  type ValidationStep,
} from './workflow.js';

type Spec<TStep> = Omit<TStep, 'kind' | 'outputSchema'>;

type AgentSpec<TInput, TOut> = Omit<Spec<AgentStep<TInput, TOut>>, 'structured' | 'mode'> & {
  /** Default `read-only`. */
  readonly mode?: AgentExecutionMode;
};

export interface StepFactory<TInput> {
  /** Agent step with a structured-output contract. */
  agent<TOut>(spec: AgentSpec<TInput, TOut> & { output: z.ZodType<TOut> }): AgentStep<TInput, TOut>;
  /** Agent step whose output is the agent's final text. */
  agent(spec: AgentSpec<TInput, string> & { output?: undefined }): AgentStep<TInput, string>;
  /** Deterministic code with a typed, validated result. */
  tool<TOut>(
    spec: Spec<ToolStep<TInput, TOut>> & { output: z.ZodType<TOut> },
  ): ToolStep<TInput, TOut>;
  /** Deterministic check; fails the step (`VALIDATION_FAILED`) when not passed. */
  validation(spec: Spec<ValidationStep<TInput>>): ValidationStep<TInput>;
  /** Human approval gate; decided only by the engine's approval handler. */
  approval(spec: Spec<ApprovalStep<TInput>>): ApprovalStep<TInput>;
}

/**
 * Returns step constructors whose contexts are typed with the workflow input.
 *
 * ```ts
 * const step = stepsFor(Input);
 * const plan = step.agent({ id: 'plan', output: Plan, prompt: ({ input }) => `Plan ${input.task}` });
 * ```
 */
export function stepsFor<TInput>(_inputSchema?: z.ZodType<TInput>): StepFactory<TInput> {
  function agent(
    spec: AgentSpec<TInput, unknown> & { output?: z.ZodType },
  ): AgentStep<TInput, unknown> {
    const { output, mode, ...rest } = spec;
    return {
      ...rest,
      kind: 'agent',
      mode: mode ?? 'read-only',
      structured: output !== undefined,
      outputSchema: output ?? z.string(),
    };
  }

  return {
    agent: agent as StepFactory<TInput>['agent'],
    tool: ({ output, ...rest }) => ({ ...rest, kind: 'tool', outputSchema: output }),
    validation: (spec) => ({ ...spec, kind: 'validation', outputSchema: ValidationReportSchema }),
    approval: (spec) => ({ ...spec, kind: 'approval', outputSchema: ApprovalDecisionSchema }),
  };
}
