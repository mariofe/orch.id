import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import type { ApprovalHandler } from '../../src/orchestration/approvals.js';
import type { WorkflowEvent } from '../../src/orchestration/events.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import { FileLeases } from '../../src/persistence/record-store.js';
import {
  FileWorkflowRunStore,
  type WorkflowRunState,
  type WorkflowRunStore,
} from '../../src/persistence/run-store.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { defineWorkflow } from '../../src/workflows/define.js';
import { stepsFor } from '../../src/workflows/steps.js';
import { cwd, Implementation, Input, Plan } from './fixtures.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'harness-resume-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

/**
 * Simulates the process dying: from the moment `crashWhen` matches (or
 * `crash()` is called), no further state reaches the disk, as if the
 * process had been killed right there.
 */
class CrashingStore implements WorkflowRunStore {
  crashed = false;
  constructor(
    private readonly inner: FileWorkflowRunStore,
    private readonly crashWhen?: (state: WorkflowRunState) => boolean,
  ) {}
  crash(): void {
    this.crashed = true;
  }
  async save(state: WorkflowRunState): Promise<void> {
    if (this.crashed || this.crashWhen?.(state)) {
      this.crashed = true;
      throw new Error('process killed');
    }
    await this.inner.save(state);
  }
  get(runId: string) {
    return this.inner.get(runId);
  }
  list() {
    return this.inner.list();
  }
  acquire(runId: string) {
    return this.inner.acquire(runId);
  }
}

/** plan (agent) → prepare (tool) → gate (approval) → implement (agent, continues plan's session) */
function buildWorkflow(counters: { prepare: number }, onPrepare?: () => void, implementVisits = 1) {
  const step = stepsFor(Input);
  const plan = step.agent({
    id: 'plan',
    output: Plan,
    prompt: ({ input }) => `Plan: ${input.task}`,
  });
  const prepare = step.tool({
    id: 'prepare',
    output: z.object({ prepared: z.number() }),
    run: () => {
      counters.prepare += 1;
      onPrepare?.();
      return { prepared: counters.prepare };
    },
  });
  const gate = step.approval({
    id: 'gate',
    request: () => ({ title: 'Go?', summary: 'implement the plan' }),
  });
  const implement = step.agent({
    id: 'implement',
    mode: 'write',
    output: Implementation,
    sessionFrom: 'plan',
    maxVisits: implementVisits,
    prompt: (ctx) => `Implement: ${ctx.require(plan).steps.join('; ')}`,
  });
  return defineWorkflow({
    id: 'resumable',
    input: Input,
    output: z.object({ files: z.array(z.string()), prepared: z.number() }),
    steps: [plan, prepare, gate, implement],
    result: (ctx) => ({
      files: ctx.require(implement).changedFiles,
      prepared: ctx.require(prepare).prepared,
    }),
  });
}

const approveAll: ApprovalHandler = () => ({ approved: true });

function harness(options: { store?: WorkflowRunStore; isAlive?: (pid: number) => boolean } = {}) {
  const agent = new MockAgentProvider({
    replies: (request) =>
      request.prompt.startsWith('Plan:')
        ? { structuredOutput: { steps: ['a', 'b'], risky: false }, sessionId: 'session-plan' }
        : { structuredOutput: { changedFiles: ['src/a.ts'] } },
  });
  const disk = new FileWorkflowRunStore(dir, {
    ...(options.isAlive && { isAlive: options.isAlive }),
  });
  const store = options.store ?? disk;
  const engine = new WorkflowEngine({
    agents: new AgentRegistry([agent]),
    store,
    defaultAgent: agent.id,
    generateRunId: () => 'run-1',
  });
  const events: WorkflowEvent[] = [];
  return { agent, engine, disk, events, onEvent: (e: WorkflowEvent) => events.push(e) };
}

