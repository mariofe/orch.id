import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { defineWorkflow } from '../../src/workflows/define.js';
import { END, StepError } from '../../src/workflows/workflow.js';
import { cwd, Input, implement, planAndImplement, setup, step, types } from './fixtures.js';

const safePlan = { structuredOutput: { steps: ['edit a.ts'], risky: false } };
const riskyPlan = { structuredOutput: { steps: ['drop table'], risky: true } };
const implemented = { structuredOutput: { changedFiles: ['a.ts'] } };

describe('WorkflowEngine: successful execution', () => {
  it('runs steps in order, validates contracts and returns typed output', async () => {
    const { engine, agent, events, runOptions, store } = setup({
      replies: [safePlan, implemented],
    });
    const result = await engine.run(planAndImplement, { task: 'add feature' }, runOptions());

    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded') return;
    const output: { planSteps: number; changedFiles: string[] } = result.output;
    expect(output).toEqual({ planSteps: 1, changedFiles: ['a.ts'] });

    // The approval gate is skipped: the "safe plan" rule matches.
    expect(agent.calls.map((c) => c.request.prompt)).toEqual([
      'Plan: add feature',
      'Implement: edit a.ts',
    ]);
    expect(types(events)).toEqual([
      'run-status',
      'step-started:plan',
      'step-succeeded:plan',
      'transition',
      'step-started:implement',
      'step-succeeded:implement',
      'transition',
      'run-status',
      'run-finished',
    ]);
    expect(result.state.transitions.map((t) => [t.from, t.to, t.reason])).toEqual([
      ['plan', 'implement', 'rule'],
      ['implement', END, 'default'],
    ]);
    expect(await store.get(result.runId)).toMatchObject({
      status: 'succeeded',
      output,
      stepExecutions: 2,
      outputs: { plan: safePlan.structuredOutput, implement: implemented.structuredOutput },
    });
  });

  it('passes step mode, structured contract and session continuity to the agent', async () => {
    const { engine, agent, runOptions } = setup({ replies: [safePlan, implemented] });
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    const [planCall, implementCall] = agent.calls;

    expect(planCall?.request.mode).toBe('read-only');
    expect(planCall?.outputJsonSchema).toMatchObject({ required: ['steps', 'risky'] });
    expect(implementCall?.request.mode).toBe('write');
    expect(implementCall?.request.sessionId).toBe('mock-session-1');
    expect(result.state.attempts.map((a) => a.agent?.providerId)).toEqual(['mock', 'mock']);
  });

  it('records agent events with step context', async () => {
    const { engine, events, runOptions } = setup({ replies: [safePlan, implemented] });
    await engine.run(planAndImplement, { task: 't' }, runOptions());
    const agentEvents = events.filter((e) => e.type === 'agent-event');
    expect(agentEvents.length).toBeGreaterThan(0);
    expect(agentEvents[0]).toMatchObject({ stepId: 'plan', attempt: 1, runId: 'run-1' });
  });

  it('uses text output for agent steps without a schema', async () => {
    const summarize = step.agent({ id: 'summarize', prompt: () => 'Summarize' });
    const workflow = defineWorkflow({
      id: 'summary',
      input: Input,
      output: z.string(),
      steps: [summarize],
      result: (ctx) => ctx.require(summarize),
    });
    const { engine, agent, runOptions } = setup({ replies: [{ output: 'all good' }] });
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'succeeded', output: 'all good' });
    expect(agent.lastCall?.outputJsonSchema).toBeUndefined();
  });
});

