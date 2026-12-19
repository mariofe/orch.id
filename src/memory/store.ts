import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { ContextSanitizer } from '../context/sanitize.js';
import { splitNul, type GitClient } from '../workspace/git.js';
import { parseDocument, renderDocument } from './markdown.js';
import {
  DecisionsFileSchema,
  MEMORY_DIRECTORY,
  MEMORY_DOCUMENTS,
  MEMORY_PATHS,
  MEMORY_SECTIONS,
  MemoryError,
  TASKS_DIRECTORY,
  TaskRecordSchema,
  emptyMemory,
  taskRecordPath,
  type MemoryEntry,
  type MemorySection,
  type MemorySource,
  type ProjectMemory,
} from './model.js';
import { detectStaleMemory, staleOperations, type StaleFinding } from './staleness.js';
import {
  MemoryUpdateSchema,
  applyOperations,
  type AppliedOperations,
  type MemoryOperationInput,
  type MemoryUpdate,
} from './updates.js';

const MAX_MEMORY_FILE_BYTES = 512 * 1024;

export const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');

// ---------------------------------------------------------------------------
// Approvals: which exact file contents a user reviewed. Kept outside the
// repository, so committed or agent-made edits cannot mark themselves reviewed.

export interface MemoryApprovalStore {
  isApproved(repositoryRoot: string, file: string, sha256: string): Promise<boolean>;
  approve(
    repositoryRoot: string,
    files: readonly { file: string; sha256: string }[],
  ): Promise<void>;
}

const ApprovalsFileSchema = z.strictObject({
  version: z.literal(1),
  approvals: z.array(
    z.strictObject({
      repositoryRoot: z.string(),
      file: z.string(),
      sha256: z.string(),
      approvedAt: z.string(),
    }),
  ),
});
type ApprovalRecord = z.output<typeof ApprovalsFileSchema>['approvals'][number];

