import { existsSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { FileLeases } from '../../src/persistence/record-store.js';
import { useGitSandbox } from './git-repo.js';

const { createRepo } = useGitSandbox();

describe('WorkspaceManager branch switching', () => {
  it('lists local branches and switches the checkout without running hooks', async () => {
    const repo = await createRepo();
    await repo.sh(['branch', 'feature/login']);
    await repo.sh(['branch', 'harness/task-1']);
    // A hook that would leave a marker if Git ran it.
    const hooks = path.join(repo.dir, 'hooks');
    await repo.write('post-checkout', '#!/bin/sh\ntouch "$GIT_DIR/../hook-ran"\n', hooks);
    await repo.sh(['config', 'core.hooksPath', hooks]);
    await repo.write('scratch.txt', 'untracked notes\n');
    const manager = repo.manager();

    const branches = await manager.listBranches(repo.root);
    expect(branches.map(({ name }) => name).sort()).toEqual([
      'feature/login',
      'harness/task-1',
      'main',
    ]);
    expect(branches.find(({ name }) => name === 'main')).toMatchObject({ current: true });
    expect(branches.find(({ name }) => name === 'harness/task-1')).toMatchObject({ isTask: true });

    const info = await manager.switchBranch(repo.root, 'feature/login');
    expect(info.branch).toBe('feature/login');
    expect(await repo.sh(['branch', '--show-current'])).toBe('feature/login');
    // Untracked files stay; hooks didn't run.
    expect(await repo.read('scratch.txt')).toBe('untracked notes\n');
    expect(existsSync(path.join(repo.root, 'hook-ran'))).toBe(false);
  });

  it('refuses with uncommitted changes, unknown or option-like names, and a held lease', async () => {
    const repo = await createRepo();
    await repo.sh(['branch', 'other']);
    const manager = repo.manager();

    await expect(manager.switchBranch(repo.root, 'missing')).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
    await expect(manager.switchBranch(repo.root, '--orphan')).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });

    await repo.write('README.md', '# my edit\n');
    await expect(manager.switchBranch(repo.root, 'other')).rejects.toMatchObject({
      code: 'UNCOMMITTED_CHANGES',
    });
    expect(await repo.read('README.md')).toBe('# my edit\n');
    expect(await repo.sh(['branch', '--show-current'])).toBe('main');
    await repo.sh(['checkout-index', '--force', '--', 'README.md']);

    const gitDir = await repo.sh(['rev-parse', '--absolute-git-dir']);
    const lease = await new FileLeases(path.join(gitDir, 'orch-ai')).acquire('checkout');
    try {
      await expect(manager.switchBranch(repo.root, 'other')).rejects.toThrow(/Another orch.id/);
    } finally {
      await lease.release();
    }
    await manager.switchBranch(repo.root, 'other');
    expect(await repo.sh(['branch', '--show-current'])).toBe('other');
  });

  it('marks branches checked out in another worktree', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'main',
      taskId: 'task-1',
    });
    const branch = (await manager.listBranches(repo.root)).find(
      ({ name }) => name === workspace.branch,
    );
    expect(branch).toMatchObject({ checkedOutElsewhere: true, isTask: true, current: false });
    await expect(manager.switchBranch(repo.root, workspace.branch)).rejects.toThrow();
    expect(await repo.sh(['branch', '--show-current'])).toBe('main');
  });
});