describe('WorkflowEngine: conditional transitions', () => {
  it('follows a matching rule to the approval gate', async () => {
    const { engine, runOptions } = setup(
      { replies: [riskyPlan, implemented] },
      { approvals: () => ({ approved: true, approver: 'alice' }) },
    );
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result.status).toBe('succeeded');
    expect(result.state.transitions.map((t) => [t.to, t.reason, t.label])).toEqual([
      ['approve', 'rule', 'risky plan'],
      ['implement', 'next', undefined],
      [END, 'default', undefined],
    ]);
    expect(result.state.outputs['approve']).toEqual({ approved: true, approver: 'alice' });
  });

  it('cannot be steered by agent output: only rule predicates decide', async () => {
    // The agent "asks" to jump to a step and escalate; the engine ignores both.
    const Decision = z.object({ verdict: z.enum(['ok', 'bad']), nextStep: z.string() });
    const review = step.agent({
      id: 'review',
      output: Decision,
      prompt: () => 'review',
      next: [{ to: 'reject', when: (out) => out.verdict === 'bad' }],
    });
    const accept = step.tool({
      id: 'accept',
      output: z.literal('accepted'),
      run: () => 'accepted' as const,
      next: END,
    });
    const reject = step.tool({
      id: 'reject',
      output: z.literal('rejected'),
      run: () => 'rejected' as const,
    });
    const workflow = defineWorkflow({
      id: 'review',
      input: Input,
      output: z.string(),
      steps: [review, accept, reject],
      result: (ctx) => ctx.output(accept) ?? ctx.output(reject),
    });
    const { engine, agent, runOptions } = setup({
      replies: [{ structuredOutput: { verdict: 'ok', nextStep: 'reject' } }],
    });
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'succeeded', output: 'accepted' });
    expect(agent.calls[0]?.request.mode).toBe('read-only');
  });

  it('fails with INVALID_TRANSITION when a rule returns a non-boolean', async () => {
    const first = step.tool({
      id: 'first',
      output: z.string(),
      run: () => 'x',
      next: [{ to: END, when: () => 'yes' as unknown as boolean }],
    });
    const workflow = defineWorkflow({
      id: 'bad-rule',
      input: Input,
      output: z.unknown(),
      steps: [first],
      result: () => null,
    });
    const { engine, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_TRANSITION', stepId: 'first' },
    });
  });

  it('fails with STEP_ERROR when a rule throws', async () => {
    const first = step.tool({
      id: 'first',
      output: z.string(),
      run: () => 'x',
      next: [
        {
          to: END,
          when: () => {
            throw new Error('bug');
          },
        },
      ],
    });
    const workflow = defineWorkflow({
      id: 'throwing-rule',
      input: Input,
      output: z.unknown(),
      steps: [first],
      result: () => null,
    });
    const { engine, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'failed', error: { code: 'STEP_ERROR' } });
  });
});

