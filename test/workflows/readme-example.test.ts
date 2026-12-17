import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { defineWorkflow, END, stepsFor } from '../../src/index.js';

// Mirrors the example in README.md, run against mock agents.
const Input = z.object({ task: z.string() });
const Review = z.object({ approved: z.boolean(), issues: z.array(z.string()) });
const step = stepsFor(Input);

const implement = step.agent({
  id: 'implement',
  mode: 'write',
  prompt: (ctx) =>
    ctx.failure
      ? `Fix these review issues: ${JSON.stringify(ctx.failure.failure.details)}`
      : `Implement: ${ctx.input.task}`,
});
const review = step.agent({
  id: 'review',
  agent: 'codex',
  output: Review,
  retry: { maxAttempts: 2 },
  prompt: () => 'Review the uncommitted changes.',
  next: [{ to: END, when: (r) => r.approved }],
});
const gate = step.validation({
  id: 'gate',
  maxVisits: 3,
  onFailure: 'implement',
  validate: (ctx) => ({ passed: false, issues: ctx.require(review).issues }),
});

const workflow = defineWorkflow({
  id: 'implement-and-review',
  input: Input,
  output: Review,
  steps: [implement, review, gate],
  defaultAgent: 'claude-code',
  result: (ctx) => ctx.require(review),
});

function setup(reviews: { approved: boolean; issues: string[] }[]) {
  const claude = new MockAgentProvider({ id: 'claude-code' });
  const codex = new MockAgentProvider({
    id: 'codex',
    replies: reviews.map((r) => ({ structuredOutput: r })),
  });
  const engine = new WorkflowEngine({ agents: new AgentRegistry([claude, codex]) });
  const run = () =>
    engine.run(
      workflow,
      { task: 'Add input validation' },
      {
        workingDirectory: process.cwd(),
        allowWrite: true,
      },
    );
  return { claude, codex, run };
}

describe('README workflow example', () => {
  it('loops implement → review until the review approves', async () => {
    const { claude, run } = setup([
      { approved: false, issues: ['missing test'] },
      { approved: true, issues: [] },
    ]);
    const result = await run();
    expect(result).toMatchObject({ status: 'succeeded', output: { approved: true } });
    expect(claude.calls.map((c) => c.request.prompt)).toEqual([
      'Implement: Add input validation',
      'Fix these review issues: {"issues":["missing test"]}',
    ]);
    expect(claude.calls.every((c) => c.request.mode === 'write')).toBe(true);
  });

  it('gives up after three rejected reviews', async () => {
    const rejected = { approved: false, issues: ['still wrong'] };
    const { run } = setup([rejected, rejected, rejected, rejected]);
    const result = await run();
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'STEP_LIMIT_EXCEEDED', stepId: 'gate' },
    });
  });
});
