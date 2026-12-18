import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import type { ApprovalHandler } from '../../src/orchestration/approvals.js';
import type { WorkflowEvent } from '../../src/orchestration/events.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import {
  FileCancellationRequests,
  InMemoryCancellationRequests,
} from '../../src/persistence/cancellation.js';
import { FileWorkflowRunStore } from '../../src/persistence/run-store.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { cwd, planAndImplement, types } from './fixtures.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'harness-defer-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/** One "process": its own engine over the shared state directory. */
function processOn(
  options: { implementDelayMs?: number; isAlive?: (pid: number) => boolean } = {},
) {
  const agent = new MockAgentProvider({
    replies: (request) =>
      request.prompt.startsWith('Plan:')
        ? { structuredOutput: { steps: ['a'], risky: true } }
        : {
            structuredOutput: { changedFiles: ['src/a.ts'] },
            ...(options.implementDelayMs !== undefined && { delayMs: options.implementDelayMs }),
          },
  });
  const store = new FileWorkflowRunStore(path.join(dir, 'runs'), {
    ...(options.isAlive && { isAlive: options.isAlive }),
  });
  const engine = new WorkflowEngine({
    agents: new AgentRegistry([agent]),
    store,
    defaultAgent: agent.id,
    generateRunId: () => 'run-1',
    cancellations: new FileCancellationRequests(path.join(dir, 'cancel')),
    cancelPollMs: 20,
  });
  const events: WorkflowEvent[] = [];
  return { agent, store, engine, events };
}

const defer: ApprovalHandler = () => ({ approved: false, deferred: true });
const approve: ApprovalHandler = () => ({ approved: true, approver: 'test' });

describe('deferred approvals', () => {
  it('pause the run at the gate, record no decision, and resume there', async () => {
    const first = processOn();
    const paused = await first.engine.run(
      planAndImplement,
      { task: 'x' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: defer,
        onEvent: (e) => first.events.push(e),
      },
    );
    expect(paused.status).toBe('awaiting-approval');
    expect(paused.status === 'awaiting-approval' && paused.stepId).toBe('approve');
    expect(types(first.events)).toContain('run-paused:approve');
    expect(types(first.events)).not.toContain('run-finished');
    const stored = await first.store.get('run-1');
    expect(stored?.status).toBe('awaiting-approval');
    expect(stored?.resumePoint).toMatchObject({ stepId: 'approve' });
    expect(stored?.attempts.filter((a) => a.stepId === 'approve')).toEqual([]);
    expect(first.agent.calls).toHaveLength(1);

    // Deferring again keeps it paused; approving continues without re-planning.
    const second = processOn();
    expect(
      (
        await second.engine.resume(planAndImplement, 'run-1', {
          allowWrite: true,
          approvals: defer,
        })
      ).status,
    ).toBe('awaiting-approval');
    const done = await second.engine.resume(planAndImplement, 'run-1', {
      allowWrite: true,
      approvals: approve,
    });
    expect(done.status).toBe('succeeded');
    expect(second.agent.calls.map((c) => c.request.prompt.slice(0, 10))).toEqual(['Implement:']);
  });

  it('only count when exactly deferred: an approval-less rejection still fails', async () => {
    const p = processOn();
    const result = await p.engine.run(
      planAndImplement,
      { task: 'x' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: () => ({ approved: false }),
      },
    );
    expect(result.status).toBe('failed');
  });
});

describe('requestCancel', () => {
  it('signals a run of this engine directly', async () => {
    const p = processOn({ implementDelayMs: 10_000 });
    const running = p.engine.run(
      planAndImplement,
      { task: 'x' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: approve,
      },
    );
    while (p.agent.calls.length < 2) await new Promise((r) => setTimeout(r, 5));
    expect(await p.engine.requestCancel('run-1')).toEqual({ outcome: 'signaled' });
    expect((await running).status).toBe('canceled');
  });

  it('marks a paused run canceled and drops its resume point', async () => {
    const first = processOn();
    await first.engine.run(
      planAndImplement,
      { task: 'x' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: defer,
      },
    );
    const seen: string[] = [];
    const outcome = await processOn().engine.requestCancel('run-1', {
      onCheckpoint: (s) => {
        seen.push(s.status);
      },
    });
    expect(outcome.outcome).toBe('canceled');
    expect(seen).toEqual(['canceled']);
    const stored = await first.store.get('run-1');
    expect(stored?.status).toBe('canceled');
    expect(stored?.resumePoint).toBeUndefined();
    expect(await processOn().engine.requestCancel('run-1')).toEqual({
      outcome: 'already-finished',
      status: 'canceled',
    });
    await expect(
      processOn().engine.resume(planAndImplement, 'run-1', { allowWrite: true }),
    ).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
    });
  });

  it('asks a run held by another process to stop, which it does at its next poll', async () => {
    const runner = processOn({ implementDelayMs: 10_000 });
    const running = runner.engine.run(
      planAndImplement,
      { task: 'x' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: approve,
      },
    );
    while (runner.agent.calls.length < 2) await new Promise((r) => setTimeout(r, 5));

    const outcome = await processOn().engine.requestCancel('run-1');
    expect(outcome).toMatchObject({
      outcome: 'requested',
      holder: { pid: process.pid, alive: true },
    });
    const result = await running;
    expect(result.status).toBe('canceled');
    // The request is consumed, so it can't cancel a later resume of something else.
    expect(await new FileCancellationRequests(path.join(dir, 'cancel')).isRequested('run-1')).toBe(
      false,
    );
  });

  it('refuses without a way to signal another process', async () => {
    const runner = processOn({ implementDelayMs: 10_000 });
    const running = runner.engine.run(
      planAndImplement,
      { task: 'x' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: approve,
      },
    );
    while (runner.agent.calls.length < 2) await new Promise((r) => setTimeout(r, 5));
    const bare = new WorkflowEngine({
      agents: new AgentRegistry([new MockAgentProvider()]),
      store: new FileWorkflowRunStore(path.join(dir, 'runs')),
    });
    await expect(bare.requestCancel('run-1')).rejects.toMatchObject({ code: 'RUN_LOCKED' });
    runner.engine.cancel('run-1');
    await running;
  });

  it('reports unknown runs', async () => {
    await expect(processOn().engine.requestCancel('nope')).rejects.toMatchObject({
      code: 'RUN_NOT_FOUND',
    });
  });
});

describe('cancellation request stores', () => {
  it('round-trip requests and reject unsafe ids', async () => {
    for (const requests of [
      new InMemoryCancellationRequests(),
      new FileCancellationRequests(path.join(dir, 'c')),
    ]) {
      expect(await requests.isRequested('a')).toBe(false);
      await requests.request('a');
      expect(await requests.isRequested('a')).toBe(true);
      await requests.clear('a');
      await requests.clear('a');
      expect(await requests.isRequested('a')).toBe(false);
    }
    await expect(new FileCancellationRequests(dir).request('../x')).rejects.toThrow();
  });
});
