import { describe, expect, it, vi } from 'vitest';

import { realpath } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import path from 'node:path';

import { acceptDashboardRequest, createDashboardServer } from '../../src/dashboard/http.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { DashboardService } from '../../src/dashboard/service.js';
import { agents, cli, makeProject, REVISE, useHarnessHomes } from '../cli/harness.js';
import { branchHash } from '../../src/workspace/branch-name.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();
const home = useHarnessHomes();

describe('dashboard origin checks', () => {
  const local = { host: '127.0.0.1:4173' };
  const mutation = { ...local, origin: 'http://127.0.0.1:4173', 'x-harness-dashboard': '1' };

  it('restricts browser reads and mutations to the loopback origin', () => {
    expect(acceptDashboardRequest({ method: 'GET', headers: local }, 4173)).toBe(true);
    expect(acceptDashboardRequest({ method: 'POST', headers: mutation }, 4173)).toBe(true);
    expect(acceptDashboardRequest({ method: 'POST', headers: local }, 4173)).toBe(false);
    expect(
      acceptDashboardRequest(
        { method: 'POST', headers: { ...mutation, origin: 'https://other.invalid' } },
        4173,
      ),
    ).toBe(false);
    expect(
      acceptDashboardRequest(
        { method: 'GET', headers: { ...local, 'sec-fetch-site': 'cross-site' } },
        4173,
      ),
    ).toBe(false);
    expect(
      acceptDashboardRequest({ method: 'GET', headers: { host: 'elsewhere.invalid:4173' } }, 4173),
    ).toBe(false);
  });
});

