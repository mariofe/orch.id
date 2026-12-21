import { describe, expect, it } from 'vitest';

import { handoffCommands, shellWord } from '../../dashboard/handoff-commands.js';
import { readHandoff } from '../../src/dashboard/handoff.js';
import { GitClient } from '../../src/workspace/git.js';
import { ExecaProcessRunner } from '../../src/infrastructure/process/execa-process-runner.js';
import type { TaskHandoff } from '../../src/dashboard/types.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo } = useGitSandbox();
const isTask = (branch: string) => Promise.resolve(branch.startsWith('harness/'));

/** A GitClient that records each subcommand it runs. */
function recordingGit() {
  const subcommands: string[] = [];
  const inner = new GitClient(new ExecaProcessRunner());
  const git = Object.create(inner) as GitClient;
  git.run = (args, options) => {
    subcommands.push(args[0] ?? '');
    return inner.run(args, options);
  };
  return { git, subcommands };
}

describe('task hand-off', () => {
  it('reads the branch state locally and changes nothing', async () => {
    const repo = await createRepo();
    // A remote only in config: the hand-off must never contact it.
    await repo.sh(['remote', 'add', 'origin', 'https://example.invalid/never-contacted.git']);
    const { workspace } = await repo.manager().create({ repository: repo.root, base: 'main' });
    await repo.write('src/new.ts', 'export {};\n', workspace.path);
    await repo.commitAll('task change', workspace.path);
    await repo.write('scratch.txt', 'not committed\n', workspace.path);
    const refsBefore = await repo.sh(['for-each-ref']);
    const statusBefore = await repo.sh(['status', '--porcelain'], workspace.path);

    const { git, subcommands } = recordingGit();
    const handoff = await readHandoff(git, workspace, isTask);

    expect(handoff).toMatchObject({
      branch: workspace.branch,
      branchExists: true,
      worktreeExists: true,
      projectCheckout: false,
      commitsAhead: 1,
      uncommittedFiles: 1,
      remotes: ['origin'],
      upstream: null,
      checkedOutBranch: 'main',
      worktreeOnBranch: true,
      checkedOutIsTask: false,
    });
    expect(new Set(subcommands)).toEqual(
      new Set(['rev-parse', 'remote', 'for-each-ref', 'symbolic-ref', 'status', 'rev-list']),
    );
    expect(await repo.sh(['for-each-ref'])).toBe(refsBefore);
    expect(await repo.sh(['status', '--porcelain'], workspace.path)).toBe(statusBefore);
  });

  it('reports a deleted branch without failing', async () => {
    const repo = await createRepo();
    const { workspace } = await repo.manager().create({ repository: repo.root, base: 'main' });
    const handoff = await readHandoff(repo.git, { ...workspace, branch: 'harness/gone' }, isTask);
    expect(handoff).toMatchObject({ branchExists: false, commitsAhead: null });
    expect(handoffCommands(handoff)).toEqual([]);
  });
});

describe('hand-off commands', () => {
  const base: TaskHandoff = {
    branch: 'harness/task-1',
    branchExists: true,
    worktreePath: "/work/trees/it's here",
    worktreeExists: true,
    repositoryRoot: '/work/repo',
    baseCommit: 'abcdef0123456789abcdef0123456789abcdef01',
    projectCheckout: false,
    status: 'succeeded',
    mergedInto: null,
    commitsAhead: 2,
    uncommittedFiles: 0,
    remotes: ['upstream', 'origin'],
    upstream: null,
    checkedOutBranch: 'main',
    worktreeOnBranch: true,
    checkedOutIsTask: false,
  };

  it('quotes words for the shell only when needed', () => {
    expect(shellWord('/work/repo')).toBe('/work/repo');
    expect(shellWord("it's here")).toBe(`'it'\\''s here'`);
    expect(shellWord('$(rm -rf ~)')).toBe(`'$(rm -rf ~)'`);
  });

  it('offers open, review, fast-forward merge and push to origin', () => {
    expect(handoffCommands(base).map((c) => c.command)).toEqual([
      `cd '/work/trees/it'\\''s here'`,
      'git -C /work/repo log --oneline abcdef012345..harness/task-1',
      'git -C /work/repo merge --ff-only harness/task-1',
      'git -C /work/repo push -u origin harness/task-1',
    ]);
  });

  it('offers no merge or push for a branch without commits', () => {
    expect(
      handoffCommands({ ...base, commitsAhead: 0, uncommittedFiles: 0 }).map((c) => c.label),
    ).toEqual(['Open the worktree']);
  });

  it('points at the open changes, which the harness never commits', () => {
    const commands = handoffCommands({ ...base, commitsAhead: 0, uncommittedFiles: 2 });
    expect(commands.map((c) => c.label)).toEqual(['Open the worktree', 'See the open changes']);
    expect(commands[1]?.command).toBe(`git -C '/work/trees/it'\\''s here' status --short`);
  });

  it('notices a worktree that left the task branch', async () => {
    const repo = await createRepo();
    const { workspace } = await repo.manager().create({ repository: repo.root, base: 'main' });
    // Detach the worktree's HEAD (as switching its branch elsewhere would).
    await repo.git.output(
      ['update-ref', '--no-deref', 'HEAD', workspace.baseCommit],
      workspace.path,
    );
    expect((await readHandoff(repo.git, workspace, isTask)).worktreeOnBranch).toBe(false);
  });

  it('pushes to the configured upstream and skips merge when merged or checked out', () => {
    const merged = handoffCommands({
      ...base,
      upstream: 'upstream/harness/task-1',
      status: 'merged',
    });
    expect(merged.map((c) => c.label)).toEqual([
      'Open the worktree',
      'Review the commits',
      'Push to upstream/harness/task-1',
    ]);
    expect(merged.at(-1)?.command).toBe('git -C /work/repo push upstream harness/task-1');
    const otherTask = handoffCommands({
      ...base,
      checkedOutBranch: 'harness/task-2',
      checkedOutIsTask: true,
    });
    expect(otherTask.map((c) => c.label)).not.toContain('Merge into harness/task-2');
    const inCheckout = handoffCommands({
      ...base,
      projectCheckout: true,
      checkedOutBranch: 'harness/task-1',
      remotes: [],
    });
    expect(inCheckout.map((c) => c.command)).toEqual([
      'cd /work/repo',
      'git -C /work/repo log --oneline abcdef012345..harness/task-1',
    ]);
  });
});