describe('WorkflowEngine checkpoints and resume', () => {
  it('resumes after a crash between steps without repeating completed steps', async () => {
    const counters = { prepare: 0 };
    const workflow = buildWorkflow(counters);
    const first = harness();
    const crashing = new CrashingStore(
      first.disk,
      (s) => s.resumePoint?.stepId === 'implement' && s.resumePoint.started,
    );
    const crashed = harness({ store: crashing });
    await expect(
      crashed.engine.run(
        workflow,
        { task: 't' },
        { workingDirectory: cwd, allowWrite: true, approvals: approveAll },
      ),
    ).rejects.toThrow(/process killed/);

    const saved = await first.disk.get('run-1');
    expect(saved).toMatchObject({
      status: 'running',
      resumePoint: { stepId: 'implement', started: false },
      visits: { plan: 1, prepare: 1, gate: 1 },
      workingDirectory: cwd,
    });

    // A new process: new engine, new agent, same state directory.
    const second = harness();
    const result = await second.engine.resume(workflow, 'run-1', {
      allowWrite: true,
      approvals: approveAll,
      onEvent: second.onEvent,
    });
    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded') return;
    expect(result.output).toEqual({ files: ['src/a.ts'], prepared: 1 });
    expect(counters.prepare).toBe(1);
    expect(crashed.agent.calls.map((c) => c.request.prompt)).toEqual(['Plan: t']);
    expect(second.agent.calls.map((c) => c.request.prompt)).toEqual(['Implement: a; b']);
    // The stored provider session of `plan` is continued, as without the crash.
    expect(second.agent.calls[0]?.request.sessionId).toBe('session-plan');
    expect(second.events[0]).toEqual(
      expect.objectContaining({ type: 'run-resumed', stepId: 'implement', started: false }),
    );
    const final = await second.disk.get('run-1');
    expect(final).toMatchObject({ status: 'succeeded', visits: { implement: 1 } });
    expect(final?.resumePoint).toBeUndefined();
    expect(final?.resumes).toEqual([
      expect.objectContaining({ stepId: 'implement', fromStatus: 'running' }),
    ]);
  });

  it('re-runs a step that was interrupted mid-way in the same visit', async () => {
    const counters = { prepare: 0 };
    const first = harness();
    const crashing = new CrashingStore(first.disk);
    const workflow = buildWorkflow(counters, () => {
      if (counters.prepare === 1) crashing.crash();
    });
    const crashed = harness({ store: crashing });
    await expect(
      crashed.engine.run(workflow, { task: 't' }, { workingDirectory: cwd, allowWrite: true }),
    ).rejects.toThrow(/process killed/);
    expect(await first.disk.get('run-1')).toMatchObject({
      resumePoint: { stepId: 'prepare', started: true },
      visits: { plan: 1, prepare: 1 },
    });

    const second = harness();
    const result = await second.engine.resume(workflow, 'run-1', {
      allowWrite: true,
      approvals: approveAll,
    });
    expect(result.status).toBe('succeeded');
    expect(counters.prepare).toBe(2);
    expect(result.state.visits).toMatchObject({ plan: 1, prepare: 1, gate: 1, implement: 1 });
    expect(second.agent.calls).toHaveLength(1); // implement only; plan is not repeated
    const prepareAttempts = result.state.attempts.filter((a) => a.stepId === 'prepare');
    expect(prepareAttempts).toEqual([
      expect.objectContaining({ visit: 1, attempt: 1, status: 'succeeded' }),
    ]);
  });

  it('resumes a run that was waiting for approval when the process died', async () => {
    const counters = { prepare: 0 };
    const workflow = buildWorkflow(counters);
    const first = harness();
    const crashing = new CrashingStore(first.disk);
    const crashed = harness({ store: crashing });
    let waiting!: () => void;
    const asking = new Promise<void>((resolve) => (waiting = resolve));
    const pending: ApprovalHandler = (_request, signal) =>
      new Promise((_resolve, reject) => {
        crashing.crash(); // nobody answers; the process dies while waiting
        waiting();
        signal.addEventListener('abort', () => {
          reject(new Error('gone'));
        });
      });
    const run = crashed.engine.run(
      workflow,
      { task: 't' },
      { workingDirectory: cwd, allowWrite: true, approvals: pending },
    );
    await asking;
    crashed.engine.cancel('run-1');
    await run.catch(() => undefined);
    expect(await first.disk.get('run-1')).toMatchObject({
      status: 'awaiting-approval',
      resumePoint: { stepId: 'gate', started: true },
    });

    const asked: string[] = [];
    const second = harness();
    const result = await second.engine.resume(workflow, 'run-1', {
      allowWrite: true,
      approvals: (request) => {
        asked.push(request.stepId);
        return { approved: true };
      },
    });
    expect(result.status).toBe('succeeded');
    expect(asked).toEqual(['gate']);
    expect(counters.prepare).toBe(1);
  });

  it('refuses unknown, finished and changed runs', async () => {
    const counters = { prepare: 0 };
    const workflow = buildWorkflow(counters);
    const h = harness();
    await expect(h.engine.resume(workflow, 'nope')).rejects.toMatchObject({
      code: 'RUN_NOT_FOUND',
    });

    const done = await h.engine.run(
      workflow,
      { task: 't' },
      { workingDirectory: cwd, allowWrite: true, approvals: approveAll },
    );
    expect(done.status).toBe('succeeded');
    await expect(h.engine.resume(workflow, 'run-1', { allowWrite: true })).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
    });
    // Starting a new run under an existing id is refused too.
    await expect(
      h.engine.run(workflow, { task: 't' }, { workingDirectory: cwd, allowWrite: true }),
    ).rejects.toThrow(/already exists/);
  });

  it('refuses to resume when the workflow definition changed', async () => {
    const counters = { prepare: 0 };
    const first = harness();
    const crashing = new CrashingStore(first.disk, (s) => s.resumePoint?.stepId === 'gate');
    await harness({ store: crashing })
      .engine.run(
        buildWorkflow(counters),
        { task: 't' },
        { workingDirectory: cwd, allowWrite: true },
      )
      .catch(() => undefined);

    const changed = buildWorkflow(counters, undefined, 3); // implement.maxVisits differs
    await expect(
      harness().engine.resume(changed, 'run-1', { allowWrite: true }),
    ).rejects.toMatchObject({
      code: 'NOT_RESUMABLE',
      message: expect.stringMatching(/definition/),
    });
    // The original definition still resumes.
    const result = await harness().engine.resume(buildWorkflow(counters), 'run-1', {
      allowWrite: true,
      approvals: approveAll,
    });
    expect(result.status).toBe('succeeded');
  });

  it('refuses to resume a run another live process holds, and takes over a dead one', async () => {
    const counters = { prepare: 0 };
    const workflow = buildWorkflow(counters);
    const first = harness();
    const crashing = new CrashingStore(first.disk, (s) => s.resumePoint?.stepId === 'gate');
    await harness({ store: crashing })
      .engine.run(workflow, { task: 't' }, { workingDirectory: cwd, allowWrite: true })
      .catch(() => undefined);

    // Another process (here: this one, which is alive) holds the run.
    const held = await new FileLeases(path.join(dir, 'runs', 'locks')).acquire('run-1');
    await expect(
      harness().engine.resume(workflow, 'run-1', { allowWrite: true }),
    ).rejects.toMatchObject({
      code: 'RUN_LOCKED',
    });
    // Once its holder is gone, the lease is stale and taken over.
    const result = await harness({ isAlive: () => false }).engine.resume(workflow, 'run-1', {
      allowWrite: true,
      approvals: approveAll,
    });
    expect(result.status).toBe('succeeded');
    await held.release();
  });

  it('reports every checkpoint to onCheckpoint and survives listener errors', async () => {
    const counters = { prepare: 0 };
    const seen: string[] = [];
    const h = harness();
    const result = await h.engine.run(
      buildWorkflow(counters),
      { task: 't' },
      {
        workingDirectory: cwd,
        allowWrite: true,
        approvals: approveAll,
        onCheckpoint: (state) => {
          seen.push(`${state.status}:${state.resumePoint?.stepId ?? '-'}`);
          throw new Error('listener bug');
        },
      },
    );
    expect(result.state.error).toBeUndefined();
    expect(result.status).toBe('succeeded');
    expect(seen).toContain('running:prepare');
    expect(seen.at(-1)).toBe('succeeded:-');
  });
});
