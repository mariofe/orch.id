import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { sleep } from '../../src/core/agent/abort.js';
import { ExecaProcessRunner } from '../../src/infrastructure/process/execa-process-runner.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import type {
  GraphConflict,
  GraphTask,
  TaskGraphOptions,
} from '../../src/orchestration/task-graph.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { ValidationPlan } from '../../src/validation/authorization.js';
import { ValidationRunner } from '../../src/validation/runner.js';
import { useGitSandbox, type TestRepo } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();
type Replies = NonNullable<
  NonNullable<ConstructorParameters<typeof MockAgentProvider>[0]>['replies']
>;

function setup(repo: TestRepo, replies: Replies) {
  const agent = new MockAgentProvider({ replies });
  const workspaces = repo.manager();
  const validation = new ValidationRunner({
    processRunner: new ExecaProcessRunner(),
    logDirectory: path.join(repo.dir, 'logs'),
  });
  const engine = new WorkflowEngine({
    agents: new AgentRegistry([agent]),
    defaultAgent: agent.id,
    taskGraph: { workspaces, git: repo.git, validation },
  });
  const approve = vi.fn(() => ({ approved: true }));
  const options = {
    repository: repo.root,
    base: 'HEAD',
    allowWrite: true,
    approvals: approve,
    validationPlan: plan('process.exit(0)'),
  } satisfies TaskGraphOptions;
  return { agent, engine, workspaces, options, approve };
}

function hold() {
  let resolveHold: (() => void) | undefined;
  const promise = new Promise<void>((resolve) => {
    resolveHold = resolve;
  });
  return {
    promise,
    release: () => {
      resolveHold?.();
    },
  };
}

function plan(script: string) {
  return ValidationPlan.fromCode([
    { id: 'check', kind: 'unit-test', run: [process.execPath, '-e', script] },
  ]);
}

function writeTask(id: string, file?: string): GraphTask {
  return { id, prompt: id, mode: 'write', ...(file && { writes: [file] }) };
}

