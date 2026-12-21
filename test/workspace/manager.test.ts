import { existsSync } from 'node:fs';
import { mkdir, symlink } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import type { WorkspaceApprovalRequest } from '../../src/workspace/manager.js';
import { useGitSandbox, type TestRepo } from './git-repo.js';

const { createRepo } = useGitSandbox();

/** Snapshot of the user's checkout: status, HEAD and the content of files. */
async function userState(repo: TestRepo, files: string[]) {
  return {
    status: await repo.sh(['status', '--porcelain=v1', '--untracked-files=all']),
    head: await repo.sh(['rev-parse', 'HEAD']),
    branch: await repo.sh(['symbolic-ref', '--short', 'HEAD']),
    stashes: await repo.sh(['stash', 'list']).catch(() => 'forbidden'),
    files: await Promise.all(files.map((f) => repo.read(f).catch(() => '<missing>'))),
  };
}

describe('detectRepository', () => {
  it('reports root, branch, head and a clean status', async () => {
    const repo = await createRepo();
    const info = await repo.manager().detect(path.join(repo.root, 'src'));
    expect(info).toMatchObject({
      root: repo.root,
      branch: 'main',
      isWorktree: false,
      isShallow: false,
      operationInProgress: undefined,
      status: { dirty: false },
    });
    expect(info.headCommit).toMatch(/^[0-9a-f]{40}$/);
  });

  it('classifies staged, unstaged and untracked changes (paths with spaces too)', async () => {
    const repo = await createRepo();
    await repo.write('README.md', '# changed\n');
    await repo.write('src/app.ts', 'staged\n');
    await repo.sh(['add', 'src/app.ts']);
    await repo.write('new dir/notes with space.md', 'hi\n');
    const { status } = await repo.manager().detect(repo.root);
    expect(status).toEqual({
      staged: ['src/app.ts'],
      unstaged: ['README.md'],
      untracked: ['new dir/notes with space.md'],
      conflicted: [],
      dirty: true,
    });
  });

  it('detects a merge in progress and conflicted files', async () => {
    const repo = await createRepo();
    await repo.sh(['branch', 'other']);
    await repo.write('README.md', 'main side\n');
    await repo.commitAll('main');
    const otherTree = path.join(repo.dir, 'other');
    await repo.sh(['worktree', 'add', '--quiet', otherTree, 'other']);
    await repo.write('README.md', 'other side\n', otherTree);
    await repo.commitAll('other', otherTree);
    await repo.git.run(['merge', 'other'], { cwd: repo.root, allowFailure: true });
    const info = await repo.manager().detect(repo.root);
    expect(info.operationInProgress).toBe('merge');
    expect(info.status.conflicted).toEqual(['README.md']);
  });

  it('rejects directories outside a repository', async () => {
    const repo = await createRepo();
    const outside = path.join(repo.dir, 'plain');
    await mkdir(outside);
    await expect(repo.manager().detect(outside)).rejects.toThrow(/Not inside a Git working tree/);
  });
});

