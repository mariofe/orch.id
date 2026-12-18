import { splitNul, type GitClient } from '../workspace/git.js';
import { MEMORY_SECTIONS, SECTION_TITLES, type ProjectMemory } from './model.js';
import type { MemoryOperationInput, MemoryTarget } from './updates.js';

export interface StaleFinding {
  readonly target: MemoryTarget;
  /** Human-readable label, e.g. `Coding conventions conv-2` or `ADR-3`. */
  readonly label: string;
  readonly reason: string;
}

/**
 * Finds memory that the repository has moved away from: entries and
 * decisions whose evidence paths changed since the commit they were verified
 * at, or no longer exist. Uses Git only; reads no file contents. Entries
 * without evidence paths cannot be checked and are left alone; entries
 * already marked stale are skipped.
 */
export async function detectStaleMemory(
  git: GitClient,
  root: string,
  memory: ProjectMemory,
  options: { head?: string } = {},
): Promise<StaleFinding[]> {
  const head = (
    await git.output(['rev-parse', '--verify', `${options.head ?? 'HEAD'}^{commit}`], root)
  ).trim();
  const changedSince = new Map<string, Set<string> | null>();
  const exists = new Map<string, boolean>();

  const changed = async (commit: string): Promise<Set<string> | null> => {
    if (!changedSince.has(commit)) {
      const known = await git.succeeds(['cat-file', '-e', `${commit}^{commit}`], root);
      changedSince.set(
        commit,
        known
          ? new Set(
              splitNul(
                await git.output(['diff', '--name-only', '-z', '--no-renames', commit, head], root),
              ),
            )
          : null,
      );
    }
    return changedSince.get(commit) ?? null;
  };
  const present = async (file: string): Promise<boolean> => {
    if (!exists.has(file))
      exists.set(file, await git.succeeds(['cat-file', '-e', `${head}:${file}`], root));
    return exists.get(file) ?? false;
  };

  const check = async (
    paths: readonly string[],
    verifiedAt: string | undefined,
  ): Promise<string | undefined> => {
    const missing: string[] = [];
    for (const p of paths) if (!(await present(p))) missing.push(p);
    if (missing.length > 0)
      return `${list(missing)} no longer ${missing.length === 1 ? 'exists' : 'exist'}`;
    if (verifiedAt === undefined || head.startsWith(verifiedAt)) return undefined;
    const files = await changed(verifiedAt);
    if (files === null)
      return `verified at ${verifiedAt.slice(0, 12)}, which is not in this repository's history`;
    const touched = paths.filter((p) =>
      [...files].some((f) => f === p || f.startsWith(`${p.replace(/\/+$/, '')}/`)),
    );
    return touched.length > 0
      ? `${list(touched)} changed since ${verifiedAt.slice(0, 12)}`
      : undefined;
  };

  const findings: StaleFinding[] = [];
  for (const section of MEMORY_SECTIONS) {
    for (const entry of memory.entries[section]) {
      if (entry.stale || entry.paths.length === 0) continue;
      const reason = await check(entry.paths, entry.verifiedAt);
      if (reason !== undefined) {
        findings.push({
          target: { kind: 'entry', section, id: entry.id },
          label: `${SECTION_TITLES[section]} ${entry.id}`,
          reason,
        });
      }
    }
  }
  for (const decision of memory.decisions) {
    if (decision.stale || decision.paths.length === 0) continue;
    if (decision.status !== 'accepted' && decision.status !== 'proposed') continue;
    const reason = await check(decision.paths, decision.verifiedAt);
    if (reason !== undefined)
      findings.push({ target: { kind: 'decision', id: decision.id }, label: decision.id, reason });
  }
  return findings;
}

/** `mark-stale` operations for findings, for a reviewed invalidation update. */
export function staleOperations(findings: readonly StaleFinding[]): MemoryOperationInput[] {
  return findings.map((f) => ({ op: 'mark-stale', target: f.target, reason: f.reason }));
}

function list(paths: readonly string[]): string {
  const shown = paths.slice(0, 3).join(', ');
  return paths.length > 3 ? `${shown} and ${String(paths.length - 3)} more` : shown;
}
