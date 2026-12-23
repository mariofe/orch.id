import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { HarnessError } from '../core/errors.js';
import { FileLeases, StoreError } from '../persistence/record-store.js';
import {
  collectChanges,
  collectTreeChanges,
  type ChangeSet,
  type ChangeSummary,
  type WorkingSnapshot,
} from './changes.js';
import { BRANCH_TYPE_PATTERN, taskBranchName } from './branch-name.js';
import type { GitClient } from './git.js';
import type {
  WorkspaceCleanupPolicy,
  WorkspaceFinalization,
  WorkspaceLifecycle,
} from './lifecycle.js';
import { detectRepository, readStatus, type RepositoryInfo } from './repository.js';

/**
 * Manages one isolated Git worktree + branch per coding task.
 *
 * Worktrees isolate *changes*; they are not a security boundary. An agent in a
 * worktree can still read and write anything its own sandbox allows, and Git
 * metadata (refs, objects, config) is shared with the main repository.
 *
 * Safety rules, enforced here:
 * - the project checkout is unchanged by workspace creation unless explicitly
 *   selected. That mode requires a clean checkout and takes a repository lease;
 * - every task starts from an explicitly given base commit;
 * - removing a worktree with changes, and every merge, requires an explicit
 *   approval callback returning `true`;
 * - failed and canceled workspaces are preserved unless removal explicitly
 *   includes them;
 * - nothing is ever pushed (and `GitClient` refuses `push`).
 */

export type WorkspaceStatus = 'active' | 'succeeded' | 'failed' | 'canceled' | 'merged' | 'removed';

