import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { budgetUsage, exceededBudget, tightestBudget } from '../../src/orchestration/budget.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import {
  InMemoryWorkflowRunStore,
  type StepAttemptRecord,
} from '../../src/persistence/run-store.js';
import { MockAgentProvider, type MockReply } from '../../src/providers/mock/mock-provider.js';
import { defineWorkflow } from '../../src/workflows/define.js';
import { END } from '../../src/workflows/workflow.js';
import { stepsFor } from '../../src/workflows/steps.js';

const cwd = process.cwd();
const Input = z.object({ task: z.string() });
const step = stepsFor(Input);

/** work (agent) → check (validation, fails until `passAfter`) → fix (agent) → check … */
function loop(passAfter: number) {
  let checks = 0;
  const work = step.agent({ id: 'work', prompt: () => 'work', retry: { maxAttempts: 3 } });
  const check = step.validation({
    id: 'check',
    maxVisits: 10,
    onFailure: 'fix',
    next: END,
    validate: () => {
      checks += 1;
      return checks > passAfter
        ? { passed: true, issues: [] }
        : { passed: false, issues: ['nope'] };
    },
  });
  const fix = step.agent({ id: 'fix', prompt: () => 'fix', maxVisits: 10, next: 'check' });
  const recover = step.tool({ id: 'recover', output: z.string(), run: () => 'recovered' });
  return defineWorkflow({
    id: 'budget-loop',
    input: Input,
    output: z.string(),
    steps: [work, check, fix, recover],
    result: () => 'done',
    maxStepExecutions: 100,
  });
}

function engine(
  replies: MockReply[] | ((n: number) => MockReply),
  store = new InMemoryWorkflowRunStore(),
) {
  let n = 0;
  const agent = new MockAgentProvider({
    replies: typeof replies === 'function' ? () => replies(n++) : replies,
  });
  return {
    agent,
    store,
    engine: new WorkflowEngine({ agents: new AgentRegistry([agent]), store, defaultAgent: 'mock' }),
  };
}