describe('dashboard task and project integration', () => {
  it('can keep a task on the current branch for uncommitted review', async () => {
    const repo = await makeProject(createRepo, { validation: false });
    const agent = agents({});
    const dashboard = new DashboardService(cli(home(), repo.root, agent.providers).container);
    try {
      const project = await dashboard.addProject(repo.root);
      const head = await repo.sh(['rev-parse', 'HEAD']);
      const request = {
        projectId: project.id,
        workflow: 'quick' as const,
        requirements: 'Update the greeting.',
        stayOnBranch: true,
        settings: {},
      };
      const task = await dashboard.start(request);
      await vi.waitFor(
        async () => {
          expect((await dashboard.detail(task.taskId)).row.status).toBe('succeeded');
        },
        { timeout: 5000 },
      );
      expect(await repo.sh(['branch', '--show-current'])).toBe('main');
      expect(await repo.sh(['rev-parse', 'HEAD'])).toBe(head);
      expect(await repo.sh(['branch', '--list'])).toBe('* main');
      expect(await repo.sh(['status', '--short'])).toContain('src/greet.mjs');
      expect(await dashboard.checkout(project.id)).toMatchObject({ branch: 'main', isTask: false });
      expect(await dashboard.handoff(task.taskId)).toMatchObject({
        existingBranch: true,
        commitsAhead: 0,
      });
      const initial = await dashboard.diff(task.taskId);
      expect(initial.diff).toContain('src/greet.mjs');
      await repo.write('README.md', 'Later user edit\n');
      expect(await dashboard.diff(task.taskId)).toEqual(initial);

      const refused = await dashboard.start(request);
      await vi.waitFor(async () => {
        expect((await dashboard.detail(refused.taskId)).row).toMatchObject({
          status: 'failed',
          error: expect.stringContaining('clean working tree'),
        });
      });
      expect(agent.roles()).toEqual(['implementer:codex']);
    } finally {
      await dashboard.stop();
    }
  });

  it('shows the concrete agent after a fallback and keeps the configured chain readable', async () => {
    const repo = await makeProject(createRepo, {
      validation: false,
      routing: { fallbacks: { default: ['claude-code'] } },
    });
    const agent = agents({
      fail: {
        codex: { error: { code: 'RATE_LIMITED', message: 'Rate limited', retryable: false } },
      },
    });
    const dashboard = new DashboardService(cli(home(), repo.root, agent.providers).container);
    try {
      const project = await dashboard.addProject(repo.root);
      const task = await dashboard.start({
        projectId: project.id,
        workflow: 'quick',
        requirements: 'Update the greeting.',
        settings: {},
      });
      await vi.waitFor(
        async () => {
          const detail = await dashboard.detail(task.taskId);
          expect(detail.row.status).toBe('succeeded');
          expect(detail.agentLabels?.['implementer']).toBe('Codex → Claude Code');
          expect(detail.run?.attempts.find(({ stepId }) => stepId === 'implement')).toMatchObject({
            providerLabel: 'Claude Code',
          });
          expect(detail.logs).toContainEqual(
            expect.objectContaining({ step: 'implement', source: 'Claude Code', text: 'Done.' }),
          );
          expect(detail.run?.outputs['implement']).toBe('Done.');
        },
        { timeout: 5000 },
      );
    } finally {
      await dashboard.stop();
    }
  });

  it('automatically runs advice-only UI requests in Architect', async () => {
    const repo = await makeProject(createRepo, { validation: false });
    const agent = agents({ critiques: [REVISE] });
    const dashboard = new DashboardService(cli(home(), repo.root, agent.providers).container);
    try {
      const project = await dashboard.addProject(repo.root);
      const task = await dashboard.start({
        projectId: project.id,
        workflow: 'auto',
        requirements: 'Dont implement anything just give UI and UX advice.',
        projectCheckout: true,
        settings: {},
      });
      await vi.waitFor(async () => {
        const detail = await dashboard.detail(task.taskId);
        expect(detail.row).toMatchObject({ workflow: 'architect', status: 'succeeded' });
        expect(detail.architecture).toMatchObject({
          accepted: false,
          proposal: { title: expect.any(String), steps: ['Add tests', 'Refactor'] },
          critique: { verdict: 'revise' },
        });
        expect(detail.task?.workspace).toBeNull();
        expect(
          detail.logs.some(({ text }) => text.includes('request explicitly asks for read-only')),
        ).toBe(true);
      });
      expect(agent.roles()).toEqual(['architect:claude-code', 'critic:codex']);
      expect(await repo.sh(['branch', '--show-current'])).toBe('main');
      expect(await repo.sh(['status', '--porcelain'])).toBe('');
    } finally {
      await dashboard.stop();
    }
  });

  it.each([false, true])(
    'runs a feature through approval and resume (project checkout: %s)',
    async (projectCheckout) => {
      const repo = await makeProject(createRepo);
      const agent = agents({});
      const localCli = cli(home(), repo.root, agent.providers);
      const dashboard = new DashboardService(localCli.container);
      const project = await dashboard.addProject(repo.root, 'Greeting service');
      const changed = vi.fn();
      const unsubscribe = dashboard.subscribe(changed);
      try {
        const row = await dashboard.start({
          projectId: project.id,
          title: 'Update greeting',
          requirements: 'Make greet greet Ada with punctuation.',
          workflow: 'feature',
          projectCheckout,
          settings: { agents: { implementer: 'codex' }, models: { implementer: 'custom-model' } },
        });
        const auth = await vi.waitFor(
          async () => {
            const detail = await dashboard.detail(row.taskId);
            expect(detail.decision?.kind).toBe('validation');
            return detail.decision;
          },
          { timeout: 5000 },
        );
        expect(auth?.commands?.[0]?.id).toBe('unit');
        expect(dashboard.hasActiveJobs()).toBe(true);
        expect(agent.calls).toHaveLength(0);
        expect(() => {
          dashboard.decide(row.taskId, 'stale-request', 'approve');
        }).toThrow('no longer pending');
        dashboard.decide(row.taskId, auth?.id ?? '', 'approve');
        const final = await vi.waitFor(
          async () => {
            const detail = await dashboard.detail(row.taskId);
            expect(detail.decision?.kind).toBe('workflow');
            expect(detail.task?.validation?.passed).toBe(true);
            expect(detail.task?.review?.verdict).toBe('approve');
            return detail.decision;
          },
          { timeout: 8000 },
        );
        const { diff } = await dashboard.diff(row.taskId);
        expect(diff).toContain('src/greet.mjs');
        if (projectCheckout) {
          expect(await repo.sh(['branch', '--show-current'])).toBe(
            `feature/update-greeting-${branchHash(row.taskId)}`,
          );
          expect((await dashboard.detail(row.taskId)).task?.workspace?.path).toBe(repo.root);
          await expect(
            repo.manager().withProjectCheckout(repo.root, () => Promise.resolve()),
          ).rejects.toThrow('Another orch.id operation');
        }
        dashboard.decide(row.taskId, final?.id ?? '', 'defer');
        await vi.waitFor(
          async () => {
            const detail = await dashboard.detail(row.taskId);
            expect(detail.row.activity).toBe('awaiting-approval');
            expect(detail.decision).toBeNull();
          },
          { timeout: 5000 },
        );
        await dashboard.resume(row.taskId);
        const continued = await vi.waitFor(
          async () => {
            const detail = await dashboard.detail(row.taskId);
            expect(detail.decision?.kind).toBe('workflow');
            return detail.decision;
          },
          { timeout: 6000 },
        );
        expect(continued?.id).not.toBe(final?.id);
        dashboard.decide(row.taskId, continued?.id ?? '', 'approve');
        await vi.waitFor(
          async () => {
            expect((await dashboard.detail(row.taskId)).row.status).toBe('succeeded');
            expect(dashboard.hasActiveJobs()).toBe(false);
            expect((await dashboard.overview(project.id)).metrics.passed).toBe(1);
          },
          { timeout: 6000 },
        );
        expect((await dashboard.overview(project.id)).metrics).toMatchObject({
          runs: 1,
          passed: 1,
          // Plan, implement and review: one call each.
          agentAttempts: 3,
        });
        expect(
          (await dashboard.detail(row.taskId)).logs.some((line) => line.text === 'Done.'),
        ).toBe(true);
        expect((await dashboard.archives(row.taskId)).map((archive) => archive.stepId)).toContain(
          'validate',
        );
        expect(agent.calls.find(({ role }) => role === 'implementer')?.request.model).toBe(
          'custom-model',
        );
        expect((await dashboard.detail(row.taskId)).stages).toContainEqual({
          id: 'final-approval',
          kind: 'approval',
        });
        expect(changed).toHaveBeenCalledWith(row.taskId);
        const cliStatus = await localCli.run(['status', '--json']);
        expect(cliStatus.out).toContain(row.taskId);
        expect(await repo.sh(['status', '--porcelain'])).toBe('');
        if (projectCheckout) {
          expect(await repo.sh(['branch', '--show-current'])).toBe(
            `feature/update-greeting-${branchHash(row.taskId)}`,
          );
          expect((await repo.sh(['log', '-1', '--format=%B'])).trimEnd()).toBe('Update greeting');
        }
      } finally {
        unsubscribe();
        await dashboard.stop();
      }
    },
    24_000,
  );

  it('shows remaining context from each agent’s latest measured turn', async () => {
    const repo = await createRepo();
    let turn = 0;
    const codex = new MockAgentProvider({
      id: 'codex',
      replies: async (request) => {
        turn += 1;
        await repo.write('README.md', `# Turn ${turn}\n`, request.workingDirectory);
        return {
          output: 'Updated README',
          usage: { inputTokens: 90 * turn, outputTokens: 10 * turn },
        };
      },
    });
    const claude = new MockAgentProvider({ id: 'claude-code', fallbackReply: { output: 'Done' } });
    const dashboard = new DashboardService(
      cli(home(), repo.root, [codex, claude], {
        config: { context: { compaction: { contextWindows: { codex: 1000 } } } },
      }).container,
    );
    try {
      const project = await dashboard.addProject(repo.root);
      expect((await dashboard.overview()).metrics.byProvider).toContainEqual(
        expect.objectContaining({
          id: 'codex',
          context: { windowTokens: 1000, remainingTokens: null, measuredAt: null },
        }),
      );
      for (const [index, left] of [900, 800].entries()) {
        const row = await dashboard.start({
          projectId: project.id,
          workflow: 'quick',
          requirements: `Update the README, task ${index + 1}.`,
          settings: { agents: { implementer: 'codex' } },
        });
        await vi.waitFor(
          async () => {
            const detail = await dashboard.detail(row.taskId);
            expect(detail.row.status).toBe('succeeded');
            expect(detail.agents).toContainEqual(
              expect.objectContaining({
                id: 'codex',
                context: expect.objectContaining({ windowTokens: 1000, remainingTokens: left }),
              }),
            );
          },
          { timeout: 5000 },
        );
      }
      const { byProvider } = (await dashboard.overview(project.id)).metrics;
      expect(byProvider).toContainEqual(
        expect.objectContaining({
          id: 'codex',
          calls: 2,
          tokens: 300,
          context: expect.objectContaining({ remainingTokens: 800 }),
        }),
      );
      expect(byProvider).toContainEqual(
        expect.objectContaining({
          id: 'claude-code',
          context: { windowTokens: null, remainingTokens: null, measuredAt: null },
        }),
      );
    } finally {
      await dashboard.stop();
    }
  }, 15_000);

  it('cancels a task waiting for validation approval before an agent runs', async () => {
    const repo = await makeProject(createRepo);
    const agent = agents({});
    const dashboard = new DashboardService(cli(home(), repo.root, agent.providers).container);
    try {
      const project = await dashboard.addProject(repo.root);
      const row = await dashboard.start({
        projectId: project.id,
        workflow: 'fix',
        requirements: 'Fix the greeting.',
        settings: {},
      });
      await vi.waitFor(
        async () => {
          expect((await dashboard.detail(row.taskId)).decision?.kind).toBe('validation');
        },
        { timeout: 5000 },
      );
      await dashboard.cancel(row.taskId);
      await vi.waitFor(
        async () => {
          const detail = await dashboard.detail(row.taskId);
          expect(detail.decision).toBeNull();
          expect(detail.row.status).toBe('canceled');
        },
        { timeout: 5000 },
      );
      expect(agent.calls).toHaveLength(0);
      expect(await repo.sh(['status', '--porcelain'])).toBe('');
    } finally {
      await dashboard.stop();
    }
  });

  it('binds a memory preview to its project and writes only on explicit approval', async () => {
    const repo = await createRepo();
    const other = await createRepo();
    const dashboard = new DashboardService(cli(home(), repo.root, agents({}).providers).container);
    const project = await dashboard.addProject(repo.root);
    const unrelated = await dashboard.addProject(other.root);
    const proposed = await dashboard.proposeMemory(project.id, {
      summary: 'Document README conventions',
      operations: [
        {
          op: 'add-entry',
          section: 'conventions',
          text: 'Keep setup steps in README.md.',
          paths: ['README.md'],
        },
      ],
    });
    expect((await dashboard.memory(project.id)).memory.entries.conventions).toEqual([]);
    await expect(dashboard.applyMemory(unrelated.id, proposed.update.id)).rejects.toThrow(
      'Preview the edit again',
    );
    const { files } = await dashboard.applyMemory(project.id, proposed.update.id);
    expect(files).toHaveLength(1);
    expect(await repo.read(files[0] ?? '')).toBe(proposed.preview.files[0]?.after);
    expect((await dashboard.memory(project.id)).memory.entries.conventions[0]?.text).toBe(
      'Keep setup steps in README.md.',
    );
    await expect(dashboard.applyMemory(project.id, proposed.update.id)).rejects.toThrow(
      'Preview the edit again',
    );
    await dashboard.removeProject(project.id);
    expect((await dashboard.overview()).projects.map(({ id }) => id)).toEqual([unrelated.id]);
  });
});

