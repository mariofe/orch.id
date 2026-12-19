import { describe, expect, it, vi } from 'vitest';

import { DashboardService } from '../../src/dashboard/service.js';
import { agents, cli, makeProject, useHarnessHomes } from '../cli/harness.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();
const home = useHarnessHomes();

describe('retrying a task from the dashboard', () => {
  it('retries a setup failure against the new HEAD after validation is configured', async () => {
    const repo = await makeProject(createRepo, { validation: false });
    const agent = agents({});
    const dashboard = new DashboardService(cli(home(), repo.root, agent.providers).container);
    try {
      const project = await dashboard.addProject(repo.root, 'Greeting service');
      const initial = await dashboard.start({
        projectId: project.id,
        title: 'Fix greeting',
        workflow: 'fix',
        requirements: 'Make greet greet Ada with punctuation.',
        projectCheckout: true,
        settings: { agents: { implementer: 'codex' }, models: { implementer: 'custom-model' } },
      });
      await vi.waitFor(async () => {
        const detail = await dashboard.detail(initial.taskId);
        expect(detail.row.status).toBe('failed');
        expect(detail.row.error).toContain('No validation commands');
        expect(detail.task).toBeNull();
      });
      expect(agent.calls).toHaveLength(0);

      await repo.write(
        '.harness/config.json',
        JSON.stringify({
          validation: {
            commands: [{ id: 'unit', kind: 'unit-test', run: [process.execPath, 'test.mjs'] }],
          },
        }),
      );
      const base = await repo.commitAll('Configure validation');
      const retry = await dashboard.retry(initial.taskId);
      const approval = await vi.waitFor(async () => {
        const detail = await dashboard.detail(retry.taskId);
        expect(detail.decision?.kind).toBe('validation');
        return detail.decision;
      });
      dashboard.decide(retry.taskId, approval?.id ?? '', 'approve');
      await vi.waitFor(
        async () => {
          const detail = await dashboard.detail(retry.taskId);
          expect(detail.row.status).toBe('succeeded');
          expect(detail.task?.baseCommit).toBe(base);
          expect(detail.task?.workspace?.path).toBe(repo.root);
        },
        { timeout: 5000 },
      );
      expect(agent.calls.find(({ role }) => role === 'implementer')?.request.model).toBe(
        'custom-model',
      );
    } finally {
      await dashboard.stop();
    }
  });

  it('starts a new task with the same request and keeps the failed one', async () => {
    const repo = await makeProject(createRepo);
    const script: Parameters<typeof agents>[0] = {
      fail: {
        codex: {
          error: { code: 'PROVIDER_FAILURE', message: 'agent crashed', retryable: false },
        },
      },
    };
    const agent = agents(script);
    const dashboard = new DashboardService(cli(home(), repo.root, agent.providers).container);
    const project = await dashboard.addProject(repo.root, 'Greeting service');

    const failed = await dashboard.start({
      projectId: project.id,
      title: 'Readme',
      workflow: 'quick',
      requirements: 'Update the README.',
      settings: { agents: { implementer: 'codex' }, models: { implementer: 'custom-model' } },
    });
    await vi.waitFor(
      async () => {
        expect((await dashboard.detail(failed.taskId)).row.status).toBe('failed');
      },
      { timeout: 5000 },
    );

    delete script.fail;
    const retried = await dashboard.retry(failed.taskId);
    expect(retried.taskId).not.toBe(failed.taskId);
    await vi.waitFor(
      async () => {
        expect((await dashboard.detail(retried.taskId)).row.status).toBe('succeeded');
      },
      { timeout: 5000 },
    );
    const original = await dashboard.detail(failed.taskId);
    const retry = await dashboard.detail(retried.taskId);
    expect(original.row.status).toBe('failed');
    expect(retry.task?.requirements).toEqual({ text: 'Update the README.', title: 'Readme' });
    expect(retry.row.workflow).toBe('quick');
    expect(retry.task?.baseCommit).toBe(original.task?.baseCommit);
    expect(agent.calls.filter(({ role }) => role === 'implementer').at(-1)).toMatchObject({
      provider: 'codex',
      request: { model: 'custom-model' },
    });
    await expect(dashboard.retry(retried.taskId)).rejects.toThrow('Only failed or canceled');
  });

  it("shows the branch the person's checkout is on", async () => {
    const repo = await makeProject(createRepo);
    const dashboard = new DashboardService(cli(home(), repo.root, agents({}).providers).container);
    const project = await dashboard.addProject(repo.root, 'Greeting service');
    expect(await dashboard.checkout(project.id)).toMatchObject({ branch: 'main', isTask: false });
    await repo.sh(['update-ref', '--no-deref', 'HEAD', await repo.sh(['rev-parse', 'HEAD'])]);
    expect(await dashboard.checkout(project.id)).toMatchObject({ branch: null, isTask: false });
  });
});
