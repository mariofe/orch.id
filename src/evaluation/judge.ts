import { z } from 'zod';

import { UNTRUSTED_DATA_RULE, wrapUntrusted } from '../context/framing.js';
import { executeAgent } from '../core/agent/execute.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import { redactSecrets } from '../core/redact.js';
import { text } from '../workflows/feature/schemas.js';
import type { BenchmarkTask } from './suite.js';
import type { JudgeResult } from './results.js';

/*
 * Optional, supplementary: an agent's opinion on whether each acceptance
 * criterion is met. It never decides success, completion or regressions;
 * reports show it separately, with its agreement with the deterministic
 * checks so you can tell how far to trust it. It runs read-only in a fresh
 * session, in the run's worktree (which never contains hidden files), and
 * sees the diff only as untrusted data.
 */

export const JudgeAnswerSchema = z.object({
  criteria: z
    .array(
      z.object({
        id: z.string(),
        verdict: z.enum(['met', 'not-met', 'unclear']),
        rationale: text(600),
      }),
    )
    .max(20),
});

export function judgePrompt(task: BenchmarkTask, diff: string): string {
  return [
    'You assess whether a code change satisfies acceptance criteria.',
    'Do not change anything. Read files if you need to. Answer only with the JSON asked for: one entry per criterion id, verdict met, not-met or unclear, and a one- or two-sentence rationale.',
    UNTRUSTED_DATA_RULE,
    '',
    'Task:',
    task.requirements,
    '',
    'Acceptance criteria:',
    ...task.acceptanceCriteria.map((c) => `- ${c.id}: ${c.description}`),
    '',
    'The change (git diff against the starting commit):',
    wrapUntrusted(redactSecrets(diff), { source: 'git-diff' }),
  ].join('\n');
}

export async function judgeRun(options: {
  readonly agents: AgentRegistry;
  readonly providerId: string;
  readonly model?: string;
  readonly task: BenchmarkTask;
  readonly diff: string;
  /** The run's worktree: never one containing hidden files. */
  readonly workingDirectory: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}): Promise<JudgeResult> {
  const provider = options.agents.find(options.providerId);
  const failed = (error: string): JudgeResult => ({
    providerId: options.providerId,
    status: 'failed',
    error,
    criteria: [],
    llmCalls: provider ? 1 : 0,
    tokens: null,
  });
  if (!provider) return failed('provider is not registered');
  const response = await executeAgent(provider, {
    prompt: judgePrompt(options.task, options.diff.slice(0, 80_000)),
    workingDirectory: options.workingDirectory,
    mode: 'read-only',
    outputSchema: JudgeAnswerSchema,
    timeoutMs: options.timeoutMs ?? 10 * 60_000,
    ...(options.model !== undefined && { model: options.model }),
    ...(options.signal && { signal: options.signal }),
  });
  const tokens = response.usage ? response.usage.inputTokens + response.usage.outputTokens : null;
  if (response.status !== 'succeeded' || !response.structuredOutput) {
    return { ...failed(response.error?.code ?? 'no answer'), tokens };
  }
  const known = new Set(options.task.acceptanceCriteria.map((c) => c.id));
  return {
    providerId: options.providerId,
    status: 'completed',
    error: null,
    // Unknown ids are dropped; missing ones count as unclear.
    criteria: options.task.acceptanceCriteria.map((c) => {
      const answer = response.structuredOutput?.criteria.find(
        (a) => a.id === c.id && known.has(a.id),
      );
      return {
        id: c.id,
        verdict: answer?.verdict ?? 'unclear',
        rationale: redactSecrets(answer?.rationale ?? 'not assessed'),
      };
    }),
    llmCalls: 1,
    tokens,
  };
}