describe('WorkflowEngine: failed steps', () => {
  it('fails the run with the agent error and skips later steps', async () => {
    const { engine, agent, runOptions } = setup({
      replies: [
        { error: { code: 'AUTHENTICATION_FAILED', message: 'Not logged in', retryable: false } },
      ],
    });
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'AUTHENTICATION_FAILED', message: 'Not logged in', stepId: 'plan' },
    });
    expect(agent.calls).toHaveLength(1);
    expect(result.state.attempts).toMatchObject([{ stepId: 'plan', status: 'failed' }]);
  });

  it('routes failures via onFailure into a bounded fix loop', async () => {
    let checks = 0;
    const work = step.tool({ id: 'work', output: z.number(), run: () => 1 });
    const check = step.validation({
      id: 'check',
      onFailure: 'fix',
      maxVisits: 3,
      validate: () =>
        (checks += 1) < 3 ? { passed: false, issues: [`issue ${checks}`] } : { passed: true },
      next: END,
    });
    const fix = step.agent({
      id: 'fix',
      prompt: (ctx) => `Fix: ${String(ctx.failure?.failure.details?.['issues'])}`,
      next: 'check',
    });
    const workflow = defineWorkflow({
      id: 'fix-loop',
      input: Input,
      output: z.object({ passed: z.boolean() }),
      steps: [work, check, fix],
      result: (ctx) => ({ passed: ctx.require(check).passed }),
    });
    const { engine, agent, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());

    expect(result).toMatchObject({ status: 'succeeded', output: { passed: true } });
    expect(agent.calls.map((c) => c.request.prompt)).toEqual(['Fix: issue 1', 'Fix: issue 2']);
    expect(result.state.visits).toEqual({ work: 1, check: 3, fix: 2 });
  });

  it('stops an endless fix loop with STEP_LIMIT_EXCEEDED', async () => {
    const check = step.validation({
      id: 'check',
      onFailure: 'fix',
      maxVisits: 2,
      validate: () => ({ passed: false, issues: ['still broken'] }),
    });
    const fix = step.tool({ id: 'fix', output: z.null(), run: () => null, next: 'check' });
    const workflow = defineWorkflow({
      id: 'endless',
      input: Input,
      output: z.unknown(),
      steps: [check, fix],
      result: () => null,
    });
    const { engine, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'STEP_LIMIT_EXCEEDED', stepId: 'check' },
    });
  });

  it('enforces the global maxStepExecutions bound', async () => {
    const ping = step.tool({ id: 'ping', output: z.null(), run: () => null, next: 'pong' });
    const pong = step.tool({ id: 'pong', output: z.null(), run: () => null, next: 'ping' });
    const workflow = defineWorkflow({
      id: 'ping-pong',
      input: Input,
      output: z.unknown(),
      steps: [ping, pong],
      maxStepExecutions: 5,
      result: () => null,
    });
    const { engine, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'failed', error: { code: 'STEP_LIMIT_EXCEEDED' } });
    expect(result.state.stepExecutions).toBe(5);
  });

  it('reports tool exceptions as TOOL_FAILED, or with the StepError code', async () => {
    const run = async (fn: () => unknown) => {
      const only = step.tool({ id: 'only', output: z.unknown(), run: fn });
      const workflow = defineWorkflow({
        id: 'tool',
        input: Input,
        output: z.unknown(),
        steps: [only],
        result: () => null,
      });
      return setup().engine.run(workflow, { task: 't' }, { workingDirectory: cwd });
    };
    expect(
      await run(() => {
        throw new Error('disk full');
      }),
    ).toMatchObject({
      error: { code: 'TOOL_FAILED', message: 'Step "only" threw: disk full' },
    });
    expect(
      await run(() => {
        throw new StepError('tests failed', { code: 'VALIDATION_FAILED', details: { failed: 2 } });
      }),
    ).toMatchObject({ error: { code: 'VALIDATION_FAILED', details: { failed: 2 } } });
  });

  it('reports prompt builder exceptions as STEP_ERROR', async () => {
    const broken = step.agent({
      id: 'broken',
      prompt: () => {
        throw new Error('oops');
      },
    });
    const workflow = defineWorkflow({
      id: 'broken',
      input: Input,
      output: z.unknown(),
      steps: [broken],
      result: () => null,
    });
    const { engine, agent, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ error: { code: 'STEP_ERROR' } });
    expect(agent.calls).toHaveLength(0);
  });

  it('fails with INVALID_WORKFLOW_OUTPUT when the result breaks the output contract', async () => {
    const only = step.tool({ id: 'only', output: z.number(), run: () => 1 });
    const workflow = defineWorkflow({
      id: 'bad-result',
      input: Input,
      output: z.object({ n: z.string() }),
      steps: [only],
      result: (ctx) => ({ n: ctx.require(only) }),
    });
    const result = await setup().engine.run(workflow, { task: 't' }, { workingDirectory: cwd });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'INVALID_WORKFLOW_OUTPUT' } });
  });
});

