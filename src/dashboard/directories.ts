import type { Dirent } from 'node:fs';
import { readdir, realpath, stat } from 'node:fs/promises';
import path from 'node:path';

/** A directory shown in the dashboard's project picker. Names only: file contents are never read. */
export interface DirectoryEntry {
  name: string;
  path: string;
  /** Has a `.git` directory or file (a worktree or submodule has a file). */
  repository: boolean;
  /** The id of the dashboard project registered for this directory, if any. */
  projectId?: string | undefined;
}

export interface DirectoryListing {
  path: string;
  parent: string | null;
  home: string;
  repository: boolean;
  entries: DirectoryEntry[];
  /** More entries exist than were returned. */
  truncated: boolean;
}

export interface RepositorySearch {
  query: string;
  roots: string[];
  results: DirectoryEntry[];
  /** The walk stopped at a limit (time, directories visited, results), so more may exist. */
  truncated: boolean;
}

export interface SearchLimits {
  maxDepth: number;
  maxResults: number;
  maxDirectories: number;
  timeMs: number;
}

export const DEFAULT_SEARCH_LIMITS: SearchLimits = {
  maxDepth: 5,
  maxResults: 40,
  maxDirectories: 30_000,
  timeMs: 4000,
};
const MAX_LISTING = 500;
const PARALLEL_READS = 24;

/** Never descended into while searching: dependencies, build output, caches. */
const SKIPPED = new Set([
  'node_modules',
  'bower_components',
  'vendor',
  'dist',
  'build',
  'out',
  'target',
  'coverage',
  '__pycache__',
  'venv',
  'Pods',
  'DerivedData',
]);
/** Large media and system folders directly under the home directory. */
const SKIPPED_IN_HOME = new Set([
  'Library',
  'Applications',
  'Pictures',
  'Music',
  'Movies',
  'Public',
  'AppData',
]);

export class DirectoryError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Expands a leading `~` and requires an absolute result. */
export function resolveUserPath(input: string, home: string): string {
  const text = input.trim();
  const expanded =
    text === '~' ? home : /^~[\\/]/.test(text) ? path.join(home, text.slice(2)) : text;
  if (!path.isAbsolute(expanded)) throw new DirectoryError(400, 'Enter an absolute path');
  return path.resolve(expanded);
}

export async function listDirectory(input: string, home: string): Promise<DirectoryListing> {
  const requested = resolveUserPath(input, home);
  let directory: string;
  try {
    directory = await realpath(requested);
    if (!(await stat(directory)).isDirectory()) throw new DirectoryError(400, 'Not a directory');
  } catch (error) {
    if (error instanceof DirectoryError) throw error;
    throw new DirectoryError(404, `Cannot open ${requested}`);
  }
  let dirents: Dirent[];
  try {
    dirents = await readdir(directory, { withFileTypes: true });
  } catch {
    throw new DirectoryError(403, `No permission to read ${directory}`);
  }
  const names = dirents
    .filter(
      (entry) => !entry.name.startsWith('.') && (entry.isDirectory() || entry.isSymbolicLink()),
    )
    .map((entry) => entry.name)
    .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
  const shown = names.slice(0, MAX_LISTING);
  const entries = (
    await mapLimited(shown, async (name): Promise<DirectoryEntry | null> => {
      const child = path.join(directory, name);
      // Symbolic links are listed only when they lead to a directory.
      const info = await stat(child).catch(() => undefined);
      if (!info?.isDirectory()) return null;
      return { name, path: child, repository: await isRepository(child) };
    })
  ).filter((entry) => entry !== null);
  const parent = path.dirname(directory);
  return {
    path: directory,
    parent: parent === directory ? null : parent,
    home,
    repository: dirents.some((entry) => entry.name === '.git'),
    entries,
    truncated: names.length > shown.length,
  };
}

/**
 * Finds Git repositories whose directory name matches the query, walking breadth-first
 * from the roots. It reads directory names only, skips hidden folders, dependencies and
 * build output, follows no symbolic links, does not look inside repositories, and stops
 * at the limits.
 */
export async function searchRepositories(
  query: string,
  roots: readonly string[],
  options: { limits?: Partial<SearchLimits>; signal?: AbortSignal; now?: () => number } = {},
): Promise<RepositorySearch> {
  const limits = { ...DEFAULT_SEARCH_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  const deadline = now() + limits.timeMs;
  const needle = normalize(query);
  const result: RepositorySearch = { query, roots: [...roots], results: [], truncated: false };
  if (!needle) return result;
  const found: { entry: DirectoryEntry; score: number; depth: number }[] = [];
  const seen = new Set<string>();
  let level = roots.map((root) => path.resolve(root));
  let visited = 0;
  for (let depth = 0; level.length > 0 && depth <= limits.maxDepth; depth++) {
    const next: string[] = [];
    for (let start = 0; start < level.length; start += PARALLEL_READS) {
      if (options.signal?.aborted || now() > deadline || visited >= limits.maxDirectories) {
        result.truncated = true;
        break;
      }
      const batch = level.slice(start, start + PARALLEL_READS).filter((dir) => !seen.has(dir));
      for (const dir of batch) seen.add(dir);
      visited += batch.length;
      const children = await Promise.all(
        batch.map(async (dir) => ({
          dir,
          entries: await readdir(dir, { withFileTypes: true }).catch(() => [] as Dirent[]),
        })),
      );
      for (const { dir, entries } of children) {
        if (depth > 0 && entries.some((entry) => entry.name === '.git')) {
          const name = path.basename(dir);
          const score = matchScore(normalize(name), needle);
          if (score > 0) found.push({ entry: { name, path: dir, repository: true }, score, depth });
          continue; // Never look inside a repository.
        }
        if (depth === limits.maxDepth) continue;
        for (const entry of entries) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || SKIPPED.has(entry.name))
            continue;
          if (depth === 0 && SKIPPED_IN_HOME.has(entry.name)) continue;
          next.push(path.join(dir, entry.name));
        }
      }
    }
    if (result.truncated) break;
    level = next;
  }
  found.sort(
    (a, b) =>
      b.score - a.score ||
      a.depth - b.depth ||
      a.entry.path.localeCompare(b.entry.path, undefined, { sensitivity: 'base' }),
  );
  if (found.length > limits.maxResults) result.truncated = true;
  result.results = found.slice(0, limits.maxResults).map(({ entry }) => entry);
  return result;
}

async function isRepository(directory: string): Promise<boolean> {
  return stat(path.join(directory, '.git')).then(
    () => true,
    () => false,
  );
}

function normalize(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Exact, prefix and substring matches rank above loose ones ("cah" → "coding-agent-harness"). 0: no match. */
function matchScore(name: string, needle: string): number {
  if (name === needle) return 4;
  if (name.startsWith(needle)) return 3;
  if (name.includes(needle)) return 2;
  return needle.length >= 3 && isSubsequence(needle, name) ? 1 : 0;
}

function isSubsequence(needle: string, text: string): boolean {
  let index = 0;
  for (const char of text) if (char === needle[index]) index++;
  return index === needle.length;
}

async function mapLimited<T, R>(items: readonly T[], map: (item: T) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let start = 0; start < items.length; start += PARALLEL_READS) {
    results.push(...(await Promise.all(items.slice(start, start + PARALLEL_READS).map(map))));
  }
  return results;
}
