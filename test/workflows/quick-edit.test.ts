import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { FileLeases } from '../../src/persistence/record-store.js';
import { QuickEditService } from '../../src/workflows/edit/quick-edit.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();

describe('QuickEditService', () => {
  it('runs one write-mode call in the checkout on its branch and reports what changed', async () => {
    const repo = await createRepo();
    await repo.sh(['branch', 'feature/x']);
    await repo.sh(['symbolic-ref', 'HEAD', 'refs/heads/feature/x']);
    await repo.write('README.md', '# my own edit\n');
    const agent = new MockAgentProvider({
      id: 'codex',
      replies: async (request) => {
        await writeFile(path.join(request.workingDirectory, 'src', 'app.ts'), 'export {};\n');
        await writeFile(path.join(request.workingDirectory, 'NEW.md'), 'new\n');
        return { output: 'Changed app.ts', sessionId: 'session-1' };
      },
    });
    const service = new QuickEditService({
      agents: new AgentRegistry([agent]),
      workspaces: repo.manager(),
      git: repo.git,
    });

    const result = await service.run({
      repository: path.join(repo.root, 'src'),
      providerId: 'codex',
      model: 'small-model',
      effort: 'low',
      prompt: 'Empty app.ts',
    });

    expect(result).toMatchObject({ root: repo.root, branch: 'feature/x' });
    expect(result.response).toMatchObject({
      status: 'succeeded',
      output: 'Changed app.ts',
      sessionId: 'session-1',
    });
    // The person's own edit isn't counted as the agent's.
    expect(result.changes?.map(({ path: file, status }) => [file, status]).sort()).toEqual([
      ['NEW.md', 'added'],
      ['src/app.ts', 'modified'],
    ]);
    const [call] = agent.calls;
    expect(call?.request).toMatchObject({
      mode: 'write',
      workingDirectory: repo.root,
      model: 'small-model',
      effort: 'low',
    });
    expect(call?.request.prompt).toMatch(/Do not commit[\s\S]*Request:\nEmpty app\.ts$/);
    // Nothing committed, branch unchanged, the person's edit kept.
    expect(await repo.sh(['rev-list', '--count', 'HEAD'])).toBe('1');
    expect(await repo.sh(['branch', '--show-current'])).toBe('feature/x');
    expect(await repo.read('README.md')).toBe('# my own edit\n');
  });

  it('continues a session, and refuses unknown agents and a busy checkout', async () => {
    const repo = await createRepo();
    const agent = new MockAgentProvider({ id: 'claude-code', fallbackReply: { output: 'ok' } });
    const service = new QuickEditService({
      agents: new AgentRegistry([agent]),
      workspaces: repo.manager(),
      git: repo.git,
    });

    const followUp = await service.run({
      repository: repo.root,
      providerId: 'claude-code',
      prompt: 'And the tests',
      sessionId: 'earlier',
    });
    expect(followUp.changes).toEqual([]);
    expect(agent.calls[0]?.request.sessionId).toBe('earlier');

    await expect(
      service.run({ repository: repo.root, providerId: 'nope', prompt: 'x' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });

    const gitDir = await repo.sh(['rev-parse', '--absolute-git-dir']);
    const lease = await new FileLeases(path.join(gitDir, 'orch-ai')).acquire('checkout');
    try {
      await expect(
        service.run({ repository: repo.root, providerId: 'claude-code', prompt: 'x' }),
      ).rejects.toThrow(/Another orch.id/);
    } finally {
      await lease.release();
    }
    expect(agent.calls).toHaveLength(1);
  });
});
