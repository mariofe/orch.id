import { describe, expect, it, vi } from 'vitest';

import { DashboardService } from '../../src/dashboard/service.js';
import { agents, cli, makeProject, useHarnessHomes } from '../cli/harness.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();
const home = useHarnessHomes();

describe('retrying a task from the dashboard', () => {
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