export class FileMemoryApprovalStore implements MemoryApprovalStore {
  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!path.isAbsolute(file)) throw new Error('Memory approval store path must be absolute');
  }

  async isApproved(repositoryRoot: string, file: string, hash: string): Promise<boolean> {
    const root = path.resolve(repositoryRoot);
    return (await this.#read()).some(
      (a) => a.repositoryRoot === root && a.file === file && a.sha256 === hash,
    );
  }

  async approve(
    repositoryRoot: string,
    files: readonly { file: string; sha256: string }[],
  ): Promise<void> {
    const root = path.resolve(repositoryRoot);
    const approvedAt = this.now().toISOString();
    // Keep the last few approved versions per file (a branch switch may bring one back).
    const records = [
      ...(await this.#read()),
      ...files.map((f) => ({ repositoryRoot: root, file: f.file, sha256: f.sha256, approvedAt })),
    ];
    const kept: ApprovalRecord[] = [];
    const perFile = new Map<string, number>();
    for (const record of [...records].reverse()) {
      const key = `${record.repositoryRoot}\0${record.file}`;
      if (
        kept.some(
          (k) =>
            k.repositoryRoot === record.repositoryRoot &&
            k.file === record.file &&
            k.sha256 === record.sha256,
        )
      )
        continue;
      const count = perFile.get(key) ?? 0;
      if (count >= 20) continue;
      perFile.set(key, count + 1);
      kept.unshift(record);
    }
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${String(process.pid)}.tmp`;
    await writeFile(temp, `${JSON.stringify({ version: 1, approvals: kept }, null, 2)}\n`, {
      mode: 0o600,
    });
    await rename(temp, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
  }

  async #read(): Promise<ApprovalRecord[]> {
    if (!existsSync(this.file)) return [];
    const parsed = ApprovalsFileSchema.safeParse(JSON.parse(await readFile(this.file, 'utf8')));
    if (!parsed.success) throw new Error(`Corrupt memory approval store: ${this.file}`);
    return parsed.data.approvals;
  }
}

export class InMemoryMemoryApprovalStore implements MemoryApprovalStore {
  readonly #approved = new Set<string>();
  isApproved(repositoryRoot: string, file: string, hash: string): Promise<boolean> {
    return Promise.resolve(this.#approved.has(`${path.resolve(repositoryRoot)}\0${file}\0${hash}`));
  }
  approve(
    repositoryRoot: string,
    files: readonly { file: string; sha256: string }[],
  ): Promise<void> {
    for (const f of files)
      this.#approved.add(`${path.resolve(repositoryRoot)}\0${f.file}\0${f.sha256}`);
    return Promise.resolve();
  }
}

// ---------------------------------------------------------------------------
// Reading and rendering

export interface MemoryFileState {
  readonly sha256: string;
  /** The user reviewed exactly this content. */
  readonly approved: boolean;
}

export interface LoadedMemory {
  readonly root: string;
  /** Commit the memory was read from; absent for the working tree. */
  readonly ref?: string;
  readonly memory: ProjectMemory;
  /** Existing memory files (repository-relative) and their review state. */
  readonly files: Readonly<Record<string, MemoryFileState>>;
  /** Problems found while reading (kept going where possible). */
  readonly issues: readonly string[];
}

/** Raw memory files: from a commit (`ref`) or the working tree. */
export async function readMemoryFiles(options: {
  root: string;
  ref?: string;
  git?: GitClient;
}): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  const fixed = Object.values(MEMORY_PATHS);
  if (options.ref !== undefined) {
    const { git, ref, root } = options;
    if (!git) throw new MemoryError('INVALID_MEMORY', 'Reading memory at a ref needs a GitClient');
    if (ref.startsWith('-')) throw new MemoryError('INVALID_MEMORY', `Invalid ref "${ref}"`);
    const listed = splitNul(
      await git.output(['ls-tree', '-r', '-z', '--name-only', ref, '--', MEMORY_DIRECTORY], root),
    );
    const wanted = listed.filter(
      (f) => (fixed as readonly string[]).includes(f) || isTaskRecordPath(f),
    );
    for (const file of wanted) {
      const result = await git.run(['cat-file', 'blob', `${ref}:${file}`], {
        cwd: root,
        allowFailure: true,
      });
      if (result.exitCode === 0) files.set(file, result.stdout.slice(0, MAX_MEMORY_FILE_BYTES));
    }
    return files;
  }
  const root = options.root;
  await assertSafeDirectory(root, MEMORY_DIRECTORY);
  for (const file of fixed) {
    const content = await readRegularFile(root, file);
    if (content !== undefined) files.set(file, content);
  }
  const tasksDir = path.join(root, TASKS_DIRECTORY);
  if (existsSync(tasksDir)) {
    await assertSafeDirectory(root, TASKS_DIRECTORY);
    for (const name of (await readdir(tasksDir)).sort()) {
      const file = `${TASKS_DIRECTORY}/${name}`;
      if (!isTaskRecordPath(file)) continue;
      const content = await readRegularFile(root, file);
      if (content !== undefined) files.set(file, content);
    }
  }
  return files;
}

/** Parses raw files into memory. Unreadable files are reported, not fatal. */
export function parseMemoryFiles(files: ReadonlyMap<string, string>): {
  memory: ProjectMemory;
  issues: string[];
} {
  const base = emptyMemory();
  const entries = { ...base.entries } as Record<MemorySection, MemoryEntry[]>;
  const extra = { ...base.extra };
  const issues: string[] = [];
  for (const document of MEMORY_DOCUMENTS) {
    const text = files.get(MEMORY_PATHS[document]);
    if (text === undefined) continue;
    const parsed = parseDocument(document, text);
    for (const section of MEMORY_SECTIONS) {
      const list = parsed.entries[section];
      if (list) entries[section] = list;
    }
    extra[document] = parsed.extra;
    issues.push(...parsed.issues.map((i) => `${MEMORY_PATHS[document]}: ${i}`));
  }
  let decisions: ProjectMemory['decisions'] = [];
  const decisionsText = files.get(MEMORY_PATHS.decisions);
  if (decisionsText !== undefined) {
    const parsed = safeJson(decisionsText, DecisionsFileSchema);
    if (parsed.ok) decisions = parsed.value.decisions;
    else issues.push(`${MEMORY_PATHS.decisions}: ${parsed.error}`);
  }
  const tasks: ProjectMemory['tasks'][number][] = [];
  for (const [file, text] of files) {
    if (!isTaskRecordPath(file)) continue;
    const parsed = safeJson(text, TaskRecordSchema);
    if (!parsed.ok) issues.push(`${file}: ${parsed.error}`);
    else if (taskRecordPath(parsed.value.taskId) !== file)
      issues.push(`${file}: task id does not match the file name`);
    else tasks.push(parsed.value);
  }
  tasks.sort((a, b) => a.completedAt.localeCompare(b.completedAt));
  return {
    memory: { entries, extra, decisions, tasks, hasConfig: files.has(MEMORY_PATHS.config) },
    issues,
  };
}

/** File contents for the files an update touches. */
export function renderTouchedFiles(applied: AppliedOperations): Map<string, string> {
  const out = new Map<string, string>();
  const { memory } = applied;
  for (const file of applied.touched) {
    const document = MEMORY_DOCUMENTS.find((d) => MEMORY_PATHS[d] === file);
    if (document) out.set(file, renderDocument(document, memory.entries, memory.extra[document]));
    else if (file === MEMORY_PATHS.decisions) {
      out.set(file, `${JSON.stringify({ version: 1, decisions: memory.decisions }, null, 2)}\n`);
    } else if (file === MEMORY_PATHS.config) {
      if (applied.config !== undefined) out.set(file, applied.config);
    } else if (isTaskRecordPath(file)) {
      const task = memory.tasks.find((t) => taskRecordPath(t.taskId) === file);
      if (task) out.set(file, `${JSON.stringify(task, null, 2)}\n`);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Manager

export interface MemoryPreviewFile {
  readonly file: string;
  /** Current content, or null if the file is new. */
  readonly before: string | null;
  readonly after: string;
  /** Line diff with `+`/`-` markers. */
  readonly diff: string;
}

export interface MemoryPreview {
  readonly files: readonly MemoryPreviewFile[];
  /** Files changed since the update was proposed; applying would be refused. */
  readonly conflicts: readonly string[];
}

export interface MemoryReviewRequest {
  readonly root: string;
  readonly update: MemoryUpdate;
  readonly preview: MemoryPreview;
}

/** Must return exactly `true` to approve. Anything else, or throwing, refuses. */
export type MemoryApprover = (request: MemoryReviewRequest) => unknown;

export interface ProjectMemoryManagerOptions {
  readonly git: GitClient;
  readonly approvals: MemoryApprovalStore;
  readonly now?: () => Date;
  readonly sanitizer?: ContextSanitizer;
}

/**
 * Reads, proposes and applies project memory in a repository's `.harness/`.
 *
 * - Every change is a structured `MemoryUpdate`, shown as a preview and
 *   applied only when an approver returns exactly `true`.
 * - Applying is compare-and-swap: if a file changed after the update was
 *   proposed (a user edit, a pull), nothing is written.
 * - Only memory files are written, never other files, never AGENTS.md or
 *   CLAUDE.md, and nothing is committed: the changes are left for the user.
 * - Approved contents are recorded outside the repository; memory whose
 *   content nobody approved here is treated as unreviewed, untrusted data.
 */
export class ProjectMemoryManager {
  readonly #git: GitClient;
  readonly #approvals: MemoryApprovalStore;
  readonly #now: () => Date;
  readonly #sanitizer: ContextSanitizer | undefined;

  constructor(options: ProjectMemoryManagerOptions) {
    this.#git = options.git;
    this.#approvals = options.approvals;
    this.#now = options.now ?? (() => new Date());
    this.#sanitizer = options.sanitizer;
  }

  get git(): GitClient {
    return this.#git;
  }

  async load(root: string, options: { ref?: string } = {}): Promise<LoadedMemory> {
    const resolved = path.resolve(root);
    const raw = await readMemoryFiles({
      root: resolved,
      git: this.#git,
      ...(options.ref !== undefined && { ref: options.ref }),
    });
    const { memory, issues } = parseMemoryFiles(raw);
    const files: Record<string, MemoryFileState> = {};
    for (const [file, content] of raw) {
      const hash = sha256(content);
      files[file] = {
        sha256: hash,
        approved: await this.#approvals.isApproved(resolved, file, hash),
      };
    }
    return {
      root: resolved,
      ...(options.ref !== undefined && { ref: options.ref }),
      memory,
      files,
      issues,
    };
  }

  /** Builds an update against the current working tree (validated by a dry run). */
  async propose(
    root: string,
    request: { summary: string; source: MemorySource; operations: readonly MemoryOperationInput[] },
  ): Promise<MemoryUpdate> {
    const loaded = await this.load(root);
    const head = await this.#head(path.resolve(root));
    const proposedAt = this.#now();
    const applied = applyOperations(loaded.memory, request.operations, {
      now: proposedAt,
      source: request.source,
      ...(head !== undefined && { head }),
      ...(this.#sanitizer && { sanitizer: this.#sanitizer }),
    });
    const base: Record<string, string | null> = {};
    for (const file of applied.touched) base[file] = loaded.files[file]?.sha256 ?? null;
    return MemoryUpdateSchema.parse({
      id: randomUUID(),
      summary: request.summary,
      source: request.source,
      createdAt: proposedAt.toISOString(),
      base,
      operations: request.operations,
    });
  }

  /** What applying the update would write, and whether it still applies cleanly. */
  async preview(root: string, input: MemoryUpdate): Promise<MemoryPreview> {
    const update = MemoryUpdateSchema.parse(input);
    const { applied, current } = await this.#dryRun(path.resolve(root), update);
    const rendered = renderTouchedFiles(applied);
    const conflicts = Object.entries(update.base)
      .filter(
        ([file, hash]) =>
          (current.get(file) === undefined ? null : sha256(current.get(file) ?? '')) !== hash,
      )
      .map(([file]) => file);
    return {
      files: [...rendered].map(([file, after]) => {
        const before = current.get(file) ?? null;
        return { file, before, after, diff: lineDiff(before ?? '', after) };
      }),
      conflicts,
    };
  }

  /**
   * Applies a reviewed update. Throws `MEMORY_UPDATE_REJECTED` without an
   * approval of exactly `true`, `MEMORY_CONFLICT` if a file changed since
   * the update was proposed, and `INVALID_MEMORY_UPDATE` if it no longer
   * applies. Writes only the touched memory files, then records their
   * contents as approved.
   */
  async apply(
    root: string,
    input: MemoryUpdate,
    options: { approve: MemoryApprover },
  ): Promise<{ files: string[] }> {
    const resolved = await realpath(path.resolve(root));
    const update = MemoryUpdateSchema.parse(input);
    if (!Number.isFinite(Date.parse(update.createdAt))) {
      update.createdAt = this.#now().toISOString();
    }
    const preview = await this.preview(resolved, update);
    if (preview.conflicts.length > 0) {
      throw new MemoryError(
        'MEMORY_CONFLICT',
        `Memory changed since this update was proposed: ${preview.conflicts.join(', ')}. Propose it again.`,
        preview.conflicts,
      );
    }
    let decision: unknown;
    try {
      decision = await options.approve({ root: resolved, update, preview });
    } catch {
      decision = false;
    }
    if (decision !== true)
      throw new MemoryError('MEMORY_UPDATE_REJECTED', 'The memory update was not approved');

    // Re-check right before writing: the review may have taken a while.
    const { applied, current } = await this.#dryRun(resolved, update);
    for (const [file, hash] of Object.entries(update.base)) {
      const now = current.get(file);
      if ((now === undefined ? null : sha256(now)) !== hash) {
        throw new MemoryError(
          'MEMORY_CONFLICT',
          `${file} changed during review; nothing was written`,
          [file],
        );
      }
    }
    const rendered = renderTouchedFiles(applied);
    for (const { file, after } of preview.files) {
      if (rendered.get(file) !== after) {
        throw new MemoryError(
          'MEMORY_CONFLICT',
          `${file} would differ from the approved preview. Propose the update again.`,
          [file],
        );
      }
    }
    const written: string[] = [];
    for (const [file, content] of rendered) {
      await writeMemoryFile(resolved, file, content, update.base[file] === null);
      written.push(file);
    }
    await this.#approvals.approve(
      resolved,
      [...rendered]
        .filter(([file]) => file !== MEMORY_PATHS.config)
        .map(([file, content]) => ({ file, sha256: sha256(content) })),
    );
    return { files: written };
  }

  /**
   * Lets a user review memory that changed outside the harness (hand edits,
   * a pull) and mark the current contents as reviewed.
   */
  async approveCurrent(
    root: string,
    options: {
      approve: (request: { root: string; files: { file: string; content: string }[] }) => unknown;
    },
  ): Promise<string[]> {
    const resolved = path.resolve(root);
    const loaded = await this.load(resolved);
    const raw = await readMemoryFiles({ root: resolved });
    const pending = Object.entries(loaded.files)
      .filter(([file, state]) => !state.approved && file !== MEMORY_PATHS.config)
      .map(([file]) => ({ file, content: raw.get(file) ?? '' }));
    if (pending.length === 0) return [];
    let decision: unknown;
    try {
      decision = await options.approve({ root: resolved, files: pending });
    } catch {
      decision = false;
    }
    if (decision !== true)
      throw new MemoryError('MEMORY_UPDATE_REJECTED', 'The memory review was not approved');
    // Approve what was shown, only if it is still what is on disk.
    const after = await readMemoryFiles({ root: resolved });
    const unchanged = pending.filter((p) => after.get(p.file) === p.content);
    await this.#approvals.approve(
      resolved,
      unchanged.map((p) => ({ file: p.file, sha256: sha256(p.content) })),
    );
    return unchanged.map((p) => p.file);
  }

  /** Finds stale memory and proposes marking it (applied only after review). */
  async proposeInvalidation(
    root: string,
    options: { head?: string } = {},
  ): Promise<{ findings: StaleFinding[]; update?: MemoryUpdate }> {
    const loaded = await this.load(root);
    const findings = await detectStaleMemory(this.#git, path.resolve(root), loaded.memory, options);
    if (findings.length === 0) return { findings };
    const update = await this.propose(root, {
      summary: `Mark ${String(findings.length)} outdated memory item(s) after repository changes`,
      source: { kind: 'staleness', ref: options.head ?? 'HEAD' },
      operations: staleOperations(findings),
    });
    return { findings, update };
  }

  async #dryRun(root: string, update: MemoryUpdate) {
    const current = await readMemoryFiles({ root });
    const { memory } = parseMemoryFiles(current);
    const head = await this.#head(root);
    const proposedAt = new Date(update.createdAt);
    const applied = applyOperations(memory, update.operations, {
      now: Number.isFinite(proposedAt.getTime()) ? proposedAt : this.#now(),
      source: update.source,
      ...(head !== undefined && { head }),
      ...(this.#sanitizer && { sanitizer: this.#sanitizer }),
    });
    return { applied, current };
  }

  /** The current commit of the working tree, if there is one. */
  async #head(root: string): Promise<string | undefined> {
    const result = await this.#git.run(['rev-parse', '--verify', '--quiet', 'HEAD^{commit}'], {
      cwd: root,
      allowFailure: true,
    });
    return result.exitCode === 0 ? result.stdout.trim() : undefined;
  }
}

// ---------------------------------------------------------------------------
// File helpers

function isTaskRecordPath(file: string): boolean {
  return /^\.harness\/tasks\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}\.json$/.test(file);
}

/** `.harness` (and `.harness/tasks`) must be real directories inside the repository. */
async function assertSafeDirectory(root: string, relative: string): Promise<void> {
  const full = path.join(root, relative);
  if (!existsSync(full)) return;
  const info = await lstat(full);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new MemoryError(
      'UNSAFE_MEMORY_PATH',
      `${relative} must be a directory, not a link or file`,
    );
  }
}

async function readRegularFile(root: string, file: string): Promise<string | undefined> {
  const full = path.join(root, file);
  if (!existsSync(full)) return undefined;
  const info = await lstat(full);
  if (info.isSymbolicLink() || !info.isFile()) {
    throw new MemoryError('UNSAFE_MEMORY_PATH', `${file} must be a regular file, not a link`);
  }
  if (info.size > MAX_MEMORY_FILE_BYTES)
    throw new MemoryError(
      'INVALID_MEMORY',
      `${file} is larger than ${String(MAX_MEMORY_FILE_BYTES)} bytes`,
    );
  return readFile(full, 'utf8');
}

async function writeMemoryFile(
  root: string,
  file: string,
  content: string,
  mustBeNew: boolean,
): Promise<void> {
  const full = path.join(root, file);
  if (path.relative(root, full).startsWith('..'))
    throw new MemoryError('UNSAFE_MEMORY_PATH', `${file} is outside the repository`);
  await assertSafeDirectory(root, MEMORY_DIRECTORY);
  await mkdir(path.dirname(full), { recursive: true });
  await assertSafeDirectory(root, path.dirname(file));
  if (mustBeNew) {
    // `wx`: fails if someone created the file in the meantime.
    await writeFile(full, content, { flag: 'wx' });
    return;
  }
  const temp = `${full}.${String(process.pid)}.${randomUUID().slice(0, 8)}.tmp`;
  try {
    await writeFile(temp, content, { flag: 'wx' });
    await rename(temp, full);
  } catch (error) {
    await rm(temp, { force: true });
    throw error;
  }
}

function safeJson<T>(
  text: string,
  schema: z.ZodType<T>,
): { ok: true; value: T } | { ok: false; error: string } {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch {
    return { ok: false, error: 'not valid JSON' };
  }
  const parsed = schema.safeParse(json);
  return parsed.success
    ? { ok: true, value: parsed.data }
    : { ok: false, error: z.prettifyError(parsed.error).replace(/\n/g, ' ') };
}

/** Small line diff (LCS) for previews; unchanged runs are shortened. */
export function lineDiff(before: string, after: string): string {
  const a = before === '' ? [] : before.replace(/\n$/, '').split('\n');
  const b = after.replace(/\n$/, '').split('\n');
  if (a.length * b.length > 4_000_000) {
    return [...a.map((l) => `- ${l}`), ...b.map((l) => `+ ${l}`)].join('\n');
  }
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () =>
    new Array<number>(b.length + 1).fill(0),
  );
  for (let i = a.length - 1; i >= 0; i -= 1) {
    const row = lcs[i] ?? [];
    const next = lcs[i + 1] ?? [];
    for (let j = b.length - 1; j >= 0; j -= 1) {
      row[j] = a[i] === b[j] ? (next[j + 1] ?? 0) + 1 : Math.max(next[j] ?? 0, row[j + 1] ?? 0);
    }
  }
  const lines: { mark: ' ' | '-' | '+'; text: string }[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      lines.push({ mark: ' ', text: a[i] ?? '' });
      i += 1;
      j += 1;
    } else if (j < b.length && (i >= a.length || (lcs[i]?.[j + 1] ?? 0) > (lcs[i + 1]?.[j] ?? 0))) {
      lines.push({ mark: '+', text: b[j] ?? '' });
      j += 1;
    } else {
      lines.push({ mark: '-', text: a[i] ?? '' });
      i += 1;
    }
  }
  const out: string[] = [];
  lines.forEach((line, index) => {
    if (line.mark !== ' ') {
      out.push(`${line.mark} ${line.text}`);
      return;
    }
    const near = lines.slice(Math.max(0, index - 1), index + 2).some((l) => l.mark !== ' ');
    if (near) out.push(`  ${line.text}`);
    else if (out.at(-1) !== '  …') out.push('  …');
  });
  return out.join('\n');
}
