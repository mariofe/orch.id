import { existsSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import type { WorkflowEvent } from '../../src/orchestration/events.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import { MockAgentProvider, type MockReply } from '../../src/providers/mock/mock-provider.js';
import { defineWorkflow } from '../../src/workflows/define.js';
import { stepsFor } from '../../src/workflows/steps.js';
import type { WorkspaceManager } from '../../src/workspace/manager.js';
import { useGitSandbox, type TestRepo } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();

const Input = z.object({ task: z.string() });
const step = stepsFor(Input);

/** A mock "coding agent" that writes a file in the directory it is given. */
const writingAgent = (file: string, reply: Partial<MockReply> = {}) =>
  new MockAgentProvider({
    replies: async (request) => {
      await writeFile(path.join(request.workingDirectory, file), `${request.prompt}\n`);
      return { output: 'done', ...reply };
    },
  });

function buildWorkflow(manager: WorkspaceManager, options: { failValidation?: boolean } = {}) {
  const implement = step.agent({ id: 'implement', mode: 'write', prompt: (ctx) => ctx.input.task });
  const check = step.validation({
    id: 'check',
    validate: () =>
      options.failValidation ? { passed: false, issues: ['tests failed'] } : { passed: true },
  });
  const commit = step.tool({
    id: 'commit',
    output: z.string().optional(),
    run: async (ctx) => manager.commit(ctx.workspace?.taskId ?? '', `harness: ${ctx.input.task}`),
  });
  return defineWorkflow({
    id: 'implement',
    input: Input,
    output: z.object({ commit: z.string().optional(), cwd: z.string().optional() }),
    steps: [implement, check, commit],
    result: (ctx) => ({
      ...(ctx.output(commit) !== undefined && { commit: ctx.output(commit) }),
      ...(ctx.workingDirectory !== undefined && { cwd: ctx.workingDirectory }),
    }),
  });
}

function setup(repo: TestRepo, agent: MockAgentProvider) {
  const manager = repo.manager();
  const engine = new WorkflowEngine({
    agents: new AgentRegistry([agent]),
    defaultAgent: agent.id,
    workspaces: manager,
  });
  const events: WorkflowEvent[] = [];
  const options = (extra: object = {}) => ({
    allowWrite: true,
    workspace: { repository: repo.root, base: 'HEAD', taskId: 'task-1' },
    onEvent: (e: WorkflowEvent) => events.push(e),
    ...extra,
  });
  return { manager, engine, events, options };
}

describe('WorkflowEngine with Git workspaces', () => {
  it('runs agents in an isolated worktree and keeps committed work for review', async () => {
    const repo = await createRepo();
    const agent = writingAgent('feature.ts');
    const { manager, engine, events, options } = setup(repo, agent);
    const result = await engine.run(buildWorkflow(manager), { task: 'add feature' }, options());

    expect(result.status).toBe('succeeded');
    const workspacePath = path.join(repo.dir, 'worktrees', 'task-1');
    expect(agent.calls[0]?.request.workingDirectory).toBe(workspacePath);
    expect(result.status === 'succeeded' && result.output.cwd).toBe(workspacePath);
    expect(result.state.workspace).toMatchObject({
      taskId: 'task-1',
      branch: 'harness/task-1',
      path: workspacePath,
      repositoryRoot: repo.root,
      warnings: [],
      finalization: {
        disposition: 'kept',
        changes: { commitsAhead: 1, filesChanged: 1, additions: 1, uncommitted: false },
      },
    });
    expect((await manager.get('task-1'))?.status).toBe('succeeded');
    // The user's checkout is untouched; the work is on the task branch only.
    expect(existsSync(path.join(repo.root, 'feature.ts'))).toBe(false);
    expect(await repo.sh(['show', 'harness/task-1:feature.ts'])).toBe('add feature');
    expect(await repo.sh(['rev-list', '--count', 'main'])).toBe('1');

    const types = events.map((e) => e.type);
    expect(types[0]).toBe('workspace-created');
    expect(types.indexOf('workspace-finalized')).toBeLessThan(types.indexOf('run-finished'));
  });

  it('removes the workspace of a successful run that changed nothing', async () => {
    const repo = await createRepo();
    const agent = new MockAgentProvider({ fallbackReply: { output: 'nothing to do' } });
    const { manager, engine, options } = setup(repo, agent);
    const result = await engine.run(buildWorkflow(manager), { task: 'noop' }, options());
    expect(result.state.workspace?.finalization).toMatchObject({ disposition: 'removed' });
    expect(existsSync(path.join(repo.dir, 'worktrees', 'task-1'))).toBe(false);
    expect(await repo.sh(['branch', '--list', 'harness/*'])).toBe('');
  });

  it('keeps an unchanged workspace with cleanup "keep"', async () => {
    const repo = await createRepo();
    const agent = new MockAgentProvider({ fallbackReply: { output: 'nothing' } });
    const { manager, engine, options } = setup(repo, agent);
    const result = await engine.run(
      buildWorkflow(manager),
      { task: 'noop' },
      options({
        workspace: { repository: repo.root, base: 'HEAD', taskId: 'task-1', cleanup: 'keep' },
      }),
    );
    expect(result.state.workspace?.finalization?.disposition).toBe('kept');
    expect(existsSync(path.join(repo.dir, 'worktrees', 'task-1'))).toBe(true);
  });

  it('preserves the workspace of a failed run, uncommitted changes included', async () => {
    const repo = await createRepo();
    const { manager, engine, options } = setup(repo, writingAgent('broken.ts'));
    const result = await engine.run(
      buildWorkflow(manager, { failValidation: true }),
      { task: 'break it' },
      options(),
    );
    expect(result).toMatchObject({ status: 'failed', error: { code: 'VALIDATION_FAILED' } });
    expect(result.state.workspace?.finalization).toMatchObject({
      disposition: 'preserved-for-debugging',
      changes: { untrackedFiles: 1, uncommitted: true },
    });
    expect(await repo.read('broken.ts', path.join(repo.dir, 'worktrees', 'task-1'))).toBe(
      'break it\n',
    );
    expect((await manager.get('task-1'))?.status).toBe('failed');
    await expect(manager.remove('task-1', { approve: () => true })).rejects.toMatchObject({
      code: 'PRESERVED',
    });
  });

  it('preserves the workspace of a canceled run', async () => {
    const repo = await createRepo();
    const agent = new MockAgentProvider({ replies: [{ delayMs: 5_000 }] });
    const { manager, engine, options } = setup(repo, agent);
    const controller = new AbortController();
    const result = await engine.run(
      buildWorkflow(manager),
      { task: 't' },
      options({
        signal: controller.signal,
        onEvent: (e: WorkflowEvent) => {
          if (e.type === 'step-started') controller.abort();
        },
      }),
    );
    expect(result.status).toBe('canceled');
    expect(result.state.workspace?.finalization?.disposition).toBe('preserved-for-debugging');
    expect((await manager.get('task-1'))?.status).toBe('canceled');
  });

  it('warns that uncommitted user changes are not included, and never touches them', async () => {
    const repo = await createRepo();
    await repo.write('README.md', '# my unsaved work\n');
    await repo.write('todo.txt', 'mine\n');
    const before = await repo.sh(['status', '--porcelain']);
    const { manager, engine, events, options } = setup(repo, writingAgent('feature.ts'));

    const result = await engine.run(buildWorkflow(manager), { task: 'x' }, options());

    const created = events.find((e) => e.type === 'workspace-created');
    expect(created).toMatchObject({ warnings: [expect.stringMatching(/NOT included/)] });
    expect(result.state.workspace?.warnings).toHaveLength(1);
    expect(await repo.read('README.md', path.join(repo.dir, 'worktrees', 'task-1'))).toBe(
      '# demo\n',
    );
    expect(await repo.sh(['status', '--porcelain'])).toBe(before);
    expect(await repo.read('README.md')).toBe('# my unsaved work\n');
  });

  it('fails before running anything on bad workspace options', async () => {
    const repo = await createRepo();
    const agent = writingAgent('x.ts');
    const { manager, engine, options } = setup(repo, agent);
    const workflow = buildWorkflow(manager);

    await expect(
      engine.run(
        workflow,
        { task: 'x' },
        options({ workspace: { repository: repo.root, base: 'nope' } }),
      ),
    ).rejects.toMatchObject({ code: 'INVALID_BASE' });
    await expect(
      engine.run(workflow, { task: 'x' }, options({ workingDirectory: repo.root })),
    ).rejects.toThrow(/either workingDirectory or workspace/);
    // Permission checks still come first: no workspace is created for a refused run.
    await expect(
      engine.run(workflow, { task: 'x' }, options({ allowWrite: false })),
    ).rejects.toMatchObject({
      code: 'PERMISSION_DENIED',
    });
    const noManager = new WorkflowEngine({
      agents: new AgentRegistry([agent]),
      defaultAgent: agent.id,
    });
    await expect(noManager.run(workflow, { task: 'x' }, options())).rejects.toThrow(
      /no workspace manager/,
    );

    expect(agent.calls).toHaveLength(0);
    expect(await manager.list()).toEqual([]);
  });

  it('records a finalization error without failing the run', async () => {
    const repo = await createRepo();
    const agent = writingAgent('f.ts');
    const manager = repo.manager();
    const broken = Object.assign(Object.create(manager) as WorkspaceManager, {
      create: manager.create.bind(manager),
      finalize: () => Promise.reject(new Error('disk full')),
    });
    const engine = new WorkflowEngine({
      agents: new AgentRegistry([agent]),
      defaultAgent: agent.id,
      workspaces: broken,
    });
    const result = await engine.run(
      buildWorkflow(manager),
      { task: 'x' },
      {
        allowWrite: true,
        workspace: { repository: repo.root, base: 'HEAD', taskId: 'task-1' },
      },
    );
    expect(result.status).toBe('succeeded');
    expect(result.state.workspace).toMatchObject({ finalizeError: 'disk full' });
    expect(existsSync(path.join(repo.dir, 'worktrees', 'task-1'))).toBe(true);
  });
});