describe('task graphs', () => {
  it('rejects invalid graphs and unsafe options before creating worktrees', async () => {
    const repo = await createRepo();
    const { engine, options, agent, workspaces } = setup(repo, []);
    const a = { id: 'a', prompt: 'a' };
    const b = { id: 'b', prompt: 'b' };
    for (const tasks of [
      [a, a],
      [{ ...a, dependsOn: ['nope'] }],
      [
        { ...a, dependsOn: ['b'] },
        { ...b, dependsOn: ['a'] },
      ],
      [writeTask('a', 'src/../README.md')],
    ]) {
      await expect(engine.runGraph(tasks, options)).rejects.toMatchObject({
        code: 'INVALID_TASK_GRAPH',
      });
    }
    await expect(engine.runGraph([a], { ...options, concurrency: 0 })).rejects.toMatchObject({
      code: 'INVALID_TASK_GRAPH',
    });
    await expect(
      engine.runGraph([writeTask('a')], { ...options, allowWrite: false }),
    ).rejects.toMatchObject({ code: 'WRITE_NOT_ALLOWED' });
    await expect(
      engine.runGraph([writeTask('a')], { repository: repo.root, base: 'HEAD', allowWrite: true }),
    ).rejects.toMatchObject({ code: 'VALIDATION_REQUIRED' });
    expect(agent.calls).toHaveLength(0);
    expect(await workspaces.list()).toEqual([]);
  });

  it('defaults to sequential execution and gives a dependent only its prerequisites and local context', async () => {
    const repo = await createRepo();
    const order: string[] = [];
    let active = 0;
    let peak = 0;
    const { engine, options, approve } = setup(repo, async (request) => {
      active += 1;
      peak = Math.max(peak, active);
      const id = request.prompt.split('\n')[0] ?? '';
      order.push(id);
      expect(request.prompt).toContain('shared-project-context');
      if (id === 'first') {
        expect(request.prompt).toContain('first-private-context');
        await repo.write('first.txt', 'first change', request.workingDirectory);
      }
      if (id === 'last') {
        expect(request.mode).toBe('read-only');
        expect(request.prompt).toContain('output-first');
        expect(request.prompt).not.toContain('output-unrelated');
        expect(request.prompt).not.toContain('first-private-context');
        expect(await repo.read('first.txt', request.workingDirectory)).toBe('first change');
      }
      await sleep(20);
      active -= 1;
      return { output: `output-${id}` };
    });

    const result = await engine.runGraph(
      [
        { id: 'last', prompt: 'last', dependsOn: ['first'] },
        { ...writeTask('first', 'first.txt'), context: 'first-private-context' },
        { id: 'unrelated', prompt: 'unrelated' },
      ],
      { ...options, sharedContext: 'shared-project-context' },
    );
    expect(result.status).toBe('succeeded');
    expect(order).toEqual(['first', 'unrelated', 'last']);
    expect(peak).toBe(1);
    expect(approve).toHaveBeenCalledOnce();
    expect(await repo.sh(['status', '--porcelain'])).toBe('');
  });

  it('bounds concurrency, isolates parallel writers, and validates the combined checkout before approval', async () => {
    const repo = await createRepo();
    const dirs = new Set<string>();
    const gate = hold();
    let peak = 0;
    let active = 0;
    const { engine, options, approve } = setup(repo, async (request) => {
      dirs.add(request.workingDirectory);
      active += 1;
      peak = Math.max(peak, active);
      if (dirs.size <= 2) await gate.promise;
      if (request.mode === 'write') {
        const id = request.prompt.split('\n')[0] ?? '';
        await repo.write(`${id}.txt`, id, request.workingDirectory);
      }
      active -= 1;
      return { output: 'done' };
    });
    const validationPlan = plan(
      "const fs = require('node:fs'); if (['a','b'].some((x) => fs.readFileSync(x + '.txt', 'utf8') !== x)) process.exit(1)",
    );
    const running = engine.runGraph(
      [writeTask('a', 'a.txt'), writeTask('b', 'b.txt'), { id: 'read', prompt: 'read' }],
      { ...options, concurrency: 2, validationPlan },
    );
    try {
      await vi.waitFor(() => {
        expect(dirs.size).toBe(2);
      });
    } finally {
      gate.release();
    }
    const result = await running;
    expect(result).toMatchObject({ status: 'succeeded', validation: { passed: true } });
    expect(peak).toBe(2);
    expect(dirs.size).toBe(3);
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        details: expect.objectContaining({
          commit: result.commit,
          validation: expect.objectContaining({ passed: true }),
        }),
      }),
      expect.any(AbortSignal),
    );
    expect(await repo.sh(['status', '--porcelain'])).toBe('');
    expect(await repo.sh(['rev-list', '--count', 'HEAD'])).toBe('1');
  });

  it('runs read-only analysis in parallel and isolates per-task prompts', async () => {
    const repo = await createRepo();
    const gate = hold();
    const { engine, options, agent, approve } = setup(repo, async () => {
      await gate.promise;
      return { output: 'done' };
    });
    const run = engine.runGraph(
      [
        { id: 'left', prompt: 'left', context: 'left-context' },
        { id: 'right', prompt: 'right', context: 'right-context' },
      ],
      { ...options, concurrency: 2 },
    );
    try {
      await vi.waitFor(() => {
        expect(agent.calls).toHaveLength(2);
      });
      const left = agent.calls.find(({ request }) => request.prompt.startsWith('left'))?.request;
      const right = agent.calls.find(({ request }) => request.prompt.startsWith('right'))?.request;
      expect(left?.workingDirectory).not.toBe(right?.workingDirectory);
      expect(left?.mode).toBe('read-only');
      expect(right?.mode).toBe('read-only');
      expect(left?.prompt).toContain('left-context');
      expect(left?.prompt).not.toContain('right-context');
      expect(right?.prompt).toContain('right-context');
      expect(right?.prompt).not.toContain('left-context');
    } finally {
      gate.release();
    }
    expect((await run).status).toBe('succeeded');
    expect(approve).not.toHaveBeenCalled();
  });

  it('serializes conflicting or undeclared write scopes and blocks undeclared changes', async () => {
    const repo = await createRepo();
    let active = 0;
    let peak = 0;
    const { engine, options, approve } = setup(repo, async (request) => {
      active += 1;
      peak = Math.max(peak, active);
      await sleep(25);
      await repo.write('unexpected.txt', request.prompt, request.workingDirectory);
      active -= 1;
      return { output: 'done' };
    });
    const result = await engine.runGraph(
      [writeTask('a', 'README.md'), writeTask('b', 'README.md'), writeTask('c')],
      { ...options, concurrency: 3 },
    );
    expect(peak).toBe(1);
    expect(result.status).toBe('failed');
    expect(result.tasks.get('a')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_SCOPE_EXCEEDED' },
    });
    expect(result.tasks.get('b')).toMatchObject({
      status: 'failed',
      error: { code: 'WRITE_SCOPE_EXCEEDED' },
    });
    expect(result.tasks.get('c')).toMatchObject({ status: 'succeeded' });
    expect(approve).not.toHaveBeenCalled();
  });

  it('propagates failure to descendants while independent work can finish', async () => {
    const repo = await createRepo();
    const { engine, options, agent, approve } = setup(repo, (request) => {
      if (request.prompt === 'broken') throw new Error('test failure');
      return { output: 'ok' };
    });
    const result = await engine.runGraph(
      [
        { id: 'broken', prompt: 'broken' },
        { id: 'blocked', prompt: 'blocked', dependsOn: ['broken'] },
        { id: 'descendant', prompt: 'descendant', dependsOn: ['blocked'] },
        { id: 'independent', prompt: 'independent' },
      ],
      { ...options, concurrency: 2 },
    );
    expect(result.status).toBe('failed');
    expect(result.tasks.get('broken')?.status).toBe('failed');
    expect(result.tasks.get('blocked')).toEqual({ status: 'blocked', dependencies: ['broken'] });
    expect(result.tasks.get('descendant')).toEqual({
      status: 'blocked',
      dependencies: ['blocked'],
    });
    expect(result.tasks.get('independent')?.status).toBe('succeeded');
    expect(agent.calls).toHaveLength(2);
    expect(approve).not.toHaveBeenCalled();
  });

  it('cancels active agents and never starts queued work', async () => {
    const repo = await createRepo();
    const { engine, options, agent, approve } = setup(repo, () => ({ delayMs: 20_000 }));
    const run = engine.runGraph(
      [
        writeTask('a', 'a.txt'),
        writeTask('b', 'b.txt'),
        { id: 'queued', prompt: 'queued', dependsOn: ['a'] },
      ],
      { ...options, concurrency: 2, runId: 'cancel-graph' },
    );
    await vi.waitFor(() => {
      expect(agent.calls).toHaveLength(2);
    });
    expect(engine.cancel('cancel-graph')).toBe(true);
    const result = await run;
    expect(result.status).toBe('canceled');
    expect([...result.tasks.values()].map(({ status }) => status)).toEqual([
      'canceled',
      'canceled',
      'canceled',
    ]);
    expect(agent.calls).toHaveLength(2);
    expect(approve).not.toHaveBeenCalled();
  });

  it('integrates dependent edits to the same file in order without treating them as overlaps', async () => {
    const repo = await createRepo();
    const { engine, options } = setup(repo, async (request) => {
      const current = await repo.read('README.md', request.workingDirectory);
      const id = request.prompt.split('\n')[0] ?? '';
      if (id === 'second') expect(current).toBe('# demo\nfirst\n');
      await repo.write('README.md', `${current}${id}\n`, request.workingDirectory);
      return { output: 'done' };
    });
    const result = await engine.runGraph(
      [
        { ...writeTask('second', 'README.md'), dependsOn: ['first'] },
        writeTask('first', 'README.md'),
      ],
      { ...options, concurrency: 2 },
    );
    expect(result.status).toBe('succeeded');
    expect(result.conflicts).toEqual([]);
    expect(await repo.read('README.md', result.integration?.path)).toBe('# demo\nfirst\nsecond\n');
  });

  it('withholds approval if passing validation changes the integrated checkout', async () => {
    const repo = await createRepo();
    const { engine, options, approve } = setup(repo, async (request) => {
      await repo.write('README.md', 'implementation\n', request.workingDirectory);
      return { output: 'done' };
    });
    const result = await engine.runGraph([writeTask('change', 'README.md')], {
      ...options,
      validationPlan: plan("require('node:fs').writeFileSync('README.md', 'unvalidated');"),
    });
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'WORKSPACE_CHANGED', stage: 'validation' },
      validation: { passed: true },
    });
    expect(approve).not.toHaveBeenCalled();
  });

  it('halts integration on a Git conflict and preserves the original checkout and task work', async () => {
    const repo = await createRepo();
    const { engine, options, approve } = setup(repo, async (request) => {
      await repo.write(
        'README.md',
        `${request.prompt.split('\n')[0] ?? ''}\n`,
        request.workingDirectory,
      );
      return { output: 'done' };
    });
    const result = await engine.runGraph(
      [writeTask('a', 'README.md'), writeTask('b', 'README.md')],
      { ...options, concurrency: 2 },
    );
    expect(result).toMatchObject({
      status: 'failed',
      error: { code: 'INTEGRATION_CONFLICT', stage: 'integration' },
      conflicts: [
        {
          sourceTaskId: 'b',
          overlaps: [{ taskId: 'a', paths: ['README.md'] }],
          unmergedPaths: ['README.md'],
        },
      ],
    });
    expect(result.validation).toBeUndefined();
    expect(approve).not.toHaveBeenCalled();
    expect(await repo.read('README.md')).toBe('# demo\n');
    expect(await repo.read('README.md', result.integration?.path)).toContain('<<<<<<<');
  });

  it('requires explicit resolution even when overlapping changes merge cleanly', async () => {
    const repo = await createRepo();
    await repo.write('README.md', 'a\n1\n2\n3\n4\nb\n');
    await repo.commitAll('separate edits');
    const { engine, options, approve } = setup(repo, async (request) => {
      const current = await repo.read('README.md', request.workingDirectory);
      await repo.write(
        'README.md',
        current.replace(request.prompt.split('\n')[0] ?? '', (match) => match.toUpperCase()),
        request.workingDirectory,
      );
      return { output: 'done' };
    });
    const result = await engine.runGraph([writeTask('a'), writeTask('b')], options);
    expect(result.conflicts).toMatchObject([
      { sourceTaskId: 'b', overlaps: [{ taskId: 'a', paths: ['README.md'] }], unmergedPaths: [] },
    ]);
    expect(result.error?.code).toBe('INTEGRATION_CONFLICT');
    expect(approve).not.toHaveBeenCalled();
  });

  it('validates a resolved merge before approval and blocks approval when validation fails', async () => {
    const repo = await createRepo();
    const { engine, options, approve } = setup(repo, async (request) => {
      await repo.write(
        'README.md',
        `${request.prompt.split('\n')[0] ?? ''}\n`,
        request.workingDirectory,
      );
      return { output: 'done' };
    });
    const resolveConflict = vi.fn(async ({ workspace }: GraphConflict) => {
      await repo.write('README.md', 'resolved\n', workspace.path);
      await repo.sh(['add', '--', 'README.md'], workspace.path);
      return true;
    });
    const tasks = [writeTask('a'), writeTask('b')];
    const failure = await engine.runGraph(tasks, {
      ...options,
      resolveConflict,
      validationPlan: plan('process.exit(1)'),
    });
    expect(failure.error).toMatchObject({ code: 'VALIDATION_FAILED', stage: 'validation' });
    expect(approve).not.toHaveBeenCalled();
    const success = await engine.runGraph(tasks, {
      ...options,
      resolveConflict,
      validationPlan: plan(
        "if (require('node:fs').readFileSync('README.md', 'utf8') !== 'resolved\\n') process.exit(1)",
      ),
    });
    expect(success).toMatchObject({ status: 'succeeded', validation: { passed: true } });
    expect(resolveConflict).toHaveBeenCalledTimes(2);
    expect(approve).toHaveBeenCalledOnce();
  });
});
