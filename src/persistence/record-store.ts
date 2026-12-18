import { createHash, randomUUID } from 'node:crypto';
import { hostname } from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { HarnessError } from '../core/errors.js';
import {
  isProcessAlive,
  nodeFileSystem,
  removeStaleTempFiles,
  writeFileAtomic,
  type AtomicFileSystem,
} from './atomic-file.js';

/**
 * Storage abstraction for persistent harness state (runs, tasks, archives).
 * Records are JSON documents addressed by id, with a revision counter for
 * optimistic concurrency. `FileRecordStore` is the lightweight default; a
 * SQLite implementation (one table per collection: id, revision, saved_at,
 * data) can replace it without touching callers.
 */
export interface StoredRecord<T> {
  readonly id: string;
  /** Starts at 1 and increases by one with every put. */
  readonly revision: number;
  readonly savedAt: string;
  readonly data: T;
}

export interface PutOptions {
  /** Expected current revision; `null` = the record must not exist. Omit to skip the check. */
  readonly expectedRevision?: number | null;
}

export interface RecordStore<T> {
  get(id: string): Promise<StoredRecord<T> | undefined>;
  put(id: string, data: T, options?: PutOptions): Promise<StoredRecord<T>>;
  list(): Promise<StoredRecord<T>[]>;
  delete(id: string): Promise<boolean>;
}

export type StoreErrorCode = 'STORE_CONFLICT' | 'STORE_CORRUPT' | 'STORE_INVALID_ID' | 'LEASE_HELD';

export class StoreError extends HarnessError {
  declare readonly code: StoreErrorCode;
}

const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function assertRecordId(id: string): void {
  if (!ID.test(id) || id.includes('..'))
    throw new StoreError('STORE_INVALID_ID', `Invalid record id "${id}"`);
}

const EnvelopeSchema = z.strictObject({
  format: z.literal(1),
  id: z.string(),
  revision: z.number().int().positive(),
  savedAt: z.string(),
  /** sha256 of `JSON.stringify(data)`: detects torn or tampered files. */
  checksum: z.string().regex(/^[0-9a-f]{64}$/),
  data: z.unknown(),
});

const checksumOf = (data: unknown): string =>
  createHash('sha256').update(JSON.stringify(data)).digest('hex');

/** What happened while reading; surfaced so callers can log recoveries. */
export interface StoreIssue {
  readonly id: string;
  readonly problem: string;
  readonly action: 'recovered-from-backup' | 'skipped';
}

export interface FileRecordStoreOptions<T> {
  /** Validates `data` on read (and write). */
  readonly schema: z.ZodType<T>;
  readonly fs?: AtomicFileSystem;
  readonly now?: () => Date;
  readonly onIssue?: (issue: StoreIssue) => void;
}

/**
 * One JSON file per record (`<id>.json`) plus `<id>.json.bak`, the previous
 * good version. Writes are atomic (temp file, fsync, rename). Reads verify
 * the envelope, checksum and schema; if the main file is missing, torn or
 * invalid, the backup is used and the main file repaired from it.
 *
 * Writes to one id are serialized within the process; across processes, use
 * a lease (`FileLeases`) or rely on `expectedRevision` to detect conflicts.
 */
export class FileRecordStore<T> implements RecordStore<T> {
  readonly #fs: AtomicFileSystem;
  readonly #now: () => Date;
  readonly #queues = new Map<string, Promise<unknown>>();
  #cleaned = false;

  constructor(
    readonly directory: string,
    private readonly options: FileRecordStoreOptions<T>,
  ) {
    if (!path.isAbsolute(directory)) throw new Error('Record store directory must be absolute');
    this.#fs = options.fs ?? nodeFileSystem;
    this.#now = options.now ?? (() => new Date());
  }

  async get(id: string): Promise<StoredRecord<T> | undefined> {
    assertRecordId(id);
    await this.#cleanOnce();
    return this.#read(id, true);
  }

  async put(id: string, data: T, options: PutOptions = {}): Promise<StoredRecord<T>> {
    assertRecordId(id);
    return this.#serialize(id, async () => {
      await this.#cleanOnce();
      const parsed = this.options.schema.safeParse(data);
      if (!parsed.success) {
        throw new StoreError(
          'STORE_CORRUPT',
          `Refusing to store invalid record "${id}": ${z.prettifyError(parsed.error)}`,
        );
      }
      const current = await this.#read(id, true);
      if (
        options.expectedRevision !== undefined &&
        (current?.revision ?? null) !== options.expectedRevision
      ) {
        throw new StoreError(
          'STORE_CONFLICT',
          `Record "${id}" is at revision ${String(current?.revision ?? 'none')}, expected ${String(options.expectedRevision ?? 'none')}`,
        );
      }
      const record: StoredRecord<T> = {
        id,
        revision: (current?.revision ?? 0) + 1,
        savedAt: this.#now().toISOString(),
        data,
      };
      // Keep the previous good version first, then replace the main file.
      if (current)
        await writeFileAtomic(this.#file(id, '.bak'), envelope(current), { fs: this.#fs });
      await writeFileAtomic(this.#file(id), envelope(record), { fs: this.#fs });
      return record;
    });
  }