describe('WorkspaceManager.create', () => {
  it('leaves a dirty project checkout and its branch untouched', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    await repo.write('README.md', 'local edit\n');
    const before = await userState(repo, ['README.md']);
    await expect(
      manager.withProjectCheckout(repo.root, (create) =>
        create({ repository: repo.root, base: 'HEAD', taskId: 'dirty-project' }),
      ),
    ).rejects.toThrow('must be clean');
    expect(await userState(repo, ['README.md'])).toEqual(before);
    expect(await manager.get('dirty-project')).toBeUndefined();
  });

  it('requires the original task branch to resume using the project checkout', async () => {
    const repo = await createRepo();
    const work = vi.fn(() => Promise.resolve());
    await expect(
      repo.manager().withProjectCheckout(repo.root, work, 'harness/paused-task'),
    ).rejects.toThrow('harness/paused-task');
    expect(work).not.toHaveBeenCalled();
  });

  it('creates a branch and worktree at the explicit base commit', async () => {
    const repo = await createRepo();
    const first = await repo.sh(['rev-parse', 'HEAD']);
    await repo.write('src/app.ts', 'v2\n');
    await repo.commitAll('second');

    const manager = repo.manager();
    const { workspace, warnings } = await manager.create({
      repository: repo.root,
      base: first,
      taskId: 'add-feature',
      description: 'Add feature',
    });
    expect(warnings).toEqual([]);
    expect(workspace).toMatchObject({
      taskId: 'add-feature',
      branch: 'harness/add-feature',
      path: path.join(repo.dir, 'worktrees', 'add-feature'),
      repositoryRoot: repo.root,
      baseRef: first,
      baseCommit: first,
      status: 'active',
    });
    expect(await repo.read('src/app.ts', workspace.path)).toBe(
      'export const a = 1;\nexport const b = 2;\n',
    );
    const info = await manager.detect(workspace.path);
    expect(info).toMatchObject({
      branch: 'harness/add-feature',
      isWorktree: true,
      headCommit: first,
    });
    expect(await manager.get('add-feature')).toEqual(workspace);
  });

  it('resolves symbolic bases once and records both', async () => {
    const repo = await createRepo();
    const head = await repo.sh(['rev-parse', 'HEAD']);
    const { workspace } = await repo.manager().create({ repository: repo.root, base: 'main' });
    expect(workspace).toMatchObject({ baseRef: 'main', baseCommit: head });
  });

  it('generates unique, branch-safe task ids', async () => {
    const repo = await createRepo();
    const manager = repo.manager({ now: () => new Date('2026-12-17T10:20:30Z') });
    const a = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      description: 'Fix: the Bug!',
    });
    const b = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      description: 'Fix: the Bug!',
    });
    expect(a.workspace.taskId).toMatch(/^fix-the-bug-20261217-102030-[0-9a-f]{6}$/);
    expect(a.workspace.taskId).not.toBe(b.workspace.taskId);
  });

  it('warns about uncommitted changes and leaves them untouched', async () => {
    const repo = await createRepo();
    await repo.write('README.md', '# user edit\n');
    await repo.write('src/app.ts', 'staged edit\n');
    await repo.sh(['add', 'src/app.ts']);
    await repo.write('scratch.txt', 'user notes\n');
    const before = await userState(repo, ['README.md', 'src/app.ts', 'scratch.txt']);

    const { workspace, warnings } = await repo
      .manager()
      .create({ repository: repo.root, base: 'HEAD' });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(
      /uncommitted changes \(1 staged, 1 modified, 1 untracked\) that are NOT included/,
    );
    expect(workspace.warnings).toEqual(warnings);
    expect(await userState(repo, ['README.md', 'src/app.ts', 'scratch.txt'])).toEqual(before);
    expect(existsSync(path.join(workspace.path, 'scratch.txt'))).toBe(false);
    expect(await repo.read('README.md', workspace.path)).toBe('# demo\n');
  });

  it.each([
    ['an unknown base', { base: 'no-such-ref' }, 'INVALID_BASE'],
    ['an option-like base', { base: '--all' }, 'INVALID_BASE'],
    ['an invalid task id', { base: 'HEAD', taskId: 'Bad Id' }, 'INVALID_TASK_ID'],
    ['a path-traversal task id', { base: 'HEAD', taskId: '../x' }, 'INVALID_TASK_ID'],
  ])('rejects %s', async (_name, options, code) => {
    const repo = await createRepo();
    await expect(
      repo.manager().create({ repository: repo.root, ...options }),
    ).rejects.toMatchObject({ code });
    expect(existsSync(path.join(repo.dir, 'worktrees'))).toBe(false);
  });

  it('refuses to reuse an existing branch or task id', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    await repo.sh(['branch', 'harness/taken']);
    await expect(
      manager.create({ repository: repo.root, base: 'HEAD', taskId: 'taken' }),
    ).rejects.toMatchObject({
      code: 'BRANCH_EXISTS',
    });
    await manager.create({ repository: repo.root, base: 'HEAD', taskId: 'once' });
    await expect(
      manager.create({ repository: repo.root, base: 'HEAD', taskId: 'once' }),
    ).rejects.toMatchObject({
      code: 'BRANCH_EXISTS',
    });
  });

  it('refuses a workspace root inside the repository', async () => {
    const repo = await createRepo();
    const manager = repo.manager({ root: path.join(repo.root, '.worktrees') });
    await expect(manager.create({ repository: repo.root, base: 'HEAD' })).rejects.toThrow(
      /outside the repository/,
    );
  });
});