describe('WorkflowEngine: retries', () => {
  const retryingPlan = (maxAttempts: number, extra: object = {}) =>
    defineWorkflow({
      id: 'retrying',
      input: Input,
      output: z.array(z.string()),
      steps: [
        step.agent({
          id: 'plan',
          output: z.object({ steps: z.array(z.string()) }),
          prompt: () => 'plan',
          retry: { maxAttempts, ...extra },
        }),
      ],
      result: (ctx) =>
        ctx.output({ id: 'plan', outputSchema: z.object({ steps: z.array(z.string()) }) })?.steps,
    });
  const rateLimited = { error: { code: 'RATE_LIMITED' as const, message: '429', retryable: true } };
  const ok = { structuredOutput: { steps: ['a'] } };

  it('retries retryable failures and succeeds', async () => {
    const { engine, agent, events, runOptions } = setup({
      replies: [rateLimited, rateLimited, ok],
    });
    const result = await engine.run(retryingPlan(3), { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'succeeded', output: ['a'] });
    expect(agent.calls).toHaveLength(3);
    expect(result.state.attempts.map((a) => [a.attempt, a.status])).toEqual([
      [1, 'failed'],
      [2, 'failed'],
      [3, 'succeeded'],
    ]);
    expect(events.filter((e) => e.type === 'step-retrying')).toHaveLength(2);
    expect(events.find((e) => e.type === 'step-failed')).toMatchObject({ willRetry: true });
  });

  it('gives up after maxAttempts', async () => {
    const { engine, agent, runOptions } = setup({ replies: [rateLimited, rateLimited, ok] });
    const result = await engine.run(retryingPlan(2), { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'failed', error: { code: 'RATE_LIMITED' } });
    expect(agent.calls).toHaveLength(2);
  });

  it('does not retry non-retryable failures by default', async () => {
    const { engine, agent, runOptions } = setup({
      replies: [{ error: { code: 'MODEL_UNAVAILABLE', message: 'no', retryable: false } }, ok],
    });
    const result = await engine.run(retryingPlan(3), { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'failed', error: { code: 'MODEL_UNAVAILABLE' } });
    expect(agent.calls).toHaveLength(1);
  });

  it('honours a custom retryOn and the retry delay', async () => {
    const { engine, agent, runOptions } = setup({
      replies: [{ error: { code: 'PROVIDER_FAILURE', message: 'flaky', retryable: false } }, ok],
    });
    const started = Date.now();
    const result = await engine.run(
      retryingPlan(2, {
        delayMs: 30,
        retryOn: (f: { code: string }) => f.code === 'PROVIDER_FAILURE',
      }),
      { task: 't' },
      runOptions(),
    );
    expect(result.status).toBe('succeeded');
    expect(agent.calls).toHaveLength(2);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25);
  });

  it('retries step timeouts', async () => {
    let calls = 0;
    const slow = step.tool({
      id: 'slow',
      output: z.string(),
      timeoutMs: 20,
      retry: { maxAttempts: 2 },
      run: () => ((calls += 1) === 1 ? new Promise<string>(() => undefined) : 'fast'),
    });
    const workflow = defineWorkflow({
      id: 'timeouts',
      input: Input,
      output: z.string(),
      steps: [slow],
      result: (c) => c.require(slow),
    });
    const { engine, runOptions } = setup();
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'succeeded', output: 'fast' });
    expect(result.state.attempts[0]).toMatchObject({
      status: 'failed',
      failure: { code: 'TIMEOUT' },
    });
  });

  it('fails with TIMEOUT when the only attempt times out', async () => {
    const slow = step.tool({
      id: 'slow',
      output: z.string(),
      timeoutMs: 10,
      run: () => new Promise<string>(() => undefined),
    });
    const workflow = defineWorkflow({
      id: 'timeout',
      input: Input,
      output: z.unknown(),
      steps: [slow],
      result: () => null,
    });
    const result = await setup().engine.run(workflow, { task: 't' }, { workingDirectory: cwd });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'TIMEOUT', stepId: 'slow' } });
  });

  it('applies step timeouts to agent steps', async () => {
    const slowAgent = step.agent({ id: 'slow', prompt: () => 'x', timeoutMs: 20 });
    const workflow = defineWorkflow({
      id: 'slow-agent',
      input: Input,
      output: z.unknown(),
      steps: [slowAgent],
      result: () => null,
    });
    const { engine, runOptions } = setup({ replies: [{ delayMs: 5_000 }] });
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'failed', error: { code: 'TIMEOUT' } });
  });
});

describe('WorkflowEngine: invalid structured responses', () => {
  it('fails with INVALID_OUTPUT when the agent breaks the contract', async () => {
    const { engine, runOptions } = setup({
      replies: [{ structuredOutput: { steps: [], risky: 'maybe' } }],
    });
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'INVALID_OUTPUT', stepId: 'plan' },
    });
    expect(result.state.outputs).toEqual({});
  });

  it('fails with INVALID_OUTPUT when the agent returns no structured output', async () => {
    const { engine, runOptions } = setup({ replies: [{ output: 'just text' }] });
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result).toMatchObject({ error: { code: 'INVALID_OUTPUT' } });
  });

  it('retries invalid output by default when retries are configured', async () => {
    const plan = step.agent({
      id: 'plan',
      output: z.object({ ok: z.literal(true) }),
      prompt: () => 'p',
      retry: { maxAttempts: 2 },
    });
    const workflow = defineWorkflow({
      id: 'retry-invalid',
      input: Input,
      output: z.unknown(),
      steps: [plan],
      result: (c) => c.require(plan),
    });
    const { engine, agent, runOptions } = setup({
      replies: [{ structuredOutput: { ok: 'yes' } }, { structuredOutput: { ok: true } }],
    });
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result).toMatchObject({ status: 'succeeded', output: { ok: true } });
    expect(agent.calls).toHaveLength(2);
  });

  it('fails with INVALID_STEP_OUTPUT when a tool breaks its contract', async () => {
    const tool = step.tool({
      id: 'count',
      output: z.number(),
      run: () => 'seven' as unknown as number,
    });
    const workflow = defineWorkflow({
      id: 'bad-tool',
      input: Input,
      output: z.unknown(),
      steps: [tool],
      result: () => null,
    });
    const result = await setup().engine.run(workflow, { task: 't' }, {});
    expect(result).toMatchObject({ error: { code: 'INVALID_STEP_OUTPUT', stepId: 'count' } });
  });

  it('rejects a malformed validation result', async () => {
    const check = step.validation({
      id: 'check',
      validate: () => ({ passed: 'yes' }) as unknown as { passed: boolean },
    });
    const workflow = defineWorkflow({
      id: 'bad-check',
      input: Input,
      output: z.unknown(),
      steps: [check],
      result: () => null,
    });
    const result = await setup().engine.run(workflow, { task: 't' }, {});
    expect(result).toMatchObject({ error: { code: 'INVALID_STEP_OUTPUT' } });
  });
});

