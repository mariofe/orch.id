import { mkdir, rm } from 'node:fs/promises';
import path from 'node:path';

import type { GitClient } from '../workspace/git.js';
import { BenchmarkError } from './suite.js';

export const SNAPSHOT_AUTHOR = { name: 'harness-benchmark', email: 'benchmark@localhost' };

export interface RepositorySnapshot {
  /** The run's own clone. Agents work in worktrees of it, never in the source. */
  readonly repository: string;
  /** Full SHA of the starting commit. */
  readonly commit: string;
}

/**
 * Makes a private clone of `source` for one run, so runs can't see each
 * other's work and nothing reaches the source repository: the clone copies
 * objects (no hard links) and has no remote to push to.
 */
export async function createSnapshot(options: {
  readonly git: GitClient;
  readonly source: string;
  readonly commit: string;
  /** Empty or missing directory for the clone. */
  readonly directory: string;
}): Promise<RepositorySnapshot> {
  const { git, directory } = options;
  await mkdir(path.dirname(directory), { recursive: true });
  try {
    await git.output(
      ['clone', '--quiet', '--no-hardlinks', '--', options.source, directory],
      path.dirname(directory),
    );
    await git.output(['remote', 'remove', 'origin'], directory);
    // The clone's own identity, so commits never depend on (or sign with) the user's setup.
    await git.output(['config', 'user.name', SNAPSHOT_AUTHOR.name], directory);
    await git.output(['config', 'user.email', SNAPSHOT_AUTHOR.email], directory);
    await git.output(['config', 'commit.gpgsign', 'false'], directory);
    const commit = (
      await git.output(
        ['rev-parse', '--verify', '--quiet', `${options.commit}^{commit}`],
        directory,
      )
    ).trim();
    if (!commit.startsWith(options.commit)) {
      throw new Error(`resolved to ${commit}`);
    }
    return { repository: directory, commit };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw new BenchmarkError(
      'SNAPSHOT_FAILED',
      `Could not snapshot ${options.source} at ${options.commit} (it must be reachable from a branch or tag): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** A detached checkout of `commit` for evaluation, separate from every agent worktree. */
export async function addEvaluationCheckout(
  git: GitClient,
  repository: string,
  commit: string,
  directory: string,
): Promise<void> {
  await git.output(['worktree', 'add', '--quiet', '--detach', directory, commit], repository);
}

export async function removeEvaluationCheckout(
  git: GitClient,
  repository: string,
  directory: string,
): Promise<void> {
  await git.output(['worktree', 'remove', '--force', directory], repository).catch(() => '');
  await rm(directory, { recursive: true, force: true });
}
