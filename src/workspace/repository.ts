import { existsSync } from 'node:fs';
import path from 'node:path';

import { GitError, splitNul, type GitClient } from './git.js';

export type GitOperation = 'merge' | 'rebase' | 'cherry-pick' | 'revert' | 'bisect';

export interface WorkingTreeStatus {
  readonly staged: readonly string[];
  readonly unstaged: readonly string[];
  readonly untracked: readonly string[];
  readonly conflicted: readonly string[];
  /** True when anything is staged, modified, untracked or conflicted. */
  readonly dirty: boolean;
}

export interface RepositoryInfo {
  /** Top-level directory of the working tree that contains the given path. */
  readonly root: string;
  /** Shared `.git` directory (the same for every worktree of the repository). */
  readonly commonDir: string;
  readonly isWorktree: boolean;
  readonly isShallow: boolean;
  /** Current branch, or undefined when HEAD is detached. */
  readonly branch: string | undefined;
  /** Current commit, or undefined in a repository without commits. */
  readonly headCommit: string | undefined;
  readonly operationInProgress: GitOperation | undefined;
  readonly status: WorkingTreeStatus;
}

/** Inspects the Git repository containing `directory`. Read-only. */
export async function detectRepository(git: GitClient, directory: string): Promise<RepositoryInfo> {
  const cwd = path.resolve(directory);
  if (!existsSync(cwd)) {
    throw new GitError('GIT_FAILED', `Directory does not exist: ${cwd}`, { args: [] });
  }
  const probe = await git.run(['rev-parse', '--is-inside-work-tree'], { cwd, allowFailure: true });
  if (probe.exitCode !== 0 || probe.stdout.trim() !== 'true') {
    throw new GitError('GIT_FAILED', `Not inside a Git working tree: ${cwd}`, {
      args: ['rev-parse'],
      stderr: probe.stderr,
    });
  }

  const [root = '', gitDir = '', commonDir = '', shallow = ''] = (
    await git.output(
      [
        'rev-parse',
        '--path-format=absolute',
        '--show-toplevel',
        '--git-dir',
        '--git-common-dir',
        '--is-shallow-repository',
      ],
      cwd,
    )
  ).split('\n');

  const head = await git.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
    cwd,
    allowFailure: true,
  });
  const branch = await git.run(['symbolic-ref', '--quiet', '--short', 'HEAD'], {
    cwd,
    allowFailure: true,
  });

  return {
    root: path.resolve(root),
    commonDir: path.resolve(commonDir),
    isWorktree: path.resolve(gitDir) !== path.resolve(commonDir),
    isShallow: shallow.trim() === 'true',
    branch: branch.exitCode === 0 ? branch.stdout.trim() : undefined,
    headCommit: head.exitCode === 0 ? head.stdout.trim() : undefined,
    operationInProgress: detectOperation(gitDir),
    status: await readStatus(git, root),
  };
}

/** Parses `git status --porcelain=v2 -z` for a working tree. */
export async function readStatus(git: GitClient, cwd: string): Promise<WorkingTreeStatus> {
  const raw = await git.output(['status', '--porcelain=v2', '-z', '--untracked-files=all'], cwd);
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  const conflicted: string[] = [];
  const fields = splitNul(raw);

  for (let i = 0; i < fields.length; i += 1) {
    const entry = fields[i] ?? '';
    const kind = entry[0];
    if (kind === '?') {
      untracked.push(entry.slice(2));
    } else if (kind === 'u') {
      conflicted.push(entry.split(' ').slice(10).join(' '));
    } else if (kind === '1' || kind === '2') {
      const parts = entry.split(' ');
      const xy = parts[1] ?? '..';
      const filePath = parts.slice(kind === '1' ? 8 : 9).join(' ');
      if (kind === '2') i += 1; // skip the original path of a rename/copy
      if (!xy.startsWith('.')) staged.push(filePath);
      if (xy[1] !== '.') unstaged.push(filePath);
    }
  }
  return {
    staged,
    unstaged,
    untracked,
    conflicted,
    dirty: staged.length + unstaged.length + untracked.length + conflicted.length > 0,
  };
}

function detectOperation(gitDir: string): GitOperation | undefined {
  const has = (name: string) => existsSync(path.join(path.resolve(gitDir), name));
  if (has('MERGE_HEAD')) return 'merge';
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase';
  if (has('CHERRY_PICK_HEAD')) return 'cherry-pick';
  if (has('REVERT_HEAD')) return 'revert';
  if (has('BISECT_LOG')) return 'bisect';
  return undefined;
}
