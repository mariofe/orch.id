import { existsSync } from 'node:fs';

import type { GitClient } from '../workspace/git.js';
import type { WorkspaceRecord } from '../workspace/manager.js';
import type { ProjectCheckout, TaskHandoff } from './types.js';

/** Whether a branch was created for a task (`WorkspaceManager.isTaskBranch`). */
export type TaskBranchCheck = (branch: string) => Promise<boolean>;

/**
 * What a person needs to take a task's branch into their own Git tools. Reads local
 * repository state only: no fetch, nothing that contacts a remote or changes a ref,
 * the index or a working tree.
 */
export async function readHandoff(
  git: GitClient,
  workspace: WorkspaceRecord,
  isTaskBranch: TaskBranchCheck,
): Promise<TaskHandoff> {
  const repo = workspace.repositoryRoot;
  const ref = `refs/heads/${workspace.branch}`;
  const worktreeExists = workspace.status !== 'removed' && existsSync(workspace.path);
  const quiet = async (args: string[], cwd = repo): Promise<string | null> => {
    if (!existsSync(cwd)) return null;
    const result = await git.run(args, { cwd, allowFailure: true });
    return result.exitCode === 0 ? result.stdout.trim() : null;
  };
  const [tip, remotes, upstream, checkedOut, status, worktreeHead] = await Promise.all([
    quiet(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]),
    quiet(['remote']),
    quiet(['for-each-ref', '--format=%(upstream:short)', ref]),
    quiet(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    worktreeExists
      ? quiet(['status', '--porcelain=v1', '--untracked-files=normal'], workspace.path)
      : Promise.resolve(null),
    worktreeExists && !workspace.projectCheckout
      ? quiet(['symbolic-ref', '--quiet', '--short', 'HEAD'], workspace.path)
      : Promise.resolve(null),
  ]);
  const checkedOutBranch = checkedOut === null || checkedOut === '' ? null : checkedOut;
  const taskTip = workspace.finalSnapshot?.head ?? tip;
  const commits =
    taskTip === null
      ? null
      : await quiet(['rev-list', '--count', `${workspace.baseCommit}..${taskTip}`]);
  return {
    branch: workspace.branch,
    branchExists: tip !== null,
    worktreePath: workspace.path,
    worktreeExists,
    repositoryRoot: repo,
    baseCommit: workspace.baseCommit,
    projectCheckout: workspace.projectCheckout === true,
    ...(workspace.existingBranch && { existingBranch: true }),
    status: workspace.status,
    mergedInto: workspace.mergedInto ?? null,
    commitsAhead: commits === null ? null : Number.parseInt(commits, 10),
    uncommittedFiles:
      status === null || (workspace.existingBranch && checkedOutBranch !== workspace.branch)
        ? null
        : status.split('\n').filter(Boolean).length,
    remotes: remotes === null ? [] : remotes.split('\n').filter(Boolean),
    upstream: upstream === null || upstream === '' ? null : upstream,
    checkedOutBranch,
    worktreeOnBranch:
      !worktreeExists || workspace.projectCheckout === true || worktreeHead === workspace.branch,
    checkedOutIsTask: checkedOutBranch !== null && (await isTaskBranch(checkedOutBranch)),
  };
}

/** The branch checked out in a project's own checkout; reads only. */
export async function readCheckout(
  git: GitClient,
  root: string,
  isTaskBranch: TaskBranchCheck,
): Promise<ProjectCheckout> {
  if (!existsSync(root)) return { branch: null, commit: null, isTask: false };
  const read = async (args: string[]) => {
    const result = await git.run(args, { cwd: root, allowFailure: true });
    const out = result.stdout.trim();
    return result.exitCode === 0 && out !== '' ? out : null;
  };
  const [branch, commit] = await Promise.all([
    read(['symbolic-ref', '--quiet', '--short', 'HEAD']),
    read(['rev-parse', '--verify', '--quiet', '--short', 'HEAD']),
  ]);
  return { branch, commit, isTask: branch !== null && (await isTaskBranch(branch)) };
}