describe('WorkspaceManager: changes', () => {
  it('collects tracked edits, deletions, renames, untracked and binary files with counts', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    const w = workspace.path;

    await repo.write(
      'src/app.ts',
      'export const a = 1;\nexport const b = 3;\nexport const c = 4;\n',
      w,
    );
    await repo.sh(['mv', 'README.md', 'DOCS.md'], w);
    await repo.commitAll('rename and edit', w);
    await repo.write('src/new.ts', 'line 1\nline 2\nline 3', w); // no trailing newline
    await repo.write('image.bin', Buffer.from([0, 1, 2, 3]), w);
    await repo.write('src/staged.ts', 'x\n', w);
    await repo.sh(['add', 'src/staged.ts'], w);

    const changes = await manager.changes('t');
    expect(changes.files).toEqual([
      {
        path: 'DOCS.md',
        previousPath: 'README.md',
        status: 'renamed',
        additions: 0,
        deletions: 0,
        binary: false,
      },
      { path: 'src/app.ts', status: 'modified', additions: 2, deletions: 1, binary: false },
      { path: 'src/staged.ts', status: 'added', additions: 1, deletions: 0, binary: false },
      { path: 'image.bin', status: 'untracked', additions: null, deletions: 0, binary: true },
      { path: 'src/new.ts', status: 'untracked', additions: 3, deletions: 0, binary: false },
    ]);
    expect(changes.untracked).toEqual(['image.bin', 'src/new.ts']);
    expect(changes.summary).toEqual({
      filesChanged: 5,
      additions: 6,
      deletions: 1,
      untrackedFiles: 2,
      binaryFiles: 1,
      commitsAhead: 1,
      uncommitted: true,
    });
    expect(changes.hasChanges).toBe(true);

    const diff = await manager.diff('t');
    expect(diff).toContain('rename from README.md');
    expect(diff).toContain('+export const c = 4;');
    // New (untracked) files are in the diff too, and the index is left alone.
    expect(diff).toContain('src/new.ts');
    expect(await repo.sh(['diff', '--cached', '--name-only'])).toBe('');
  });

  it('reports no changes for a fresh workspace', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    await manager.create({ repository: repo.root, base: 'HEAD', taskId: 't' });
    const changes = await manager.changes('t');
    expect(changes.hasChanges).toBe(false);
    expect(changes.summary).toMatchObject({
      filesChanged: 0,
      additions: 0,
      deletions: 0,
      commitsAhead: 0,
    });
  });

  it('commits only inside the worktree', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    await repo.write('user.txt', 'mine\n');
    await repo.write('feature.ts', 'feature\n', workspace.path);

    const commit = await manager.commit('t', 'Add feature');
    expect(commit).toMatch(/^[0-9a-f]{40}$/);
    expect(await manager.commit('t', 'nothing')).toBeUndefined();
    expect(await repo.sh(['log', '-1', '--format=%s', 'harness/t'])).toBe('Add feature');
    expect(await repo.sh(['status', '--porcelain'])).toBe('?? user.txt');
    expect(await repo.sh(['rev-list', '--count', 'main'])).toBe('1');
  });
});