describe('WorkflowEngine: cancellation', () => {
  it('cancels a running agent step via AbortSignal', async () => {
    const controller = new AbortController();
    const { engine, events, runOptions } = setup({ replies: [{ delayMs: 5_000 }] });
    const pending = engine.run(
      planAndImplement,
      { task: 't' },
      runOptions({ signal: controller.signal }),
    );
    setTimeout(() => {
      controller.abort();
    }, 10);
    const result = await pending;
    expect(result.status).toBe('canceled');
    expect(result.state).toMatchObject({ status: 'canceled', currentStepId: 'plan' });
    expect(result.state.attempts).toMatchObject([{ stepId: 'plan', status: 'canceled' }]);
    expect(events.at(-1)).toMatchObject({ type: 'run-finished', status: 'canceled' });
  });

  it('cancels via engine.cancel(runId)', async () => {
    const { engine, runOptions } = setup({ replies: [{ delayMs: 5_000 }] });
    const pending = engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(engine.activeRuns()).toEqual(['run-1']);
    setTimeout(() => engine.cancel('run-1'), 10);
    expect((await pending).status).toBe('canceled');
    expect(engine.activeRuns()).toEqual([]);
    expect(engine.cancel('run-1')).toBe(false);
  });

  it('does not start any step when the signal is already aborted', async () => {
    const { engine, agent, runOptions } = setup();
    const result = await engine.run(
      planAndImplement,
      { task: 't' },
      runOptions({ signal: AbortSignal.abort() }),
    );
    expect(result.status).toBe('canceled');
    expect(result.state.stepExecutions).toBe(0);
    expect(agent.calls).toHaveLength(0);
  });

  it('cancels a hanging tool step without waiting for it', async () => {
    const hang = step.tool({
      id: 'hang',
      output: z.null(),
      run: () => new Promise<null>(() => undefined),
    });
    const workflow = defineWorkflow({
      id: 'hang',
      input: Input,
      output: z.unknown(),
      steps: [hang],
      result: () => null,
    });
    const { engine } = setup();
    const controller = new AbortController();
    const pending = engine.run(workflow, { task: 't' }, { signal: controller.signal });
    setTimeout(() => {
      controller.abort();
    }, 10);
    expect((await pending).status).toBe('canceled');
  });

  it('cancels while waiting for approval', async () => {
    const controller = new AbortController();
    const statuses: string[] = [];
    const { engine, runOptions } = setup(
      { replies: [riskyPlan] },
      {
        approvals: (_req, signal) =>
          new Promise((_, reject) => {
            signal.addEventListener('abort', () => {
              reject(new Error('aborted'));
            });
          }),
      },
    );
    const pending = engine.run(
      planAndImplement,
      { task: 't' },
      runOptions({
        signal: controller.signal,
        onEvent: (e) => {
          if (e.type === 'run-status') statuses.push(e.to);
          if (e.type === 'approval-requested') controller.abort();
        },
      }),
    );
    const result = await pending;
    expect(result.status).toBe('canceled');
    expect(statuses).toEqual(['running', 'awaiting-approval', 'canceled']);
  });

  it('cancels during a retry delay', async () => {
    const controller = new AbortController();
    const flaky = step.tool({
      id: 'flaky',
      output: z.null(),
      retry: { maxAttempts: 3, delayMs: 5_000 },
      run: () => {
        throw new StepError('flaky', { retryable: true });
      },
    });
    const workflow = defineWorkflow({
      id: 'flaky',
      input: Input,
      output: z.unknown(),
      steps: [flaky],
      result: () => null,
    });
    const { engine } = setup();
    const pending = engine.run(
      workflow,
      { task: 't' },
      {
        signal: controller.signal,
        onEvent: (e) => {
          if (e.type === 'step-retrying') controller.abort();
        },
      },
    );
    const result = await pending;
    expect(result.status).toBe('canceled');
    expect(result.state.attempts).toHaveLength(1);
  });
});

