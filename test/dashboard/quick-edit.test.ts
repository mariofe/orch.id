import { writeFile } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { createDashboardServer } from '../../src/dashboard/http.js';
import { DashboardService } from '../../src/dashboard/service.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { cli, useHarnessHomes } from '../cli/harness.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();
const home = useHarnessHomes();

function providers() {
  const codex = new MockAgentProvider({
    id: 'codex',
    displayName: 'Codex',
    replies: async (request) => {
      await writeFile(path.join(request.workingDirectory, 'README.md'), '# edited\n');
      return {
        output: 'Updated the README',
        sessionId: request.sessionId ?? 'codex-session',
        events: [{ type: 'tool-call', toolName: 'apply_patch' }],
      };
    },
  });
  const claude = new MockAgentProvider({ id: 'claude-code', fallbackReply: { output: 'ok' } });
  return { codex, claude, all: [claude, codex] };
}

describe('dashboard quick edits', () => {
  it('runs edits on the checked-out branch and continues the conversation', async () => {
    const repo = await createRepo();
    const agents = providers();
    const dashboard = new DashboardService(cli(home(), repo.root, agents.all).container);
    try {
      const project = await dashboard.addProject(repo.root);
      const first = await dashboard.startQuickEdit({
        projectId: project.id,
        providerId: 'codex',
        model: 'gpt-small',
        prompt: 'Shorter README',
      });
      expect(first.running).toBe(true);
      await vi.waitFor(() => {
        expect(dashboard.quickEdit(first.id)).toMatchObject({
          running: false,
          continues: true,
          turns: [
            {
              status: 'succeeded',
              branch: 'main',
              output: 'Updated the README',
              changes: [{ path: 'README.md', status: 'modified' }],
            },
          ],
        });
      });
      expect(dashboard.quickEdit(first.id).turns[0]?.logs.map(({ text }) => text)).toContain(
        'Tool: apply_patch',
      );

      await dashboard.startQuickEdit({
        projectId: project.id,
        providerId: 'codex',
        prompt: 'Now add a title',
        conversationId: first.id,
      });
      await vi.waitFor(() => {
        expect(dashboard.quickEdit(first.id).turns).toHaveLength(2);
        expect(dashboard.quickEdit(first.id).running).toBe(false);
      });
      expect(agents.codex.calls.map(({ request }) => [request.sessionId, request.model])).toEqual([
        [undefined, 'gpt-small'],
        ['codex-session', 'gpt-small'],
      ]);
      // Uncommitted, on the same branch.
      expect(await repo.sh(['rev-list', '--count', 'HEAD'])).toBe('1');
      expect(await repo.sh(['status', '--porcelain'])).toBe(' M README.md');

      await expect(
        dashboard.startQuickEdit({
          projectId: project.id,
          providerId: 'claude-code',
          prompt: 'x',
          conversationId: first.id,
        }),
      ).rejects.toMatchObject({ status: 409 });
      await expect(
        dashboard.startQuickEdit({ projectId: project.id, providerId: 'nope', prompt: 'x' }),
      ).rejects.toMatchObject({ status: 404 });
      await expect(
        dashboard.startQuickEdit({
          projectId: project.id,
          providerId: 'codex',
          model: '--dangerously-skip',
          prompt: 'x',
        }),
      ).rejects.toMatchObject({ status: 400 });
    } finally {
      await dashboard.stop();
    }
  });

  it('never changes orch.id itself: tasks, quick edits, branches, memory and config', async () => {
    const harness = await createRepo();
    const other = await createRepo();
    const agents = providers();
    const dashboard = new DashboardService(cli(home(), other.root, agents.all).container, {
      harnessRoot: harness.root,
    });
    try {
      const own = await dashboard.addProject(harness.root);
      const project = await dashboard.addProject(other.root);
      const { projects } = await dashboard.overview();
      expect(projects.find(({ id }) => id === own.id)?.harness).toBe(true);
      expect(projects.find(({ id }) => id === project.id)?.harness).toBeUndefined();
      const refused = { status: 409, message: expect.stringMatching(/orch\.id itself/) };
      await expect(
        dashboard.startQuickEdit({ projectId: own.id, providerId: 'codex', prompt: 'x' }),
      ).rejects.toMatchObject(refused);
      await expect(
        dashboard.start({ projectId: own.id, workflow: 'quick', requirements: 'x', settings: {} }),
      ).rejects.toMatchObject(refused);
      await harness.sh(['branch', 'other']);
      await expect(dashboard.switchBranch(own.id, 'other')).rejects.toMatchObject(refused);
      await expect(
        dashboard.proposeMemory(own.id, { operations: [] } as never),
      ).rejects.toMatchObject(refused);
      await expect(dashboard.proposeProjectConfig(own.id)).rejects.toMatchObject(refused);
      expect(await dashboard.checkout(own.id)).toMatchObject({ branch: 'main', switchable: false });
      expect((await dashboard.checkout(project.id)).switchable).toBeUndefined();
      expect(await harness.sh(['branch', '--show-current'])).toBe('main');
      expect(agents.codex.calls).toHaveLength(0);
      expect(agents.claude.calls).toHaveLength(0);
    } finally {
      await dashboard.stop();
    }
  });

  it('lists branches and switches the checkout over HTTP, refusing with uncommitted changes', async () => {
    const repo = await createRepo();
    await repo.sh(['branch', 'feature/login']);
    const dashboard = new DashboardService(cli(home(), repo.root, providers().all).container);
    const dashboardServer = createDashboardServer(dashboard, new Map([['/', Buffer.from('')]]));
    const { server } = dashboardServer;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = String((server.address() as AddressInfo).port);
      const base = `http://127.0.0.1:${port}/api`;
      const post = (url: string, body: unknown) =>
        fetch(`${base}${url}`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Origin: `http://127.0.0.1:${port}`,
            'X-Harness-Dashboard': '1',
          },
          body: JSON.stringify(body),
        });
      const project = await dashboard.addProject(repo.root);

      const listed = (await (await fetch(`${base}/projects/${project.id}/branches`)).json()) as {
        branches: { name: string; current: boolean }[];
        changedFiles: number;
      };
      expect(listed.changedFiles).toBe(0);
      expect(listed.branches.find(({ current }) => current)?.name).toBe('main');

      const switched = await post(`/projects/${project.id}/checkout`, { branch: 'feature/login' });
      expect(switched.status).toBe(200);
      expect(await switched.json()).toMatchObject({ branch: 'feature/login' });
      expect(await repo.sh(['branch', '--show-current'])).toBe('feature/login');

      await repo.write('README.md', '# mine\n');
      const refused = await post(`/projects/${project.id}/checkout`, { branch: 'main' });
      expect(refused.status).toBe(409);
      expect(((await refused.json()) as { error: string }).error).toMatch(/uncommitted changes/);
      expect(await repo.sh(['branch', '--show-current'])).toBe('feature/login');
      expect(await repo.read('README.md')).toBe('# mine\n');

      const unknown = await post(`/projects/${project.id}/checkout`, { branch: 'nope' });
      expect(unknown.status).toBe(409);
    } finally {
      await dashboardServer.stop();
    }
  });
});
