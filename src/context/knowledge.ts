import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { ContextItem } from './types.js';

/**
 * Persistent, curated notes about a project ("tests need Docker", "the API
 * layer lives in packages/api"). Stored outside the repository, keyed by
 * repository root. Always historical: current repository state wins.
 */
export const KnowledgeEntrySchema = z.object({
  id: z.string(),
  text: z.string().min(1).max(4000),
  /** Who recorded it. Agent-recorded notes are untrusted like any agent output. */
  author: z.enum(['user', 'agent']),
  /** Optional subject (e.g. `file:src/api.ts`) for supersession by current state. */
  subject: z.string().optional(),
  recordedAt: z.string(),
});
export type KnowledgeEntry = z.output<typeof KnowledgeEntrySchema>;

export interface ProjectKnowledgeStore {
  list(repositoryRoot: string): Promise<readonly KnowledgeEntry[]>;
  add(
    repositoryRoot: string,
    entry: { text: string; author: 'user' | 'agent'; subject?: string },
  ): Promise<KnowledgeEntry>;
  remove(repositoryRoot: string, id: string): Promise<boolean>;
}

/** Knowledge entries as context items. */
export function knowledgeItems(entries: readonly KnowledgeEntry[]): ContextItem[] {
  return entries.map((entry) => ({
    id: `knowledge:${entry.id}`,
    category: 'project-knowledge',
    source: `knowledge:${entry.author}`,
    origin: 'knowledge',
    authority: 'historical',
    observedAt: entry.recordedAt,
    content: entry.text,
    ...(entry.subject !== undefined && { subject: entry.subject }),
  }));
}

const FileSchema = z.object({
  version: z.literal(1),
  repositoryRoot: z.string(),
  entries: z.array(KnowledgeEntrySchema),
});

export class FileProjectKnowledgeStore implements ProjectKnowledgeStore {
  constructor(
    private readonly directory: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!path.isAbsolute(directory)) throw new Error('Knowledge directory must be absolute');
  }

  async list(repositoryRoot: string): Promise<readonly KnowledgeEntry[]> {
    const file = this.#file(repositoryRoot);
    if (!existsSync(file)) return [];
    return FileSchema.parse(JSON.parse(await readFile(file, 'utf8'))).entries;
  }

  async add(
    repositoryRoot: string,
    entry: { text: string; author: 'user' | 'agent'; subject?: string },
  ): Promise<KnowledgeEntry> {
    const created = KnowledgeEntrySchema.parse({
      id: randomUUID(),
      ...entry,
      recordedAt: this.now().toISOString(),
    });
    await this.#write(repositoryRoot, [...(await this.list(repositoryRoot)), created]);
    return created;
  }

  async remove(repositoryRoot: string, id: string): Promise<boolean> {
    const entries = await this.list(repositoryRoot);
    const kept = entries.filter((e) => e.id !== id);
    if (kept.length === entries.length) return false;
    await this.#write(repositoryRoot, kept);
    return true;
  }

  #file(repositoryRoot: string): string {
    const key = createHash('sha256')
      .update(path.resolve(repositoryRoot))
      .digest('hex')
      .slice(0, 24);
    return path.join(this.directory, `${key}.json`);
  }

  async #write(repositoryRoot: string, entries: readonly KnowledgeEntry[]): Promise<void> {
    const file = this.#file(repositoryRoot);
    await mkdir(this.directory, { recursive: true });
    const temp = `${file}.${String(process.pid)}.tmp`;
    await writeFile(
      temp,
      `${JSON.stringify({ version: 1, repositoryRoot: path.resolve(repositoryRoot), entries }, null, 2)}\n`,
      { mode: 0o600 },
    );
    await rename(temp, file);
  }
}

export class InMemoryProjectKnowledgeStore implements ProjectKnowledgeStore {
  readonly #entries = new Map<string, KnowledgeEntry[]>();
  list(repositoryRoot: string): Promise<readonly KnowledgeEntry[]> {
    return Promise.resolve([...(this.#entries.get(path.resolve(repositoryRoot)) ?? [])]);
  }
  add(
    repositoryRoot: string,
    entry: { text: string; author: 'user' | 'agent'; subject?: string },
  ): Promise<KnowledgeEntry> {
    const created = KnowledgeEntrySchema.parse({
      id: randomUUID(),
      ...entry,
      recordedAt: new Date().toISOString(),
    });
    const key = path.resolve(repositoryRoot);
    this.#entries.set(key, [...(this.#entries.get(key) ?? []), created]);
    return Promise.resolve(created);
  }
  remove(repositoryRoot: string, id: string): Promise<boolean> {
    const key = path.resolve(repositoryRoot);
    const entries = this.#entries.get(key) ?? [];
    this.#entries.set(
      key,
      entries.filter((e) => e.id !== id),
    );
    return Promise.resolve(entries.some((e) => e.id === id));
  }
}
