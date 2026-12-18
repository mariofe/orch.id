import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';

import {
  nodeFileSystem,
  removeStaleTempFiles,
  writeFileAtomic,
  type AtomicFileSystem,
} from '../../src/persistence/atomic-file.js';
import {
  FileLeases,
  FileRecordStore,
  InMemoryRecordStore,
  type StoreIssue,
} from '../../src/persistence/record-store.js';
import { FileWorkflowRunStore, type WorkflowRunState } from '../../src/persistence/run-store.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'harness-store-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const Item = z.object({ name: z.string(), count: z.number() });
type Item = z.output<typeof Item>;

/** A file system that "crashes" (throws) at the chosen operation. */
function crashingFs(at: 'write' | 'sync' | 'rename'): AtomicFileSystem {
  return {
    ...nodeFileSystem,
    open: (async (file: string, flags: string, mode?: number) => {
      const handle = await nodeFileSystem.open(file, flags, mode);
      if (!file.endsWith('.tmp')) return handle;
      return new Proxy(handle, {
        get(target, prop, receiver) {
          if (at === 'write' && prop === 'writeFile') {
            return async (data: string) => {
              // A torn write: half the content reaches the temp file, then the process dies.
              await target.writeFile(data.slice(0, data.length / 2));
              throw new Error('simulated crash during write');
            };
          }
          if (at === 'sync' && prop === 'sync')
            return () => Promise.reject(new Error('simulated crash before fsync'));
          const value: unknown = Reflect.get(target, prop, receiver);
          return typeof value === 'function'
            ? (value as (...a: unknown[]) => unknown).bind(target)
            : value;
        },
      });
    }) as AtomicFileSystem['open'],
    rename: ((from: string, to: string) =>
      at === 'rename' && from.endsWith('.tmp')
        ? Promise.reject(new Error('simulated crash before rename'))
        : nodeFileSystem.rename(from, to)) as AtomicFileSystem['rename'],
  };
}

describe('writeFileAtomic', () => {
  it('replaces the file and leaves no temp files', async () => {
    const file = path.join(dir, 'a', 'state.json');
    await writeFileAtomic(file, 'one');
    await writeFileAtomic(file, 'two');
    expect(await readFile(file, 'utf8')).toBe('two');
    expect(await readdir(path.dirname(file))).toEqual(['state.json']);
  });

  it.each(['write', 'sync', 'rename'] as const)(
    'keeps the previous content intact when interrupted at %s',
    async (at) => {
      const file = path.join(dir, 'state.json');
      await writeFileAtomic(file, 'old content');
      await expect(writeFileAtomic(file, 'new content', { fs: crashingFs(at) })).rejects.toThrow(
        /simulated crash/,
      );
      expect(await readFile(file, 'utf8')).toBe('old content');
      expect(await readdir(dir)).toEqual(['state.json']);
    },
  );

  it('removes temp files left by dead processes or older than the limit', async () => {
    await writeFile(path.join(dir, 'state.json.999999.abcd1234.tmp'), 'x');
    await writeFile(path.join(dir, `state.json.${String(process.pid)}.abcd1234.tmp`), 'x');
    const old = path.join(dir, `old.json.${String(process.pid)}.ffff0000.tmp`);
    await writeFile(old, 'x');
    const longAgo = new Date(Date.now() - 3_600_000);
    await utimes(old, longAgo, longAgo);
    await writeFile(path.join(dir, 'keep.json'), 'x');

    const removed = await removeStaleTempFiles(dir, { isAlive: (pid) => pid === process.pid });
    expect(removed.sort()).toEqual(
      [
        'old.json.' + String(process.pid) + '.ffff0000.tmp',
        'state.json.999999.abcd1234.tmp',
      ].sort(),
    );
    expect((await readdir(dir)).sort()).toEqual(
      ['keep.json', `state.json.${String(process.pid)}.abcd1234.tmp`].sort(),
    );
  });
});