describe('WorkspaceManager: inspect, list and cleanup', () => {
  it('lists and inspects workspaces per repository', async () => {
    const repo = await createRepo();
    const other = await createRepo();
    const manager = repo.manager();
    await manager.create({ repository: repo.root, base: 'HEAD', taskId: 'one' });
    await manager.create({ repository: other.root, base: 'HEAD', taskId: 'two' });

    expect((await manager.list()).map((w) => w.taskId).sort()).toEqual(['one', 'two']);
    expect((await manager.list({ repository: repo.root })).map((w) => w.taskId)).toEqual(['one']);
    const inspection = await manager.inspect('one');
    expect(inspection).toMatchObject({ exists: true, changes: { hasChanges: false } });
    await expect(manager.inspect('ghost')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  it('removes an unchanged workspace and its branch without asking', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    const approve = vi.fn(() => true);
    const result = await manager.remove('t', { approve });

    expect(result).toMatchObject({ removed: true, workspace: { status: 'removed' } });
    expect(approve).not.toHaveBeenCalled();
    expect(existsSync(workspace.path)).toBe(false);
    expect(await repo.sh(['branch', '--list', 'harness/t'])).toBe('');
    expect(await manager.list()).toEqual([]);
    expect(await manager.list({ includeRemoved: true })).toHaveLength(1);
    expect(await manager.remove('t')).toMatchObject({ removed: false, reason: 'already-removed' });
  });

  it.each([
    [
      'uncommitted edits',
      async (repo: TestRepo, w: string) => repo.write('src/app.ts', 'edited\n', w),
    ],
    ['untracked files', async (repo: TestRepo, w: string) => repo.write('new.txt', 'new\n', w)],
    [
      'unmerged commits',
      async (repo: TestRepo, w: string) => {
        await repo.write('new.txt', 'new\n', w);
        await repo.commitAll('work', w);
      },
    ],
  ])('requires approval to remove a workspace with %s', async (_name, change) => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    await change(repo, workspace.path);

    // No approver, a refusal, a non-boolean "yes" and a throwing approver all keep the work.
    expect(await manager.remove('t')).toMatchObject({ removed: false, reason: 'approval-denied' });
    expect(await manager.remove('t', { approve: () => false })).toMatchObject({ removed: false });
    expect(await manager.remove('t', { approve: () => 'yes' as unknown as boolean })).toMatchObject(
      {
        removed: false,
      },
    );
    expect(
      await manager.remove('t', {
        approve: () => {
          throw new Error('ui down');
        },
      }),
    ).toMatchObject({ removed: false });
    expect(existsSync(workspace.path)).toBe(true);

    const requests: WorkspaceApprovalRequest[] = [];
    const result = await manager.remove('t', {
      approve: (request) => {
        requests.push(request);
        return true;
      },
    });
    expect(result.removed).toBe(true);
    expect(requests[0]).toMatchObject({ action: 'remove', workspace: { taskId: 't' } });
    expect(requests[0]?.changes.filesChanged).toBeGreaterThan(0);
    expect(existsSync(workspace.path)).toBe(false);
  });

  it('preserves failed workspaces for debugging unless removal includes them', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    await repo.write('debug.log', 'trace\n', workspace.path);
    await manager.setStatus('t', 'failed');

    await expect(manager.remove('t', { approve: () => true })).rejects.toMatchObject({
      code: 'PRESERVED',
    });
    expect(existsSync(workspace.path)).toBe(true);
    expect(await manager.remove('t', { includeFailed: true })).toMatchObject({
      reason: 'approval-denied',
    });
    expect(await manager.remove('t', { includeFailed: true, approve: () => true })).toMatchObject({
      removed: true,
    });
  });

  it('finalize removes only successful, unchanged workspaces', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const clean = await manager.create({ repository: repo.root, base: 'HEAD', taskId: 'clean' });
    const changed = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 'changed',
    });
    const failed = await manager.create({ repository: repo.root, base: 'HEAD', taskId: 'failed' });
    await repo.write('x.txt', 'x\n', changed.workspace.path);

    expect(
      await manager.finalize('clean', 'succeeded', { cleanup: 'remove-if-unchanged' }),
    ).toMatchObject({
      disposition: 'removed',
    });
    expect(
      await manager.finalize('changed', 'succeeded', { cleanup: 'remove-if-unchanged' }),
    ).toMatchObject({
      disposition: 'kept',
      changes: { untrackedFiles: 1 },
    });
    expect(
      await manager.finalize('failed', 'failed', { cleanup: 'remove-if-unchanged' }),
    ).toMatchObject({
      disposition: 'preserved-for-debugging',
    });
    expect(existsSync(clean.workspace.path)).toBe(false);
    expect(existsSync(changed.workspace.path)).toBe(true);
    expect(existsSync(failed.workspace.path)).toBe(true);
    expect((await manager.get('failed'))?.status).toBe('failed');
  });

  it('cleans up the branch when the worktree directory was deleted by hand', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    const { rm } = await import('node:fs/promises');
    await rm(workspace.path, { recursive: true, force: true });
    expect(await manager.remove('t')).toMatchObject({ removed: true });
    expect(await repo.sh(['worktree', 'list', '--porcelain'])).not.toContain(workspace.path);
    expect(await repo.sh(['branch', '--list', 'harness/t'])).toBe('');
  });
});

