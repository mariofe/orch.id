import { open, stat } from 'node:fs/promises';
import path from 'node:path';

import { splitNul, type GitClient } from './git.js';
import { readStatus } from './repository.js';

export type FileChangeStatus =
  'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'type-changed' | 'untracked';

export interface FileChange {
  readonly path: string;
  /** Original path for renames and copies. */
  readonly previousPath?: string;
  readonly status: FileChangeStatus;
  /** `null` for binary files (and very large untracked files). */
  readonly additions: number | null;
  readonly deletions: number | null;
  readonly binary: boolean;
}

export interface ChangeSummary {
  readonly filesChanged: number;
  readonly additions: number;
  readonly deletions: number;
  readonly untrackedFiles: number;
  readonly binaryFiles: number;
  /** Commits on the task branch since the base commit. */
  readonly commitsAhead: number;
  /** Staged, unstaged or untracked changes not yet committed in the worktree. */
  readonly uncommitted: boolean;
}

export interface ChangeSet {
  readonly baseCommit: string;
  readonly headCommit: string;
  /** Tracked changes (base → working tree, committed or not), then untracked files. */
  readonly files: readonly FileChange[];
  readonly untracked: readonly string[];
  readonly summary: ChangeSummary;
  readonly hasChanges: boolean;
}

/** Untracked files above this size are listed but not line-counted. */
const MAX_COUNTED_BYTES = 5 * 1024 * 1024;

const STATUS_LETTERS: Record<string, FileChangeStatus> = {
  A: 'added',
  M: 'modified',
  D: 'deleted',
  R: 'renamed',
  C: 'copied',
  T: 'type-changed',
};

/**
 * Collects every change in a worktree relative to `baseCommit`: commits on
 * the branch, staged and unstaged edits (all via `git diff <base>` against the
 * working tree) and untracked files. Read-only.
 */
export async function collectChanges(
  git: GitClient,
  worktree: string,
  baseCommit: string,
  commit?: string,
): Promise<ChangeSet> {
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '-M', '-z'];
  const refs = [baseCommit, ...(commit ? [commit] : []), '--'];
  const head = commit ?? 'HEAD';
  const [nameStatus, numstat, headCommit, aheadText, status] = await Promise.all([
    git.output([...diffArgs, '--name-status', ...refs], worktree),
    git.output([...diffArgs, '--numstat', ...refs], worktree),
    git.output(['rev-parse', head], worktree),
    git.output(['rev-list', '--count', `${baseCommit}..${head}`], worktree),
    commit ? undefined : readStatus(git, worktree),
  ]);

  const counts = parseNumstat(numstat);
  const files: FileChange[] = parseNameStatus(nameStatus).map((entry) => {
    const count = counts.get(entry.path);
    return {
      ...entry,
      additions: count?.additions ?? null,
      deletions: count?.deletions ?? null,
      binary: count?.binary ?? false,
    };
  });

  const untracked = [...(status?.untracked ?? [])].sort();
  for (const file of untracked) {
    files.push({ path: file, status: 'untracked', ...(await countUntracked(worktree, file)) });
  }

  const sum = (pick: (f: FileChange) => number | null) =>
    files.reduce((total, f) => total + (pick(f) ?? 0), 0);
  const commitsAhead = Number.parseInt(aheadText, 10) || 0;
  const summary: ChangeSummary = {
    filesChanged: files.length,
    additions: sum((f) => f.additions),
    deletions: sum((f) => f.deletions),
    untrackedFiles: untracked.length,
    binaryFiles: files.filter((f) => f.binary).length,
    commitsAhead,
    uncommitted: status?.dirty ?? false,
  };
  return {
    baseCommit,
    headCommit,
    files,
    untracked,
    summary,
    hasChanges: files.length > 0 || commitsAhead > 0,
  };
}

/** The working state as a tree (see `GitClient.writeWorkingTree`) and its changes. */
export interface WorkingSnapshot {
  /** Tree id of the working state; equal ids mean identical content. */
  readonly tree: string;
  readonly baseCommit: string;
  readonly headCommit: string;
  /** Every change against the base, untracked files included (as added). */
  readonly files: readonly FileChange[];
  readonly summary: ChangeSummary;
  /** Unified diff base → tree, new files included. */
  readonly diff: string;
}