describe('WorkflowEngine: approvals', () => {
  it('rejects by default (no handler configured)', async () => {
    const { engine, runOptions } = setup({ replies: [riskyPlan] });
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'APPROVAL_REJECTED', stepId: 'approve' },
    });
  });

  it('passes the request to the handler and treats invalid decisions as rejection', async () => {
    const requests: unknown[] = [];
    const { engine, runOptions } = setup(
      { replies: [riskyPlan] },
      {
        approvals: (request) => {
          requests.push(request);
          return { approved: 'sure' } as unknown as { approved: boolean };
        },
      },
    );
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(requests).toEqual([
      expect.objectContaining({
        runId: 'run-1',
        stepId: 'approve',
        title: 'Risky plan',
        summary: 'drop table',
      }),
    ]);
    expect(result).toMatchObject({ error: { code: 'APPROVAL_REJECTED' } });
    expect(result.status === 'failed' && result.error.message).toContain('invalid decision');
  });

  it('treats a throwing handler as rejection', async () => {
    const { engine, runOptions } = setup(
      { replies: [riskyPlan] },
      {
        approvals: () => {
          throw new Error('UI offline');
        },
      },
    );
    const result = await engine.run(planAndImplement, { task: 't' }, runOptions());
    expect(result.status === 'failed' && result.error.message).toContain('UI offline');
  });
});