describe('run budgets', () => {
  it('stops before an agent attempt beyond maxAgentAttempts, without entering recovery steps', async () => {
    const { engine: e, agent } = engine(() => ({ output: 'ok' }));
    const result = await e.run(
      loop(10),
      { task: 't' },
      { workingDirectory: cwd, budget: { maxAgentAttempts: 3 } },
    );
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.error).toMatchObject({
      code: 'BUDGET_EXCEEDED',
      stepId: 'fix',
      message: 'Budget exhausted: 3 of 3 agent attempts used',
    });
    expect(agent.calls).toHaveLength(3);
    expect(result.state.outputs['recover']).toBeUndefined();
    expect(result.state.budget).toEqual({ maxAgentAttempts: 3 });
  });

  it('counts retries as attempts', async () => {
    const rateLimited: MockReply = {
      error: { code: 'RATE_LIMITED', message: '429', retryable: true },
    };
    const { engine: e, agent } = engine([rateLimited, rateLimited, rateLimited]);
    const result = await e.run(
      loop(0),
      { task: 't' },
      { workingDirectory: cwd, budget: { maxAgentAttempts: 2 } },
    );
    expect(result.status === 'failed' && result.error.code).toBe('BUDGET_EXCEEDED');
    expect(agent.calls).toHaveLength(2);
  });

  it('enforces token and cost budgets where usage is reported', async () => {
    const usage = { inputTokens: 600, outputTokens: 400, costUsd: 0.4 };
    const tokens = await engine(() => ({ output: 'ok', usage })).engine.run(
      loop(10),
      { task: 't' },
      {
        workingDirectory: cwd,
        budget: { maxTokens: 2500 },
      },
    );
    expect(tokens.status === 'failed' && tokens.error.message).toBe(
      'Budget exhausted: 3000 of 2500 tokens used',
    );
    const cost = await engine(() => ({ output: 'ok', usage })).engine.run(
      loop(10),
      { task: 't' },
      {
        workingDirectory: cwd,
        budget: { maxCostUsd: 1 },
      },
    );
    expect(cost.status === 'failed' && cost.error.message).toBe(
      'Budget exhausted: $1.20 of $1.00 spent',
    );
    // Unreported usage is not counted (and is reported as such).
    const unmeasured = await engine(() => ({ output: 'ok' })).engine.run(
      loop(1),
      { task: 't' },
      {
        workingDirectory: cwd,
        budget: { maxTokens: 1 },
      },
    );
    expect(unmeasured.status).toBe('succeeded');
  });

  it('stops a run whose active time runs out, as a failure rather than a cancellation', async () => {
    const { engine: e } = engine([{ output: 'slow', delayMs: 10_000 }]);
    const started = Date.now();
    const result = await e.run(
      loop(0),
      { task: 't' },
      { workingDirectory: cwd, budget: { maxDurationMs: 1000 } },
    );
    expect(Date.now() - started).toBeLessThan(5000);
    expect(result.status).toBe('failed');
    if (result.status !== 'failed') return;
    expect(result.error).toMatchObject({
      code: 'BUDGET_EXCEEDED',
      stepId: 'work',
      details: { field: 'maxDurationMs' },
    });
    expect(result.state.activeMs).toBeGreaterThanOrEqual(900);
  });

  it('counts active time across resumes', async () => {
    const store = new InMemoryWorkflowRunStore();
    const first = engine(() => ({ output: 'ok' }), store);
    const approvals = () => ({ approved: false, deferred: true });
    const gate = step.approval({ id: 'gate', request: () => ({ title: 'ok?', summary: '' }) });
    const work = step.agent({ id: 'work', prompt: () => 'work' });
    const workflow = defineWorkflow({
      id: 'gated',
      input: Input,
      output: z.string(),
      steps: [gate, work],
      result: () => 'done',
    });
    const paused = await first.engine.run(
      workflow,
      { task: 't' },
      { workingDirectory: cwd, approvals, runId: 'r1' },
    );
    expect(paused.status).toBe('awaiting-approval');
    // Pretend the first activation already used almost all of the budget.
    const stored = await store.get('r1');
    if (!stored) throw new Error('missing');
    await store.save({ ...stored, activeMs: 5000 });
    const resumed = await first.engine.resume(workflow, 'r1', {
      approvals: () => ({ approved: true }),
      budget: { maxDurationMs: 5000 },
    });
    expect(resumed.status === 'failed' && resumed.error.code).toBe('BUDGET_EXCEEDED');
    expect(first.agent.calls).toHaveLength(0);
  });
});

describe('budget helpers', () => {
  const attempt = (usage?: StepAttemptRecord['agent']): StepAttemptRecord => ({
    stepId: 's',
    kind: 'agent',
    visit: 1,
    attempt: 1,
    status: 'succeeded',
    startedAt: '',
    finishedAt: '',
    ...(usage && { agent: usage }),
  });

  it('sums measurable usage and counts what was not measurable', () => {
    const usage = budgetUsage(
      [
        attempt({
          providerId: 'a',
          mode: 'write',
          usage: { inputTokens: 10, outputTokens: 5, costUsd: 0.1 },
        }),
        attempt({ providerId: 'b', mode: 'write', usage: { inputTokens: 1, outputTokens: 1 } }),
        attempt(),
        { ...attempt(), kind: 'tool' },
      ],
      42,
    );
    expect(usage).toEqual({
      agentAttempts: 3,
      activeMs: 42,
      tokens: 17,
      costUsd: 0.1,
      attemptsWithoutTokens: 1,
      attemptsWithoutCost: 2,
    });
    expect(exceededBudget({ maxTokens: 100 }, usage)).toBeUndefined();
  });

  it('takes the tightest of several budgets', () => {
    expect(
      tightestBudget({ maxTokens: 5, maxCostUsd: 2 }, undefined, {
        maxTokens: 3,
        maxAgentAttempts: 9,
      }),
    ).toEqual({
      maxTokens: 3,
      maxCostUsd: 2,
      maxAgentAttempts: 9,
    });
  });
});