  async list(): Promise<StoredRecord<T>[]> {
    await this.#cleanOnce();
    let names: string[];
    try {
      names = await this.#fs.readdir(this.directory);
    } catch {
      return [];
    }
    const ids = new Set(
      names.flatMap((n) => {
        const m = /^(.+)\.json(?:\.bak)?$/.exec(n);
        return m?.[1] !== undefined && ID.test(m[1]) ? [m[1]] : [];
      }),
    );
    const records: StoredRecord<T>[] = [];
    for (const id of [...ids].sort()) {
      try {
        const record = await this.#read(id, true);
        if (record) records.push(record);
      } catch (error) {
        this.options.onIssue?.({
          id,
          problem: error instanceof Error ? error.message : String(error),
          action: 'skipped',
        });
      }
    }
    return records;
  }

  async delete(id: string): Promise<boolean> {
    assertRecordId(id);
    return this.#serialize(id, async () => {
      let removed = false;
      for (const file of [this.#file(id), this.#file(id, '.bak')]) {
        try {
          await this.#fs.unlink(file);
          removed = true;
        } catch {
          // not there
        }
      }
      return removed;
    });
  }

  async #read(id: string, repair: boolean): Promise<StoredRecord<T> | undefined> {
    const main = await this.#load(this.#file(id), id);
    if (main.kind === 'ok') return main.record;
    const backup = await this.#load(this.#file(id, '.bak'), id);
    if (main.kind === 'missing' && backup.kind === 'missing') return undefined;
    if (backup.kind === 'ok') {
      // The main file is missing or torn (e.g. a crash between writes, or a
      // filesystem without atomic rename): fall back to the last good version.
      this.options.onIssue?.({
        id,
        problem: main.kind === 'missing' ? 'main file missing' : main.problem,
        action: 'recovered-from-backup',
      });
      if (repair) await writeFileAtomic(this.#file(id), envelope(backup.record), { fs: this.#fs });
      return backup.record;
    }
    throw new StoreError(
      'STORE_CORRUPT',
      `Record "${id}" is unreadable: ${main.kind === 'invalid' ? main.problem : 'main file missing'}; backup: ${backup.kind === 'invalid' ? backup.problem : 'missing'}`,
    );
  }

  async #load(
    file: string,
    id: string,
  ): Promise<
    | { kind: 'ok'; record: StoredRecord<T> }
    | { kind: 'missing' }
    | { kind: 'invalid'; problem: string }
  > {
    let text: string;
    try {
      text = await this.#fs.readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' };
      return { kind: 'invalid', problem: error instanceof Error ? error.message : String(error) };
    }
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return { kind: 'invalid', problem: 'not valid JSON (torn write?)' };
    }
    const env = EnvelopeSchema.safeParse(json);
    if (!env.success) return { kind: 'invalid', problem: 'not a record envelope' };
    if (env.data.id !== id)
      return { kind: 'invalid', problem: `belongs to record "${env.data.id}"` };
    if (checksumOf(env.data.data) !== env.data.checksum)
      return { kind: 'invalid', problem: 'checksum mismatch' };
    const data = this.options.schema.safeParse(env.data.data);
    if (!data.success)
      return {
        kind: 'invalid',
        problem: `schema mismatch: ${z.prettifyError(data.error).replace(/\n/g, ' ')}`,
      };
    return {
      kind: 'ok',
      record: { id, revision: env.data.revision, savedAt: env.data.savedAt, data: data.data },
    };
  }

  #file(id: string, suffix = ''): string {
    return path.join(this.directory, `${id}.json${suffix}`);
  }

  async #cleanOnce(): Promise<void> {
    if (this.#cleaned) return;
    this.#cleaned = true;
    await removeStaleTempFiles(this.directory, { fs: this.#fs });
  }

  #serialize<R>(id: string, work: () => Promise<R>): Promise<R> {
    const previous = this.#queues.get(id) ?? Promise.resolve();
    const next = previous.then(work, work);
    const settled = next.then(
      () => undefined,
      () => undefined,
    );
    this.#queues.set(id, settled);
    void settled.then(() => {
      if (this.#queues.get(id) === settled) this.#queues.delete(id);
    });
    return next;
  }
}

function envelope<T>(record: StoredRecord<T>): string {
  return `${JSON.stringify(
    {
      format: 1,
      id: record.id,
      revision: record.revision,
      savedAt: record.savedAt,
      checksum: checksumOf(record.data),
      data: record.data,
    },
    null,
    2,
  )}\n`;
}

/** For tests and ephemeral use. Stores deep copies. */
export class InMemoryRecordStore<T> implements RecordStore<T> {
  readonly #records = new Map<string, StoredRecord<T>>();
  constructor(private readonly now: () => Date = () => new Date()) {}

  get(id: string): Promise<StoredRecord<T> | undefined> {
    const record = this.#records.get(id);
    return Promise.resolve(record && structuredClone(record));
  }

  put(id: string, data: T, options: PutOptions = {}): Promise<StoredRecord<T>> {
    try {
      assertRecordId(id);
    } catch (error) {
      return Promise.reject(error as Error);
    }
    const current = this.#records.get(id);
    if (
      options.expectedRevision !== undefined &&
      (current?.revision ?? null) !== options.expectedRevision
    ) {
      return Promise.reject(
        new StoreError('STORE_CONFLICT', `Record "${id}" changed concurrently`),
      );
    }
    const record = {
      id,
      revision: (current?.revision ?? 0) + 1,
      savedAt: this.now().toISOString(),
      data: structuredClone(data),
    };
    this.#records.set(id, record);
    return Promise.resolve(structuredClone(record));
  }

  list(): Promise<StoredRecord<T>[]> {
    return Promise.resolve([...this.#records.values()].map((r) => structuredClone(r)));
  }

  delete(id: string): Promise<boolean> {
    return Promise.resolve(this.#records.delete(id));
  }
}

// ---------------------------------------------------------------------------
// Leases: at most one process works on a run at a time.

export interface Lease {
  readonly key: string;
  release(): Promise<void>;
}

export interface LeaseHolder {
  readonly pid: number;
  readonly host: string;
  readonly acquiredAt: string;
  /** False when the holder process is gone (same host); undefined on another host. */
  readonly alive: boolean | undefined;
}

export interface LeaseProvider {
  /** Throws `LEASE_HELD` if a live holder has it. Takes over stale leases. */
  acquire(key: string): Promise<Lease>;
  /** Who holds the lease, if anyone (for status displays; never for decisions). */
  inspect?(key: string): Promise<LeaseHolder | undefined>;
}

const LeaseFileSchema = z.object({
  pid: z.number().int(),
  host: z.string(),
  token: z.string(),
  acquiredAt: z.string(),
});

/**
 * Lock files (`<key>.lock`, created with `wx`). A lease whose holder process
 * is gone (same host) is stale and taken over; a lease from another host is
 * respected, since its holder cannot be checked.
 */
export class FileLeases implements LeaseProvider {
  readonly #fs: AtomicFileSystem;
  constructor(
    readonly directory: string,
    private readonly options: {
      fs?: AtomicFileSystem;
      isAlive?: (pid: number) => boolean;
      now?: () => Date;
    } = {},
  ) {
    if (!path.isAbsolute(directory)) throw new Error('Lease directory must be absolute');
    this.#fs = options.fs ?? nodeFileSystem;
  }

  async acquire(key: string): Promise<Lease> {
    assertRecordId(key);
    await this.#fs.mkdir(this.directory, { recursive: true });
    const file = path.join(this.directory, `${key}.lock`);
    const token = randomUUID();
    const content = JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token,
      acquiredAt: (this.options.now ?? (() => new Date()))().toISOString(),
    });
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const handle = await this.#fs.open(file, 'wx', 0o600);
        try {
          await handle.writeFile(content, 'utf8');
          await handle.sync();
        } finally {
          await handle.close();
        }
        return { key, release: () => this.#release(file, token) };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const holder = await this.#holder(file);
        const isAlive = this.options.isAlive ?? isProcessAlive;
        const stale =
          holder === undefined
            ? await this.#olderThan(file, 60_000)
            : holder.host === hostname() && !isAlive(holder.pid);
        if (!stale) {
          throw new StoreError(
            'LEASE_HELD',
            holder
              ? `"${key}" is in use by process ${String(holder.pid)} on ${holder.host} (since ${holder.acquiredAt})`
              : `"${key}" is locked`,
          );
        }
        // Take over: move the stale lock aside first, so two contenders cannot both win.
        const aside = `${file}.${token}.stale`;
        try {
          await this.#fs.rename(file, aside);
          await this.#fs.unlink(aside);
        } catch {
          // Someone else took it over; the next `wx` attempt decides.
        }
      }
    }
    throw new StoreError('LEASE_HELD', `"${key}" is locked`);
  }

  async inspect(key: string): Promise<LeaseHolder | undefined> {
    assertRecordId(key);
    const holder = await this.#holder(path.join(this.directory, `${key}.lock`));
    if (!holder) return undefined;
    const isAlive = this.options.isAlive ?? isProcessAlive;
    return {
      pid: holder.pid,
      host: holder.host,
      acquiredAt: holder.acquiredAt,
      alive: holder.host === hostname() ? isAlive(holder.pid) : undefined,
    };
  }

  async #holder(file: string): Promise<z.output<typeof LeaseFileSchema> | undefined> {
    try {
      const parsed = LeaseFileSchema.safeParse(JSON.parse(await this.#fs.readFile(file, 'utf8')));
      return parsed.success ? parsed.data : undefined;
    } catch {
      return undefined;
    }
  }

  async #olderThan(file: string, ms: number): Promise<boolean> {
    try {
      return Date.now() - (await this.#fs.stat(file)).mtimeMs > ms;
    } catch {
      return true;
    }
  }

  async #release(file: string, token: string): Promise<void> {
    const holder = await this.#holder(file);
    if (holder?.token !== token) return; // taken over meanwhile: not ours to remove
    await this.#fs.unlink(file).catch(() => undefined);
  }
}