/** Changes and diff between the base commit and a tree. Read-only apart from objects. */
export async function collectTreeChanges(
  git: GitClient,
  worktree: string,
  baseCommit: string,
  tree: string,
): Promise<Omit<WorkingSnapshot, 'headCommit'>> {
  const diffArgs = ['diff', '--no-ext-diff', '--no-textconv', '-M'];
  const [nameStatus, numstat, diff] = await Promise.all([
    git.output([...diffArgs, '-z', '--name-status', baseCommit, tree, '--'], worktree),
    git.output([...diffArgs, '-z', '--numstat', baseCommit, tree, '--'], worktree),
    git.output([...diffArgs, baseCommit, tree, '--'], worktree),
  ]);
  const counts = parseNumstat(numstat);
  const files: FileChange[] = parseNameStatus(nameStatus).map((entry) => {
    const count = counts.get(entry.path);
    return {
      ...entry,
      additions: count?.additions ?? null,
      deletions: count?.deletions ?? null,
      binary: count?.binary ?? false,
    };
  });
  const sum = (pick: (f: FileChange) => number | null) =>
    files.reduce((total, f) => total + (pick(f) ?? 0), 0);
  return {
    tree,
    baseCommit,
    files,
    summary: {
      filesChanged: files.length,
      additions: sum((f) => f.additions),
      deletions: sum((f) => f.deletions),
      untrackedFiles: 0,
      binaryFiles: files.filter((f) => f.binary).length,
      commitsAhead: 0,
      uncommitted: files.length > 0,
    },
    diff,
  };
}

/** Full tracked diff (base → working tree) as unified diff text. */
export async function trackedDiff(
  git: GitClient,
  worktree: string,
  baseCommit: string,
  commit?: string,
): Promise<string> {
  return git.output(
    ['diff', '--no-ext-diff', '--no-textconv', '-M', baseCommit, ...(commit ? [commit] : []), '--'],
    worktree,
  );
}

/** Parses `git diff -z --name-status`: `X\0path\0` or `R100\0old\0new\0`. */
export function parseNameStatus(
  raw: string,
): { path: string; previousPath?: string; status: FileChangeStatus }[] {
  const fields = splitNul(raw);
  const entries: { path: string; previousPath?: string; status: FileChangeStatus }[] = [];
  for (let i = 0; i < fields.length;) {
    const code = fields[i] ?? '';
    const status = STATUS_LETTERS[code[0] ?? ''] ?? 'modified';
    if (status === 'renamed' || status === 'copied') {
      entries.push({ previousPath: fields[i + 1] ?? '', path: fields[i + 2] ?? '', status });
      i += 3;
    } else {
      entries.push({ path: fields[i + 1] ?? '', status });
      i += 2;
    }
  }
  return entries;
}

/**
 * Parses `git diff -z --numstat`: `add\tdel\tpath\0`, or for renames
 * `add\tdel\t\0old\0new\0`. Binary files report `-` counts.
 */
export function parseNumstat(
  raw: string,
): Map<string, { additions: number | null; deletions: number | null; binary: boolean }> {
  const fields = splitNul(raw);
  const result = new Map<
    string,
    { additions: number | null; deletions: number | null; binary: boolean }
  >();
  for (let i = 0; i < fields.length;) {
    const [added = '', deleted = '', inlinePath = ''] = (fields[i] ?? '').split('\t');
    let file = inlinePath;
    if (inlinePath === '') {
      file = fields[i + 2] ?? '';
      i += 3;
    } else {
      i += 1;
    }
    const binary = added === '-' && deleted === '-';
    result.set(file, {
      additions: binary ? null : Number.parseInt(added, 10),
      deletions: binary ? null : Number.parseInt(deleted, 10),
      binary,
    });
  }
  return result;
}

async function countUntracked(
  worktree: string,
  file: string,
): Promise<{ additions: number | null; deletions: number | null; binary: boolean }> {
  const fullPath = path.join(worktree, file);
  const info = await stat(fullPath);
  if (!info.isFile() || info.size > MAX_COUNTED_BYTES) {
    return { additions: null, deletions: 0, binary: false };
  }
  const handle = await open(fullPath, 'r');
  try {
    const buffer = await handle.readFile();
    if (buffer.subarray(0, 8000).includes(0))
      return { additions: null, deletions: 0, binary: true };
    if (buffer.length === 0) return { additions: 0, deletions: 0, binary: false };
    let lines = 0;
    for (const byte of buffer) if (byte === 0x0a) lines += 1;
    if (buffer[buffer.length - 1] !== 0x0a) lines += 1;
    return { additions: lines, deletions: 0, binary: false };
  } finally {
    await handle.close();
  }
}