describe('WorkflowEngine: agent selection and permissions', () => {
  it('uses step, override, workflow and engine defaults in that order', async () => {
    const other = new MockAgentProvider({ id: 'other', replies: [implemented] });
    const { engine, agent, runOptions } = setup({ replies: [safePlan] }, { extraAgents: [other] });
    const withOverride = { ...runOptions(), agentOverrides: { implement: 'other' } };
    // implement uses sessionFrom: plan, so switching providers is a configuration error...
    await expect(engine.run(planAndImplement, { task: 't' }, withOverride)).rejects.toMatchObject({
      code: 'CONFIGURATION_ERROR',
    });
    // ...but a step without session continuity can be redirected.
    const solo = step.agent({ id: 'solo', agent: 'mock', prompt: () => 'x' });
    const workflow = defineWorkflow({
      id: 'solo',
      input: Input,
      output: z.unknown(),
      steps: [solo],
      result: () => null,
    });
    await engine.run(
      workflow,
      { task: 't' },
      { ...runOptions(), agentOverrides: { solo: 'other' } },
    );
    expect(other.calls).toHaveLength(1);
    expect(agent.calls).toHaveLength(0);
  });

  it('falls back to the workflow default agent', async () => {
    const other = new MockAgentProvider({ id: 'other' });
    const free = step.agent({ id: 'free', prompt: () => 'x' });
    const workflow = defineWorkflow({
      id: 'wf',
      input: Input,
      output: z.unknown(),
      steps: [free],
      defaultAgent: 'other',
      result: () => null,
    });
    const { engine, runOptions } = setup({}, { extraAgents: [other] });
    await engine.run(workflow, { task: 't' }, runOptions());
    expect(other.calls).toHaveLength(1);
  });

  it('refuses write steps unless the run allows writes', async () => {
    const { engine, agent } = setup();
    await expect(
      engine.run(planAndImplement, { task: 't' }, { workingDirectory: cwd }),
    ).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(agent.calls).toHaveLength(0);
  });

  it.each([
    [{ writeMode: false }, 'write mode'],
    [{ structuredOutput: false }, 'structured output'],
    [{ sessionResume: false }, 'session resume'],
  ])('rejects agents lacking capabilities (%o)', async (capabilities, what) => {
    const { engine, runOptions } = setup({ capabilities });
    await expect(engine.run(planAndImplement, { task: 't' }, runOptions())).rejects.toThrow(what);
  });

  it('rejects unknown agents, bad overrides and missing working directories before running', async () => {
    const { engine, runOptions } = setup();
    await expect(
      engine.run(
        planAndImplement,
        { task: 't' },
        { ...runOptions(), agentOverrides: { plan: 'ghost' } },
      ),
    ).rejects.toThrow(/unknown agent "ghost"/);
    await expect(
      engine.run(
        planAndImplement,
        { task: 't' },
        { ...runOptions(), agentOverrides: { approve: 'mock' } },
      ),
    ).rejects.toThrow(/not an agent step/);
    await expect(
      engine.run(
        planAndImplement,
        { task: 't' },
        { allowWrite: true, workingDirectory: 'relative' },
      ),
    ).rejects.toThrow(/workingDirectory/);
    const noDefault = new WorkflowEngine({ agents: new AgentRegistry() });
    await expect(noDefault.run(planAndImplement, { task: 't' }, runOptions())).rejects.toThrow(
      /No agent configured/,
    );
  });

  it('rejects invalid input', async () => {
    const { engine, runOptions } = setup();
    await expect(engine.run(planAndImplement, { task: '' }, runOptions())).rejects.toMatchObject({
      code: 'INVALID_INPUT',
    });
  });

  it('isolates event listener errors', async () => {
    const { engine } = setup({ replies: [safePlan, implemented] });
    const result = await engine.run(
      planAndImplement,
      { task: 't' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        onEvent: () => {
          throw new Error('listener bug');
        },
      },
    );
    expect(result.status).toBe('succeeded');
  });

  it('exposes the step type of implement for typed contexts', () => {
    expect(implement.mode).toBe('write');
  });

  it('passes the step timeout to the agent so provider defaults cannot cut it short', async () => {
    const long = step.agent({ id: 'long', prompt: () => 'x', timeoutMs: 45 * 60_000 });
    const plain = step.agent({ id: 'plain', prompt: () => 'y' });
    const workflow = defineWorkflow({
      id: 'timeouts',
      input: Input,
      output: z.unknown(),
      steps: [long, plain],
      result: () => null,
    });
    const { engine, agent, runOptions } = setup({ fallbackReply: { output: 'ok' } });
    await engine.run(workflow, { task: 't' }, runOptions());
    expect(agent.calls[0]?.request.timeoutMs).toBe(45 * 60_000);
    expect(agent.calls[1]?.request.timeoutMs).not.toBe(45 * 60_000);
  });

  it('accepts async prompts with a context manifest and records it with the attempt', async () => {
    const manifest = {
      role: 'implementer' as const,
      stage: 'second',
      session: { mode: 'fresh' as const },
      budget: { maxTokens: 1000, usedTokens: 10 },
      tokenEstimator: { name: 'heuristic', exact: false },
      entries: [],
      builtAt: '2026-12-18T00:00:00.000Z',
    };
    const seen: unknown[] = [];
    const first = step.agent({ id: 'first', prompt: () => 'one' });
    const second = step.agent({
      id: 'second',
      prompt: async (ctx) => {
        seen.push(ctx.session('first'), ctx.session('missing'));
        await Promise.resolve();
        return { text: 'two', context: manifest };
      },
    });
    const workflow = defineWorkflow({
      id: 'ctx',
      input: Input,
      output: z.unknown(),
      steps: [first, second],
      result: () => null,
    });
    const { engine, agent, runOptions } = setup({
      fallbackReply: { output: 'ok', sessionId: 'sess-1' },
    });
    const result = await engine.run(workflow, { task: 't' }, runOptions());

    expect(agent.calls.map((c) => c.request.prompt)).toEqual(['one', 'two']);
    expect(seen).toEqual([{ providerId: agent.id, sessionId: 'sess-1' }, undefined]);
    expect(result.state.attempts.map((a) => a.context)).toEqual([undefined, manifest]);
  });

  it('fails the step when an async prompt builder rejects', async () => {
    const broken = step.agent({ id: 'broken', prompt: () => Promise.reject(new Error('budget')) });
    const workflow = defineWorkflow({
      id: 'broken',
      input: Input,
      output: z.unknown(),
      steps: [broken],
      result: () => null,
    });
    const { engine, agent, runOptions } = setup({ fallbackReply: { output: 'ok' } });
    const result = await engine.run(workflow, { task: 't' }, runOptions());
    expect(result.status).toBe('failed');
    expect(agent.calls).toHaveLength(0);
  });

  it('uses a per-run approval handler over the engine default', async () => {
    const { engine, runOptions } = setup({ replies: [riskyPlan, implemented] });
    const result = await engine.run(
      planAndImplement,
      { task: 't' },
      runOptions({ approvals: () => ({ approved: true }) }),
    );
    expect(result.status).toBe('succeeded');
  });
});
