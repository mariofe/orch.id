import path from 'node:path';

import { z } from 'zod';

/** `read-only`: the agent may inspect but not modify. `write`: it may edit the working directory. */
export const AgentExecutionModeSchema = z.enum(['read-only', 'write']);
export type AgentExecutionMode = z.infer<typeof AgentExecutionModeSchema>;

/**
 * Runtime validation for agent requests. Strict: unknown keys (typos such as
 * `cwd`) are rejected rather than silently ignored.
 */
export const AgentRequestSchema = z.strictObject({
  prompt: z.string().refine((s) => s.trim().length > 0, 'Prompt must not be empty'),
  /** Absolute path of the directory the agent works in. */
  workingDirectory: z
    .string()
    .min(1)
    .refine((p) => path.isAbsolute(p), 'Working directory must be an absolute path'),
  /** Provider-specific model name; the provider default is used when omitted. */
  model: z.string().min(1).optional(),
  /** Continue an existing provider session. */
  sessionId: z.string().min(1).optional(),
  mode: AgentExecutionModeSchema.default('read-only'),
  /**
   * Zod schema the agent's final answer must satisfy. It is converted to JSON
   * Schema for the provider, and the provider's answer is validated against it.
   */
  outputSchema: z.instanceof(z.ZodType).optional(),
  timeoutMs: z.number().int().positive().optional(),
  signal: z.instanceof(AbortSignal).optional(),
});

/** A validated request, as received by providers. */
export type AgentRequest = z.output<typeof AgentRequestSchema>;

/** What callers pass in. `T` is the type of the structured output, if any. */
export type AgentRequestInput<T = unknown> = Omit<
  z.input<typeof AgentRequestSchema>,
  'outputSchema'
> & {
  outputSchema?: z.ZodType<T> | undefined;
};