export const WorkspaceRecordSchema = z.object({
  taskId: z.string(),
  branch: z.string(),
  path: z.string(),
  repositoryRoot: z.string(),
  baseRef: z.string(),
  baseCommit: z.string(),
  projectCheckout: z.boolean().optional(),
  existingBranch: z.boolean().optional(),
  finalSnapshot: z.object({ tree: z.string(), head: z.string() }).optional(),
  status: z.enum(['active', 'succeeded', 'failed', 'canceled', 'merged', 'removed']),
  description: z.string().optional(),
  warnings: z.array(z.string()),
  mergedInto: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
export type WorkspaceRecord = z.output<typeof WorkspaceRecordSchema>;

export type WorkspaceErrorCode =
  | 'INVALID_BASE'
  | 'INVALID_TASK_ID'
  | 'BRANCH_EXISTS'
  | 'PATH_EXISTS'
  | 'NOT_FOUND'
  | 'PRESERVED'
  | 'WORKTREE_MISMATCH'
  | 'UNCOMMITTED_CHANGES'
  | 'TARGET_DIRTY'
  | 'NOT_FAST_FORWARD'
  | 'INVALID_STATE';

export class WorkspaceError extends HarnessError {
  declare readonly code: WorkspaceErrorCode;
  // Not useless: narrows `code` to WorkspaceErrorCode.
  // eslint-disable-next-line @typescript-eslint/no-useless-constructor
  constructor(code: WorkspaceErrorCode, message: string, options?: ErrorOptions) {
    super(code, message, options);
  }
}

export interface WorkspaceApprovalRequest {
  readonly action: 'remove' | 'merge';
  readonly workspace: WorkspaceRecord;
  readonly changes: ChangeSummary;
  /** Target branch, for merges. */
  readonly target?: string;
}

/** Must return exactly `true` to approve; anything else is a refusal. */
export type WorkspaceApproval = (request: WorkspaceApprovalRequest) => boolean | Promise<boolean>;

export interface CreateWorkspaceOptions {
  /** Any path inside the target repository. */
  readonly repository: string;
  /** Explicit base: commit SHA, branch, tag or `HEAD`. Resolved to a commit once. */
  readonly base: string;
  /** Optional id; generated from `description` and time otherwise. */
  readonly taskId?: string;
  readonly description?: string;
  /**
   * Branch type, e.g. `feature` or `bugfix` (default `task`). The branch is
   * `<type>/<two or three words of the description>-<hash>`, unless the
   * manager has a `branchPrefix`.
   */
  readonly branchType?: string;
  readonly currentBranch?: string;
}

export interface CreatedWorkspace {
  readonly workspace: WorkspaceRecord;
  /** E.g. uncommitted changes in the source checkout that are not included. */
  readonly warnings: readonly string[];
  readonly repository: RepositoryInfo;
}

export interface WorkspaceInspection {
  readonly workspace: WorkspaceRecord;
  readonly exists: boolean;
  readonly changes?: ChangeSet;
}

export interface RemoveResult {
  readonly removed: boolean;
  readonly reason?: 'approval-denied' | 'already-removed';
  readonly workspace: WorkspaceRecord;
}

export interface MergeResult {
  readonly merged: boolean;
  readonly reason?: 'approval-denied' | 'nothing-to-merge' | 'conflict';
  readonly conflicts?: readonly string[];
  /** Tip of the target branch after the merge. */
  readonly commit?: string;
  readonly workspace: WorkspaceRecord;
}

export interface LocalBranch {
  readonly name: string;
  readonly commit: string;
  readonly committedAt: string | null;
  /** Checked out in the repository's own checkout. */
  readonly current: boolean;
  /** Checked out in another worktree, so it can't be switched to here. */
  readonly checkedOutElsewhere: boolean;
  /** Created for a task (`isTaskBranch`). */
  readonly isTask: boolean;
}

export interface WorkspaceManagerOptions {
  readonly git: GitClient;
  /** Absolute directory for worktrees and their metadata; outside any repository. */
  readonly root: string;
  /**
   * When set, task branches are `<branchPrefix><taskId>` (e.g. `bench/…`).
   * Default: descriptive `<type>/<words>-<hash>` names.
   */
  readonly branchPrefix?: string | undefined;
  readonly now?: () => Date;
  readonly randomSuffix?: () => string;
}

const TASK_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
const METADATA_DIR = '.workspaces';

export class WorkspaceManager implements WorkspaceLifecycle {
  readonly root: string;
  readonly branchPrefix: string | undefined;
  readonly #git: GitClient;
  readonly #now: () => Date;
  readonly #randomSuffix: () => string;

  constructor(options: WorkspaceManagerOptions) {
    if (!path.isAbsolute(options.root)) {
      throw new WorkspaceError('INVALID_STATE', 'Workspace root must be an absolute path');
    }
    this.root = path.resolve(options.root);
    this.branchPrefix = options.branchPrefix;
    this.#git = options.git;
    this.#now = options.now ?? (() => new Date());
    this.#randomSuffix = options.randomSuffix ?? (() => randomBytes(3).toString('hex'));
  }

  /** Read-only inspection of the repository containing `directory`. */
  detect(directory: string): Promise<RepositoryInfo> {
    return detectRepository(this.#git, directory);
  }

  /** Creates a new branch and worktree at the base commit. */
  create(options: CreateWorkspaceOptions): Promise<CreatedWorkspace> {
    return this.#create(options, false);
  }

  async withProjectCheckout<T>(
    repository: string,
    work: (create: (options: CreateWorkspaceOptions) => Promise<CreatedWorkspace>) => Promise<T>,
    expectedBranch?: string,
  ): Promise<T> {
    const { root } = await this.detect(repository);
    return this.#withCheckoutLease(root, async () => {
      if (expectedBranch !== undefined) {
        const info = await this.detect(root);
        if (info.branch !== expectedBranch || info.operationInProgress) {
          throw new WorkspaceError(
            'WORKTREE_MISMATCH',
            `Switch ${root} to ${expectedBranch} and finish any Git operation before resuming the task.`,
          );
        }
      }
      return work((options) => this.#create({ ...options, repository: root }, true));
    });
  }

  /**
   * Why a task can't use the project checkout right now (uncommitted changes,
   * a Git operation in progress, another task using it), or null. Read-only.
   */
  async projectCheckoutProblem(repository: string): Promise<string | null> {
    const info = await this.detect(repository);
    if (info.operationInProgress) return `a Git operation is in progress in ${info.root}`;
    if (info.status.dirty) return `${info.root} has uncommitted changes`;
    // A new task would start from another task's unreviewed work, and that
    // task could no longer be resumed there.
    if (info.branch !== undefined && (await this.isTaskBranch(info.root, info.branch)))
      return `${info.root} is on the task branch ${info.branch}; switch back to your own branch to work there`;
    const gitDir = await this.#git.output(['rev-parse', '--absolute-git-dir'], info.root);
    const holder = await new FileLeases(path.join(gitDir, 'orch-ai'))
      .inspect('checkout')
      .catch(() => undefined);
    if (holder && holder.alive !== false) return `another task is using ${info.root}`;
    return null;
  }

  /** Whether `branch` in the repository at `root` was created for a task. Reads records only. */
  async isTaskBranch(root: string, branch: string): Promise<boolean> {
    if (this.branchPrefix !== undefined && branch.startsWith(this.branchPrefix)) return true;
    const records = await this.list({ repository: root, includeRemoved: true });
    return records.some((record) => !record.existingBranch && record.branch === branch);
  }

  /**
   * Runs `work` in the repository's own checkout while holding the same lease a
   * project-checkout task holds, so a task, a quick edit and a branch switch never
   * overlap there. Refuses (`INVALID_STATE`) while another holder is live.
   */
  async withRepositoryLease<T>(
    repository: string,
    work: (info: RepositoryInfo) => Promise<T>,
  ): Promise<T> {
    const { root } = await this.detect(repository);
    return this.#withCheckoutLease(root, async () => work(await this.detect(root)));
  }

  /** Local branches of the repository, most recently committed first. Read-only. */
  async listBranches(repository: string): Promise<LocalBranch[]> {
    const info = await this.detect(repository);
    const raw = await this.#git.output(
      [
        'for-each-ref',
        '--sort=-committerdate',
        '--format=%(refname:short)%00%(objectname:short)%00%(committerdate:iso-strict)%00%(worktreepath)',
        'refs/heads/',
      ],
      info.root,
    );
    const taskBranches = new Set(
      (await this.list({ repository: info.root, includeRemoved: true })).map((r) => r.branch),
    );
    const branches: LocalBranch[] = [];
    for (const line of raw.split('\n')) {
      if (line === '') continue;
      const [name = '', commit = '', date = '', worktree = ''] = line.split('\0');
      branches.push({
        name,
        commit,
        committedAt: date === '' ? null : date,
        current: name === info.branch,
        // Checked out in another worktree: Git won't switch to it here.
        checkedOutElsewhere: worktree !== '' && path.resolve(worktree) !== info.root,
        isTask:
          taskBranches.has(name) ||
          (this.branchPrefix !== undefined && name.startsWith(this.branchPrefix)),
      });
    }
    return branches;
  }

  /**
   * Switches the repository's own checkout to an existing local branch, for a person
   * who asked for it. Refuses with tracked changes (staged, modified or conflicted),
   * during a Git operation, or while a task or quick edit holds the checkout. Git
   * itself refuses to overwrite untracked files. Hooks don't run.
   */
  async switchBranch(repository: string, branch: string): Promise<RepositoryInfo> {
    return this.withRepositoryLease(repository, async (info) => {
      if (branch.startsWith('-') || branch.trim() !== branch || branch === '') {
        throw new WorkspaceError('INVALID_STATE', `Invalid branch name "${branch}"`);
      }
      const exists = await this.#git.succeeds(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`],
        info.root,
      );
      if (!exists) throw new WorkspaceError('NOT_FOUND', `There is no local branch "${branch}"`);
      if (info.branch === branch) return info;
      if (info.operationInProgress) {
        throw new WorkspaceError(
          'INVALID_STATE',
          `Finish the ${info.operationInProgress} in ${info.root} before switching branches.`,
        );
      }
      const { staged, unstaged, conflicted } = info.status;
      const changed = new Set([...staged, ...unstaged, ...conflicted]).size;
      if (changed > 0) {
        throw new WorkspaceError(
          'UNCOMMITTED_CHANGES',
          `${info.root} has uncommitted changes in ${String(changed)} file${changed === 1 ? '' : 's'}. Commit or stash them yourself, then switch.`,
        );
      }
      await this.#git.switchToBranch(info.root, branch);
      return this.detect(info.root);
    });
  }

  async #withCheckoutLease<T>(root: string, work: () => Promise<T>): Promise<T> {
    const gitDir = await this.#git.output(['rev-parse', '--absolute-git-dir'], root);
    const leases = new FileLeases(path.join(gitDir, 'orch-ai'));
    const lease = await leases.acquire('checkout').catch((error: unknown) => {
      if (error instanceof StoreError && error.code === 'LEASE_HELD') {
        throw new WorkspaceError('INVALID_STATE', `Another orch.id operation is using ${root}`, {
          cause: error,
        });
      }
      throw error;
    });
    try {
      return await work();
    } finally {
      await lease.release();
    }
  }

  async #create(
    options: CreateWorkspaceOptions,
    projectCheckout: boolean,
  ): Promise<CreatedWorkspace> {
    const repository = await this.detect(options.repository);
    const currentBranch = options.currentBranch;
    if (
      currentBranch !== undefined &&
      (!projectCheckout ||
        repository.branch !== currentBranch ||
        repository.headCommit !== options.base)
    ) {
      throw new WorkspaceError(
        'WORKTREE_MISMATCH',
        'The project branch or HEAD changed before the task started.',
      );
    }
    if (projectCheckout && (repository.status.dirty || repository.operationInProgress)) {
      throw new WorkspaceError(
        'UNCOMMITTED_CHANGES',
        `Project checkout ${repository.root} must be clean and have no Git operation in progress.`,
      );
    }
    if (
      repository.root === this.root ||
      isInside(repository.root, this.root) ||
      isInside(this.root, repository.root)
    ) {
      throw new WorkspaceError(
        'INVALID_STATE',
        'The workspace root must be outside the repository',
      );
    }

    const baseCommit = await this.resolveBase(repository.root, options.base);
    if (currentBranch !== undefined) {
      const workspaces = await this.list({ repository: repository.root });
      if (
        workspaces.some(
          (workspace) =>
            workspace.status === 'active' &&
            workspace.path === repository.root &&
            workspace.branch === currentBranch,
        )
      )
        throw new WorkspaceError(
          'INVALID_STATE',
          'Finish or cancel the existing task on this branch first.',
        );
    }
    const taskId = options.taskId ?? this.#generateTaskId(options.description);
    if (!TASK_ID_PATTERN.test(taskId)) {
      throw new WorkspaceError(
        'INVALID_TASK_ID',
        `Invalid task id "${taskId}" (expected ${TASK_ID_PATTERN})`,
      );
    }
    const branchType = options.branchType ?? 'task';
    if (!BRANCH_TYPE_PATTERN.test(branchType)) {
      throw new WorkspaceError(
        'INVALID_TASK_ID',
        `Invalid branch type "${branchType}" (expected ${BRANCH_TYPE_PATTERN})`,
      );
    }
    const branch =
      currentBranch ??
      (this.branchPrefix === undefined
        ? taskBranchName({ type: branchType, description: options.description, taskId })
        : `${this.branchPrefix}${taskId}`);
    if (!(await this.#git.succeeds(['check-ref-format', '--branch', branch], repository.root))) {
      throw new WorkspaceError('INVALID_TASK_ID', `"${branch}" is not a valid branch name`);
    }
    if (currentBranch === undefined && (await this.#branchExists(repository.root, branch))) {
      throw new WorkspaceError('BRANCH_EXISTS', `Branch "${branch}" already exists`);
    }
    const worktreePath = projectCheckout ? repository.root : path.join(this.root, taskId);
    if ((!projectCheckout && existsSync(worktreePath)) || existsSync(this.#metadataPath(taskId))) {
      throw new WorkspaceError(
        'PATH_EXISTS',
        `Workspace "${taskId}" already exists at ${worktreePath}`,
      );
    }

    const warnings = describeSourceState(repository, baseCommit);
    await mkdir(this.root, { recursive: true });
    if (!projectCheckout)
      await this.#git.run(
        [
          '-c',
          `core.hooksPath=${devNull}`,
          'worktree',
          'add',
          '-b',
          branch,
          worktreePath,
          baseCommit,
        ],
        {
          cwd: repository.root,
        },
      );

    const timestamp = this.#now().toISOString();
    const workspace: WorkspaceRecord = {
      taskId,
      branch,
      path: worktreePath,
      repositoryRoot: repository.root,
      baseRef: options.base,
      baseCommit,
      ...(projectCheckout && { projectCheckout: true }),
      ...(currentBranch !== undefined && { existingBranch: true }),
      status: 'active',
      ...(options.description !== undefined && { description: options.description }),
      warnings,
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    await this.#writeRecord(workspace);
    if (projectCheckout && currentBranch === undefined) {
      try {
        await this.#git.switchToNewBranch(repository.root, branch, baseCommit);
      } catch (error) {
        await this.#update(workspace, { status: 'removed' });
        throw error;
      }
    }
    return { workspace, warnings, repository };
  }

  async get(taskId: string): Promise<WorkspaceRecord | undefined> {
    const file = this.#metadataPath(taskId);
    if (!TASK_ID_PATTERN.test(taskId) || !existsSync(file)) return undefined;
    return WorkspaceRecordSchema.parse(JSON.parse(await readFile(file, 'utf8')));
  }

  async require(taskId: string): Promise<WorkspaceRecord> {
    const record = await this.get(taskId);
    if (!record) throw new WorkspaceError('NOT_FOUND', `Unknown workspace "${taskId}"`);
    return record;
  }

  /** All known workspaces, newest first, optionally for one repository. */
  async list(
    filter: { repository?: string; includeRemoved?: boolean } = {},
  ): Promise<WorkspaceRecord[]> {
    const dir = path.join(this.root, METADATA_DIR);
    if (!existsSync(dir)) return [];
    const repoRoot = filter.repository && (await this.detect(filter.repository)).root;
    const records: WorkspaceRecord[] = [];
    for (const file of await readdir(dir)) {
      if (!file.endsWith('.json')) continue;
      const parsed = WorkspaceRecordSchema.safeParse(
        JSON.parse(await readFile(path.join(dir, file), 'utf8')),
      );
      if (!parsed.success) continue;
      if (repoRoot && parsed.data.repositoryRoot !== repoRoot) continue;
      if (parsed.data.status === 'removed' && filter.includeRemoved !== true) continue;
      records.push(parsed.data);
    }
    return records.sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async inspect(taskId: string): Promise<WorkspaceInspection> {
    const workspace = await this.require(taskId);
    const exists = workspace.status !== 'removed' && existsSync(workspace.path);
    if (!exists) return { workspace, exists };
    return { workspace, exists, changes: await this.changes(taskId) };
  }

  async changes(taskId: string): Promise<ChangeSet> {
    const { workspace, commit, tree } = await this.#diffSource(taskId);
    if (tree) {
      const { tree: _tree, diff: _diff, ...snapshot } = await this.snapshot(taskId);
      return {
        ...snapshot,
        untracked: [],
        hasChanges: snapshot.files.length > 0 || snapshot.summary.commitsAhead > 0,
      };
    }
    return collectChanges(this.#git, workspace.path, workspace.baseCommit, commit);
  }

  /**
   * Unified diff since the base commit, committed or not, new (untracked,
   * non-ignored) files included. Leaves the index and files untouched.
   */
  async diff(taskId: string): Promise<string> {
    return (await this.snapshot(taskId)).diff;
  }

  /**
   * The task's working state, uncommitted, as a tree and its changes against
   * the base. Nothing is committed and the index is not touched, so the
   * changes stay visible as local changes in the user's Git tools.
   */
  async snapshot(taskId: string): Promise<WorkingSnapshot> {
    const { workspace, commit, tree: finalTree } = await this.#diffSource(taskId);
    const tree =
      finalTree ??
      (commit
        ? await this.#git.output(['rev-parse', `${commit}^{tree}`], workspace.path)
        : await this.#git.writeWorkingTree(workspace.path));
    const headCommit = commit ?? (await this.#git.output(['rev-parse', 'HEAD'], workspace.path));
    const changes = await collectTreeChanges(this.#git, workspace.path, workspace.baseCommit, tree);
    const ahead = await this.#git.output(
      ['rev-list', '--count', `${workspace.baseCommit}..${headCommit}`],
      workspace.path,
    );
    const committed = await this.#git.output(['rev-parse', `${headCommit}^{tree}`], workspace.path);
    return {
      ...changes,
      headCommit,
      summary: {
        ...changes.summary,
        commitsAhead: Number.parseInt(ahead, 10) || 0,
        uncommitted: committed !== tree,
      },
    };
  }

  async #diffSource(
    taskId: string,
  ): Promise<{ workspace: WorkspaceRecord; commit?: string; tree?: string }> {
    const workspace = await this.require(taskId);
    if (workspace.status === 'removed' || !existsSync(workspace.path)) {
      throw new WorkspaceError('NOT_FOUND', `Worktree of "${taskId}" no longer exists`);
    }
    if (workspace.finalSnapshot)
      return {
        workspace,
        commit: workspace.finalSnapshot.head,
        tree: workspace.finalSnapshot.tree,
      };
    if (workspace.projectCheckout) {
      const info = await this.detect(workspace.path);
      if (info.root === workspace.repositoryRoot && info.branch !== workspace.branch) {
        const commit = await this.resolveBase(info.root, `refs/heads/${workspace.branch}`);
        return { workspace, commit };
      }
    }
    await this.#assertWorktree(workspace);
    return { workspace };
  }

  /**
   * Commits everything in the task worktree (only there) to the task branch.
   * Returns the new commit, or undefined when there was nothing to commit.
   */
  async commit(
    taskId: string,
    message: string,
    options: { author?: { name: string; email: string } } = {},
  ): Promise<string | undefined> {
    const workspace = await this.#requireLive(taskId);
    if (workspace.existingBranch) return undefined;
    if (message.trim().length === 0)
      throw new WorkspaceError('INVALID_STATE', 'Commit message is empty');
    if (!(await readStatus(this.#git, workspace.path)).dirty) return undefined;
    await this.#git.run(['add', '--all', '--', '.'], { cwd: workspace.path });
    const identity = options.author
      ? ['-c', `user.name=${options.author.name}`, '-c', `user.email=${options.author.email}`]
      : [];
    // No hooks (repository content, not authorized to run) and no signing
    // (could block on a passphrase prompt): these are harness-made task commits.
    await this.#git.run(
      [
        ...identity,
        '-c',
        `core.hooksPath=${devNull}`,
        '-c',
        'commit.gpgsign=false',
        'commit',
        '--quiet',
        '--no-verify',
        // Keep lines starting with "#" (Markdown headings in the description).
        '--cleanup=whitespace',
        '-m',
        message,
      ],
      { cwd: workspace.path },
    );
    return this.#git.output(['rev-parse', 'HEAD'], workspace.path);
  }

  /** Records the outcome of the task that used this workspace. */
  async setStatus(
    taskId: string,
    status: Extract<WorkspaceStatus, 'active' | 'succeeded' | 'failed' | 'canceled'>,
  ): Promise<WorkspaceRecord> {
    const workspace = await this.require(taskId);
    if (workspace.status === 'removed' || workspace.status === 'merged') {
      throw new WorkspaceError(
        'INVALID_STATE',
        `Workspace "${taskId}" is already ${workspace.status}`,
      );
    }
    return this.#update(workspace, { status });
  }

  /**
   * Records a run's outcome and applies the cleanup policy. Only a successful
   * run that left no changes is ever removed here, so this never needs approval.
   */
  async finalize(
    taskId: string,
    outcome: 'succeeded' | 'failed' | 'canceled',
    options: { cleanup: WorkspaceCleanupPolicy },
  ): Promise<WorkspaceFinalization> {
    const workspace = await this.setStatus(taskId, outcome);
    if (!existsSync(workspace.path)) return { disposition: 'kept' };
    if (workspace.existingBranch) {
      const snapshot = await this.snapshot(taskId);
      await this.#update(workspace, {
        finalSnapshot: { tree: snapshot.tree, head: snapshot.headCommit },
      });
      return {
        disposition: outcome === 'succeeded' ? 'kept' : 'preserved-for-debugging',
        changes: snapshot.summary,
      };
    }
    const changes = await this.changes(taskId);
    if (outcome !== 'succeeded')
      return { disposition: 'preserved-for-debugging', changes: changes.summary };
    if (
      !workspace.projectCheckout &&
      options.cleanup === 'remove-if-unchanged' &&
      !changes.hasChanges
    ) {
      const { removed } = await this.remove(taskId);
      if (removed) return { disposition: 'removed', changes: changes.summary };
    }
    return { disposition: 'kept', changes: changes.summary };
  }

  /**
   * Removes the worktree and its branch. Needs `approve` to return `true` if
   * that would lose work (changes not merged). Failed or canceled workspaces
   * are kept for debugging unless `includeFailed` is set.
   */
  async remove(
    taskId: string,
    options: { approve?: WorkspaceApproval; includeFailed?: boolean } = {},
  ): Promise<RemoveResult> {
    const workspace = await this.require(taskId);
    if (workspace.status === 'removed')
      return { removed: false, reason: 'already-removed', workspace };
    if (workspace.projectCheckout)
      throw new WorkspaceError(
        'INVALID_STATE',
        'This workspace is the project checkout and cannot be removed by orch.id',
      );
    if (
      (workspace.status === 'failed' || workspace.status === 'canceled') &&
      options.includeFailed !== true
    ) {
      throw new WorkspaceError(
        'PRESERVED',
        `Workspace "${taskId}" is ${workspace.status} and preserved for debugging; pass includeFailed to remove it`,
      );
    }

    const exists = existsSync(workspace.path);
    if (exists) await this.#assertWorktree(workspace);
    const changes = exists ? await this.changes(taskId) : undefined;
    const branchExists = await this.#branchExists(workspace.repositoryRoot, workspace.branch);
    const commitsAhead =
      changes?.summary.commitsAhead ??
      (branchExists ? await this.#commitsAhead(workspace.repositoryRoot, workspace) : 0);
    const uncommitted = changes?.summary.uncommitted ?? false;
    const losesWork = uncommitted || (commitsAhead > 0 && workspace.status !== 'merged');

    if (losesWork) {
      const approved = await askApproval(options.approve, {
        action: 'remove',
        workspace,
        changes: changes?.summary ?? emptySummary(commitsAhead),
      });
      if (!approved) return { removed: false, reason: 'approval-denied', workspace };
    }

    if (exists) {
      await this.#git.run(
        ['worktree', 'remove', ...(uncommitted ? ['--force'] : []), workspace.path],
        {
          cwd: workspace.repositoryRoot,
        },
      );
    } else {
      // The directory was deleted by hand: drop Git's stale record of it.
      await this.#git.run(['worktree', 'prune'], { cwd: workspace.repositoryRoot });
    }
    if (branchExists) {
      await this.#git.run(['branch', '-D', '--', workspace.branch], {
        cwd: workspace.repositoryRoot,
      });
    }
    return { removed: true, workspace: await this.#update(workspace, { status: 'removed' }) };
  }

  /**
   * Merges the task branch into `into` in the user's repository after
   * approval. Requires committed work in the task worktree. If `into` is
   * checked out, its worktree must have no tracked changes; a conflicting
   * merge is aborted, leaving it exactly as before. Never pushes.
   */
  async merge(
    taskId: string,
    options: { into: string; approve?: WorkspaceApproval; strategy?: 'ff-only' | 'merge' },
  ): Promise<MergeResult> {
    const workspace = await this.#requireLive(taskId);
    if (workspace.existingBranch)
      throw new WorkspaceError(
        'INVALID_STATE',
        'This task worked on an existing branch. Review and commit its changes directly.',
      );
    if (workspace.status === 'failed' || workspace.status === 'canceled') {
      throw new WorkspaceError(
        'INVALID_STATE',
        `Workspace "${taskId}" is ${workspace.status}; it cannot be merged`,
      );
    }
    const changes = await this.changes(taskId);
    if (changes.summary.uncommitted) {
      throw new WorkspaceError(
        'UNCOMMITTED_CHANGES',
        `Workspace "${taskId}" has uncommitted changes; commit them first`,
      );
    }
    if (changes.summary.commitsAhead === 0)
      return { merged: false, reason: 'nothing-to-merge', workspace };

    const root = workspace.repositoryRoot;
    const target = options.into;
    if (target.startsWith('-') || !(await this.#branchExists(root, target))) {
      throw new WorkspaceError('NOT_FOUND', `Target branch "${target}" does not exist`);
    }
    if (target === workspace.branch)
      throw new WorkspaceError('INVALID_STATE', 'Cannot merge a branch into itself');

    const approved = await askApproval(options.approve, {
      action: 'merge',
      workspace,
      changes: changes.summary,
      target,
    });
    if (!approved) return { merged: false, reason: 'approval-denied', workspace };

    const strategy = options.strategy ?? 'ff-only';
    const checkedOutAt = await this.#worktreeWithBranch(root, target);
    if (checkedOutAt !== undefined) {
      const conflict = await this.#withCheckoutLease(checkedOutAt, async () => {
        const status = await readStatus(this.#git, checkedOutAt);
        const info = await this.detect(checkedOutAt);
        if (info.branch !== target) {
          throw new WorkspaceError(
            'WORKTREE_MISMATCH',
            `Branch ${target} is no longer checked out at ${checkedOutAt}`,
          );
        }
        if (
          status.staged.length + status.unstaged.length + status.conflicted.length > 0 ||
          info.operationInProgress
        ) {
          throw new WorkspaceError(
            'TARGET_DIRTY',
            `"${target}" is checked out at ${checkedOutAt} with uncommitted changes or an operation in progress; commit or finish them first`,
          );
        }
        const args =
          strategy === 'ff-only'
            ? ['merge', '--ff-only', '--', workspace.branch]
            : ['merge', '--no-ff', '--no-edit', '--', workspace.branch];
        const result = await this.#git.run(args, { cwd: checkedOutAt, allowFailure: true });
        if (result.exitCode !== 0) {
          const after = await this.detect(checkedOutAt);
          if (after.operationInProgress === 'merge') {
            const conflicts = after.status.conflicted;
            await this.#git.run(['merge', '--abort'], { cwd: checkedOutAt });
            return conflicts;
          }
          if (strategy === 'ff-only') {
            throw new WorkspaceError(
              'NOT_FAST_FORWARD',
              `"${target}" cannot be fast-forwarded to ${workspace.branch}`,
            );
          }
          throw new WorkspaceError('INVALID_STATE', `git merge failed: ${result.stderr.trim()}`);
        }
        return undefined;
      });
      if (conflict) return { merged: false, reason: 'conflict', conflicts: conflict, workspace };
    } else {
      // Not checked out anywhere: only a fast-forward ref update is possible.
      if (strategy !== 'ff-only') {
        throw new WorkspaceError(
          'INVALID_STATE',
          `"${target}" is not checked out; only ff-only merges are possible`,
        );
      }
      const oldTip = await this.#git.output(['rev-parse', `refs/heads/${target}`], root);
      const newTip = await this.#git.output(['rev-parse', `refs/heads/${workspace.branch}`], root);
      if (!(await this.#git.succeeds(['merge-base', '--is-ancestor', oldTip, newTip], root))) {
        throw new WorkspaceError(
          'NOT_FAST_FORWARD',
          `"${target}" cannot be fast-forwarded to ${workspace.branch}`,
        );
      }
      await this.#git.run(
        [
          'update-ref',
          '-m',
          `harness: fast-forward to ${workspace.branch}`,
          `refs/heads/${target}`,
          newTip,
          oldTip,
        ],
        {
          cwd: root,
        },
      );
    }

    const commit = await this.#git.output(['rev-parse', `refs/heads/${target}`], root);
    const updated = await this.#update(workspace, { status: 'merged', mergedInto: target });
    return { merged: true, commit, workspace: updated };
  }

  /** Resolves a commit-ish once so all worktrees can use the same immutable base. */
  async resolveBase(root: string, base: string): Promise<string> {
    if (base.trim().length === 0 || base.startsWith('-')) {
      throw new WorkspaceError('INVALID_BASE', `Invalid base "${base}"`);
    }
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', `${base}^{commit}`], {
      cwd: root,
      allowFailure: true,
    });
    if (result.exitCode !== 0) {
      throw new WorkspaceError('INVALID_BASE', `Base "${base}" does not resolve to a commit`);
    }
    return result.stdout.trim();
  }

  #generateTaskId(description: string | undefined): string {
    const slug = (description ?? 'task')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 32)
      .replace(/-+$/, '');
    const stamp = this.#now().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
    return `${slug || 'task'}-${stamp}-${this.#randomSuffix()}`;
  }

  async #branchExists(root: string, branch: string): Promise<boolean> {
    return this.#git.succeeds(['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], root);
  }

  async #commitsAhead(root: string, workspace: WorkspaceRecord): Promise<number> {
    const count = await this.#git.output(
      ['rev-list', '--count', `${workspace.baseCommit}..refs/heads/${workspace.branch}`],
      root,
    );
    return Number.parseInt(count, 10) || 0;
  }

  /** Path of the worktree that has `branch` checked out, if any. */
  async #worktreeWithBranch(root: string, branch: string): Promise<string | undefined> {
    const list = await this.#git.output(['worktree', 'list', '--porcelain'], root);
    let current: string | undefined;
    for (const line of list.split('\n')) {
      if (line.startsWith('worktree ')) current = line.slice('worktree '.length);
      else if (line === `branch refs/heads/${branch}` && current !== undefined)
        return path.resolve(current);
    }
    return undefined;
  }

  async #requireLive(taskId: string): Promise<WorkspaceRecord> {
    const workspace = await this.require(taskId);
    if (workspace.status === 'removed' || !existsSync(workspace.path)) {
      throw new WorkspaceError('NOT_FOUND', `Worktree of "${taskId}" no longer exists`);
    }
    await this.#assertWorktree(workspace);
    return workspace;
  }

  /** Guards against acting on the wrong directory (e.g. the user's main checkout). */
  async #assertWorktree(workspace: WorkspaceRecord): Promise<void> {
    const info = await this.detect(workspace.path);
    // Git reports canonical paths; the workspace root may be reached through a
    // symlink (e.g. macOS /var -> /private/var, or a symlinked home).
    const [actual, expected] = await Promise.all([realpath(info.root), realpath(workspace.path)]);
    if (actual !== expected || info.branch !== workspace.branch) {
      throw new WorkspaceError(
        'WORKTREE_MISMATCH',
        `${workspace.path} is not the worktree of branch ${workspace.branch}; refusing to touch it`,
      );
    }
  }

  async #update(
    workspace: WorkspaceRecord,
    patch: Partial<WorkspaceRecord>,
  ): Promise<WorkspaceRecord> {
    const updated = { ...workspace, ...patch, updatedAt: this.#now().toISOString() };
    await this.#writeRecord(updated);
    return updated;
  }

  async #writeRecord(record: WorkspaceRecord): Promise<void> {
    const file = this.#metadataPath(record.taskId);
    await mkdir(path.dirname(file), { recursive: true });
    const temp = `${file}.${process.pid}.tmp`;
    await writeFile(temp, `${JSON.stringify(record, null, 2)}\n`, 'utf8');
    await rename(temp, file);
  }

  #metadataPath(taskId: string): string {
    return path.join(this.root, METADATA_DIR, `${taskId}.json`);
  }
}

