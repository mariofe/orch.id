import { describe, expect, it } from 'vitest';

import { branchHash, branchSlug, taskBranchName } from '../../src/workspace/branch-name.js';
import { branchTypeFor } from '../../src/workflows/feature/run.js';
import { useGitSandbox } from './git-repo.js';

const { createRepo } = useGitSandbox();

describe('task branch names', () => {
  it('takes two or three meaningful words of the request', () => {
    expect(branchSlug('Add a retry button to the dashboard')).toBe('add-retry-button');
    expect(branchSlug('Fix login')).toBe('fix-login');
    expect(branchSlug('Ändere die Überschrift!')).toBe('andere-die-uberschrift');
    expect(branchSlug('Rename `getUserById` → findUser')).toBe('rename-getuserbyid-finduser');
    expect(branchSlug('a'.repeat(40))).toBe('a'.repeat(16));
    expect(branchSlug('!!! ???')).toBe('changes');
    expect(branchSlug(undefined)).toBe('changes');
  });

  it('ends with a stable hash of the task id', () => {
    expect(branchHash('task-1')).toMatch(/^[0-9a-f]{7}$/);
    expect(branchHash('task-1')).toBe(branchHash('task-1'));
    expect(branchHash('task-1')).not.toBe(branchHash('task-2'));
    expect(
      taskBranchName({ type: 'bugfix', description: 'Fix the login redirect', taskId: 't' }),
    ).toBe(`bugfix/fix-login-redirect-${branchHash('t')}`);
  });

  it('types branches by category, else by workflow', () => {
    expect(branchTypeFor('feature')).toBe('feature');
    expect(branchTypeFor('fix')).toBe('bugfix');
    expect(branchTypeFor('quick')).toBe('chore');
    expect(branchTypeFor('fix', 'test-generation')).toBe('test');
    expect(branchTypeFor('feature', 'ui')).toBe('feature');
    expect(branchTypeFor('quick', 'bug-fix')).toBe('bugfix');
  });

  it('is the default in the workspace manager, and still counts as a task branch', async () => {
    const repo = await createRepo();
    const manager = repo.manager({ branchPrefix: undefined });
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 'add-retry',
      description: 'Add a retry button',
      branchType: 'feature',
    });
    expect(workspace.branch).toBe(`feature/add-retry-button-${branchHash('add-retry')}`);
    expect(await repo.sh(['rev-parse', '--abbrev-ref', 'HEAD'], workspace.path)).toBe(
      workspace.branch,
    );
    expect(await manager.isTaskBranch(repo.root, workspace.branch)).toBe(true);
    expect(await manager.isTaskBranch(repo.root, 'feature/mine')).toBe(false);
    expect(await manager.isTaskBranch(repo.root, 'main')).toBe(false);

    const untyped = await manager.create({ repository: repo.root, base: 'HEAD', taskId: 'x' });
    expect(untyped.workspace.branch).toBe(`task/changes-${branchHash('x')}`);
    await expect(
      manager.create({ repository: repo.root, base: 'HEAD', taskId: 'y', branchType: '../x' }),
    ).rejects.toMatchObject({ code: 'INVALID_TASK_ID' });
  });
});