describe('FileRecordStore', () => {
  const store = (issues: StoreIssue[] = [], fs?: AtomicFileSystem) =>
    new FileRecordStore<Item>(dir, {
      schema: Item,
      onIssue: (i) => issues.push(i),
      ...(fs && { fs }),
    });

  it('stores, revisions, lists and deletes records', async () => {
    const s = store();
    expect(await s.get('a')).toBeUndefined();
    expect((await s.put('a', { name: 'a', count: 1 })).revision).toBe(1);
    expect((await s.put('a', { name: 'a', count: 2 })).revision).toBe(2);
    await s.put('b', { name: 'b', count: 1 });
    expect((await s.get('a'))?.data).toEqual({ name: 'a', count: 2 });
    expect((await s.list()).map((r) => r.id)).toEqual(['a', 'b']);
    expect(await s.delete('a')).toBe(true);
    expect(await s.get('a')).toBeUndefined();
    expect(await s.delete('a')).toBe(false);
  });

  it('checks the expected revision (compare-and-swap)', async () => {
    const s = store();
    await s.put('a', { name: 'a', count: 1 }, { expectedRevision: null });
    await expect(
      s.put('a', { name: 'a', count: 2 }, { expectedRevision: null }),
    ).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
    });
    await s.put('a', { name: 'a', count: 2 }, { expectedRevision: 1 });
    await expect(
      s.put('a', { name: 'a', count: 3 }, { expectedRevision: 1 }),
    ).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
    });
  });

  it('rejects ids that could escape the directory', async () => {
    const s = store();
    for (const id of ['../x', 'a/b', '', '.hidden', 'a..b']) {
      await expect(s.put(id, { name: 'x', count: 1 })).rejects.toMatchObject({
        code: 'STORE_INVALID_ID',
      });
    }
  });

  it('recovers a torn record from its backup and repairs the main file', async () => {
    const issues: StoreIssue[] = [];
    const s = store(issues);
    await s.put('a', { name: 'a', count: 1 });
    await s.put('a', { name: 'a', count: 2 });
    // A crash in a non-atomic writer (or a disk problem) left half a file.
    const main = path.join(dir, 'a.json');
    const text = await readFile(main, 'utf8');
    await writeFile(main, text.slice(0, 40));

    const record = await s.get('a');
    expect(record?.data).toEqual({ name: 'a', count: 1 });
    expect(issues).toEqual([expect.objectContaining({ id: 'a', action: 'recovered-from-backup' })]);
    // Repaired: readable without the backup now.
    expect(JSON.parse(await readFile(main, 'utf8'))).toMatchObject({ revision: 1 });
    expect((await s.put('a', { name: 'a', count: 3 }, { expectedRevision: 1 })).revision).toBe(2);
  });

  it('detects tampering or corruption with the checksum', async () => {
    const issues: StoreIssue[] = [];
    const s = store(issues);
    await s.put('a', { name: 'a', count: 1 });
    await s.put('a', { name: 'a', count: 2 });
    const main = path.join(dir, 'a.json');
    const envelope = JSON.parse(await readFile(main, 'utf8')) as { data: Item };
    envelope.data.count = 99;
    await writeFile(main, JSON.stringify(envelope));
    expect((await s.get('a'))?.data.count).toBe(1);
    expect(issues[0]?.problem).toMatch(/checksum/i);
  });

  it('fails loudly when neither the record nor its backup is usable', async () => {
    const s = store();
    await writeFile(path.join(dir, 'a.json'), '{"format":1');
    await expect(s.get('a')).rejects.toMatchObject({ code: 'STORE_CORRUPT' });
    // list() reports and skips it instead of failing everything.
    const issues: StoreIssue[] = [];
    await store(issues).put('b', { name: 'b', count: 1 });
    expect((await store(issues).list()).map((r) => r.id)).toEqual(['b']);
    expect(issues).toEqual([expect.objectContaining({ id: 'a', action: 'skipped' })]);
  });

  it('keeps the last good revision when a write is interrupted', async () => {
    await store().put('a', { name: 'a', count: 1 });
    await expect(store([], crashingFs('rename')).put('a', { name: 'a', count: 2 })).rejects.toThrow(
      /simulated crash/,
    );
    const record = await store().get('a');
    expect(record).toMatchObject({ revision: 1, data: { count: 1 } });
    expect((await readdir(dir)).filter((n) => n.endsWith('.tmp'))).toEqual([]);
  });

  it('serializes concurrent writes to one record', async () => {
    const s = store();
    await Promise.all(Array.from({ length: 10 }, (_, i) => s.put('a', { name: 'a', count: i })));
    expect((await s.get('a'))?.revision).toBe(10);
  });

  it('validates data against the schema on write', async () => {
    await expect(store().put('a', { name: 'a' } as unknown as Item)).rejects.toThrow();
  });
});

describe('InMemoryRecordStore', () => {
  it('copies data and checks revisions', async () => {
    const s = new InMemoryRecordStore<Item>();
    const data = { name: 'a', count: 1 };
    await s.put('a', data);
    data.count = 5;
    expect((await s.get('a'))?.data.count).toBe(1);
    await expect(s.put('a', data, { expectedRevision: 2 })).rejects.toMatchObject({
      code: 'STORE_CONFLICT',
    });
  });
});

describe('FileLeases', () => {
  it('admits one holder at a time and frees on release', async () => {
    const leases = new FileLeases(dir);
    const lease = await leases.acquire('run-1');
    await expect(new FileLeases(dir).acquire('run-1')).rejects.toMatchObject({
      code: 'LEASE_HELD',
    });
    await lease.release();
    const again = await new FileLeases(dir).acquire('run-1');
    await again.release();
  });

  it('takes over a lease whose process died', async () => {
    await new FileLeases(dir).acquire('run-1'); // never released: the process "crashed"
    const leases = new FileLeases(dir, { isAlive: () => false });
    const lease = await leases.acquire('run-1');
    await expect(new FileLeases(dir).acquire('run-1')).rejects.toMatchObject({
      code: 'LEASE_HELD',
    });
    await lease.release();
  });

  it('does not let a stale holder release a lease that was taken over', async () => {
    const stale = await new FileLeases(dir).acquire('run-1');
    const current = await new FileLeases(dir, { isAlive: () => false }).acquire('run-1');
    await stale.release();
    await expect(new FileLeases(dir).acquire('run-1')).rejects.toMatchObject({
      code: 'LEASE_HELD',
    });
    await current.release();
  });
});

describe('FileWorkflowRunStore', () => {
  const state = (runId: string, extra: Partial<WorkflowRunState> = {}): WorkflowRunState => ({
    runId,
    workflowId: 'wf',
    status: 'running',
    input: { task: 't' },
    outputs: {},
    visits: {},
    stepExecutions: 0,
    sessions: {},
    attempts: [],
    transitions: [],
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    ...extra,
  });

  it('persists run state across store instances', async () => {
    await new FileWorkflowRunStore(dir).save(
      state('r1', { resumePoint: { stepId: 'plan', started: false } }),
    );
    const reopened = new FileWorkflowRunStore(dir);
    expect(await reopened.get('r1')).toMatchObject({
      runId: 'r1',
      resumePoint: { stepId: 'plan' },
    });
    expect((await reopened.list()).map((s) => s.runId)).toEqual(['r1']);
  });

  it('rejects stored state that is not a run', async () => {
    const store = new FileWorkflowRunStore(dir);
    await expect(store.save({ runId: 'r1' } as unknown as WorkflowRunState)).rejects.toThrow();
  });
});