/** Warnings about the source checkout that the user should know about. */
export function describeSourceState(repository: RepositoryInfo, baseCommit: string): string[] {
  const warnings: string[] = [];
  const { staged, unstaged, untracked, conflicted } = repository.status;
  if (repository.status.dirty) {
    const parts = [
      staged.length > 0 && `${staged.length} staged`,
      unstaged.length > 0 && `${unstaged.length} modified`,
      untracked.length > 0 && `${untracked.length} untracked`,
      conflicted.length > 0 && `${conflicted.length} conflicted`,
    ].filter(Boolean);
    warnings.push(
      `${repository.root} has uncommitted changes (${parts.join(', ')}) that are NOT included in the workspace, which starts from commit ${baseCommit.slice(0, 12)}. They were left untouched.`,
    );
  }
  if (repository.operationInProgress) {
    warnings.push(
      `A ${repository.operationInProgress} is in progress in ${repository.root}; its partial state is not included.`,
    );
  }
  return warnings;
}

async function askApproval(
  approve: WorkspaceApproval | undefined,
  request: WorkspaceApprovalRequest,
): Promise<boolean> {
  if (!approve) return false;
  try {
    // Typed boolean, but approvers are user code: anything but `true` refuses.
    const answer: unknown = await approve(request);
    return answer === true;
  } catch {
    return false;
  }
}

function emptySummary(commitsAhead: number): ChangeSummary {
  return {
    filesChanged: 0,
    additions: 0,
    deletions: 0,
    untrackedFiles: 0,
    binaryFiles: 0,
    commitsAhead,
    uncommitted: false,
  };
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}