describe('WorkspaceManager.merge', () => {
  async function withCommittedWork() {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    await repo.write('feature.ts', 'export const feature = true;\n', workspace.path);
    await manager.commit('t', 'Add feature');
    return { repo, manager, workspace };
  }

  it('requires explicit approval', async () => {
    const { repo, manager } = await withCommittedWork();
    const before = await repo.sh(['rev-parse', 'main']);
    expect(await manager.merge('t', { into: 'main' })).toMatchObject({
      merged: false,
      reason: 'approval-denied',
    });
    expect(await manager.merge('t', { into: 'main', approve: () => false })).toMatchObject({
      merged: false,
    });
    expect(await repo.sh(['rev-parse', 'main'])).toBe(before);
  });

  it('fast-forwards the checked-out target, keeping untracked user files', async () => {
    const { repo, manager } = await withCommittedWork();
    await repo.write('my-notes.txt', 'keep me\n');
    const requests: WorkspaceApprovalRequest[] = [];
    const result = await manager.merge('t', {
      into: 'main',
      approve: (r) => {
        requests.push(r);
        return true;
      },
    });
    expect(result).toMatchObject({
      merged: true,
      workspace: { status: 'merged', mergedInto: 'main' },
    });
    expect(result.commit).toBe(await repo.sh(['rev-parse', 'harness/t']));
    expect(requests[0]).toMatchObject({
      action: 'merge',
      target: 'main',
      changes: { commitsAhead: 1 },
    });
    expect(await repo.read('feature.ts')).toBe('export const feature = true;\n');
    expect(await repo.read('my-notes.txt')).toBe('keep me\n');

    // Merged work can be removed without further approval.
    expect(await manager.remove('t')).toMatchObject({ removed: true });
  });

  it('fast-forwards a target branch that is not checked out by updating the ref only', async () => {
    const { repo, manager } = await withCommittedWork();
    await repo.sh(['branch', 'release']);
    const result = await manager.merge('t', { into: 'release', approve: () => true });
    expect(result.merged).toBe(true);
    expect(await repo.sh(['rev-parse', 'release'])).toBe(await repo.sh(['rev-parse', 'harness/t']));
    expect(existsSync(path.join(repo.root, 'feature.ts'))).toBe(false); // main untouched
  });

  it('refuses to merge into a checkout with uncommitted tracked changes', async () => {
    const { repo, manager } = await withCommittedWork();
    await repo.write('README.md', '# user is editing\n');
    const before = await userState(repo, ['README.md']);
    await expect(manager.merge('t', { into: 'main', approve: () => true })).rejects.toMatchObject({
      code: 'TARGET_DIRTY',
    });
    expect(await userState(repo, ['README.md'])).toEqual(before);
  });

  it('refuses uncommitted workspace changes', async () => {
    const { repo, manager, workspace } = await withCommittedWork();
    await repo.write('more.ts', 'x\n', workspace.path);
    await expect(manager.merge('t', { into: 'main', approve: () => true })).rejects.toMatchObject({
      code: 'UNCOMMITTED_CHANGES',
    });
  });

  it('reports nothing to merge, and refuses failed workspaces', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    await manager.create({ repository: repo.root, base: 'HEAD', taskId: 'empty' });
    expect(await manager.merge('empty', { into: 'main', approve: () => true })).toMatchObject({
      reason: 'nothing-to-merge',
    });
    await manager.setStatus('empty', 'failed');
    await expect(
      manager.merge('empty', { into: 'main', approve: () => true }),
    ).rejects.toMatchObject({
      code: 'INVALID_STATE',
    });
  });

  it('rejects a diverged target for ff-only, and aborts a conflicting merge cleanly', async () => {
    const repo = await createRepo();
    const manager = repo.manager();
    const { workspace } = await manager.create({
      repository: repo.root,
      base: 'HEAD',
      taskId: 't',
    });
    await repo.write('README.md', 'task version\n', workspace.path);
    await manager.commit('t', 'task edit');
    await repo.write('README.md', 'user version\n');
    await repo.commitAll('user edit');
    const before = await userState(repo, ['README.md']);

    await expect(manager.merge('t', { into: 'main', approve: () => true })).rejects.toMatchObject({
      code: 'NOT_FAST_FORWARD',
    });
    const result = await manager.merge('t', {
      into: 'main',
      approve: () => true,
      strategy: 'merge',
    });
    expect(result).toMatchObject({ merged: false, reason: 'conflict', conflicts: ['README.md'] });
    expect(await userState(repo, ['README.md'])).toEqual(before);
    expect((await manager.detect(repo.root)).operationInProgress).toBeUndefined();
  });

  it('creates a merge commit with strategy "merge" when histories diverged without conflict', async () => {
    const { repo, manager } = await withCommittedWork();
    await repo.write('other.txt', 'user\n');
    await repo.commitAll('user work');
    const result = await manager.merge('t', {
      into: 'main',
      approve: () => true,
      strategy: 'merge',
    });
    expect(result.merged).toBe(true);
    expect(await repo.sh(['log', '-1', '--format=%P', 'main'])).toMatch(/^\w{40} \w{40}$/);
  });

  it('never pushes: a configured remote is left unchanged', async () => {
    const { repo, manager } = await withCommittedWork();
    const remote = path.join(repo.dir, 'remote.git');
    await repo.sh(['init', '--quiet', '--bare', remote], repo.dir);
    await repo.sh(['remote', 'add', 'origin', remote]);
    await repo.sh(['config', 'push.autoSetupRemote', 'true']);
    await manager.merge('t', { into: 'main', approve: () => true });
    await manager.remove('t');
    expect(await repo.sh(['for-each-ref', '--format=%(refname)'], remote)).toBe('');
  });
});

describe('symlinked workspace roots', () => {
  it('accepts a worktree reached through a symlink (e.g. macOS /var or a linked home)', async () => {
    const repo = await createRepo();
    const real = path.join(repo.dir, 'real-root');
    const link = path.join(repo.dir, 'linked-root');
    await mkdir(real);
    await symlink(real, link, 'dir');
    const manager = repo.manager({ root: link });
    const { workspace } = await manager.create({
      repository: repo.root,
      taskId: 'linked',
      base: 'HEAD',
    });
    expect(workspace.path.startsWith(link)).toBe(true);
    await repo.write('src/app.ts', 'export const a = 3;\n', workspace.path);
    // Identity checks compare canonical paths, so this is not a mismatch.
    expect((await manager.changes('linked')).summary.filesChanged).toBe(1);
  });
});