describe('finding projects on disk', () => {
  it('browses and searches folders, marks added projects, and accepts ~ paths', async () => {
    const repo = await makeProject(createRepo);
    const userHome = await realpath(path.dirname(repo.root));
    const localCli = cli(home(), repo.root, agents({}).providers);
    const dashboard = new DashboardService(localCli.container, { userHome });
    const name = path.basename(repo.root);

    const before = await dashboard.browseDirectories();
    expect(before).toMatchObject({ path: userHome, home: userHome });
    expect(before.entries).toContainEqual({
      name,
      path: await realpath(repo.root),
      repository: true,
    });

    const found = await dashboard.findRepositories(name.slice(0, 3));
    expect(found.results.map((r) => r.path)).toEqual([await realpath(repo.root)]);

    const project = await dashboard.addProject(`~/${name}`);
    expect(project.root).toBe(await realpath(repo.root));
    expect((await dashboard.findRepositories(name)).results[0]?.projectId).toBe(project.id);
    expect((await dashboard.browseDirectories('~')).entries[0]?.projectId).toBe(project.id);
    await expect(dashboard.addProject('relative/path')).rejects.toMatchObject({ status: 400 });
    await expect(dashboard.browseDirectories('~/missing')).rejects.toMatchObject({ status: 404 });

    const dashboardServer = createDashboardServer(dashboard, new Map([['/', Buffer.from('')]]));
    const { server } = dashboardServer;
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/api`;
      const search = await fetch(`${base}/directories/search?q=${encodeURIComponent(name)}`);
      expect(search.status).toBe(200);
      expect(((await search.json()) as { results: unknown[] }).results).toHaveLength(1);
      const listing = await fetch(`${base}/directories?path=${encodeURIComponent('~')}`);
      expect(((await listing.json()) as { path: string }).path).toBe(userHome);
      expect((await fetch(`${base}/directories/search?q=`)).status).toBe(400);
      expect((await fetch(`${base}/directories?path=nope`)).status).toBe(400);
    } finally {
      await dashboardServer.stop();
    }
  });
});
