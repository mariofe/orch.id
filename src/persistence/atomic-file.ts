import { randomUUID } from 'node:crypto';
import * as nodeFs from 'node:fs/promises';
import path from 'node:path';

/**
 * The file operations atomic writes use. Injectable so tests can simulate a
 * crash at any point (e.g. after the temp file is written, before rename).
 */
export interface AtomicFileSystem {
  open: typeof nodeFs.open;
  rename: typeof nodeFs.rename;
  unlink: typeof nodeFs.unlink;
  mkdir: typeof nodeFs.mkdir;
  readFile: typeof nodeFs.readFile;
  readdir: typeof nodeFs.readdir;
  stat: typeof nodeFs.stat;
}

export const nodeFileSystem: AtomicFileSystem = {
  open: nodeFs.open,
  rename: nodeFs.rename,
  unlink: nodeFs.unlink,
  mkdir: nodeFs.mkdir,
  readFile: nodeFs.readFile,
  readdir: nodeFs.readdir,
  stat: nodeFs.stat,
};

const TEMP_SUFFIX = '.tmp';

/**
 * Replaces `file` with `content` atomically: the content is written to a
 * temp file in the same directory, flushed to disk (fsync), and renamed over
 * the target, then the directory is flushed. A reader sees either the old or
 * the new content, never a partial file. A crash leaves at most a stray temp
 * file, which `removeStaleTempFiles` cleans up.
 */
export async function writeFileAtomic(
  file: string,
  content: string,
  options: { fs?: AtomicFileSystem; mode?: number } = {},
): Promise<void> {
  const fs = options.fs ?? nodeFileSystem;
  const dir = path.dirname(file);
  await fs.mkdir(dir, { recursive: true });
  const temp = `${file}.${String(process.pid)}.${randomUUID().slice(0, 8)}${TEMP_SUFFIX}`;
  let handle: nodeFs.FileHandle | undefined;
  try {
    handle = await fs.open(temp, 'wx', options.mode ?? 0o600);
    await handle.writeFile(content, 'utf8');
    await handle.sync();
    await handle.close();
    handle = undefined;
    await fs.rename(temp, file);
  } catch (error) {
    await handle?.close().catch(() => undefined);
    await fs.unlink(temp).catch(() => undefined);
    throw error;
  }
  await syncDirectory(fs, dir);
}

/** Flushes a directory entry change (rename) to disk where the platform allows it. */
async function syncDirectory(fs: AtomicFileSystem, dir: string): Promise<void> {
  let handle: nodeFs.FileHandle | undefined;
  try {
    handle = await fs.open(dir, 'r');
    await handle.sync();
  } catch {
    // Windows cannot open or fsync directories; rename is still atomic there.
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/**
 * Removes temp files left by interrupted writes: those older than `maxAgeMs`,
 * or written by a process that no longer exists. Returns the removed names.
 */
export async function removeStaleTempFiles(
  dir: string,
  options: {
    fs?: AtomicFileSystem;
    maxAgeMs?: number;
    isAlive?: (pid: number) => boolean;
    now?: () => number;
  } = {},
): Promise<string[]> {
  const fs = options.fs ?? nodeFileSystem;
  const isAlive = options.isAlive ?? isProcessAlive;
  const now = (options.now ?? Date.now)();
  let names: string[];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const name of names) {
    const match = /\.(\d+)\.[0-9a-f]{8}\.tmp$/.exec(name);
    if (!match) continue;
    const full = path.join(dir, name);
    try {
      const info = await fs.stat(full);
      const stale = now - info.mtimeMs > (options.maxAgeMs ?? 60_000) || !isAlive(Number(match[1]));
      if (!stale) continue;
      await fs.unlink(full);
      removed.push(name);
    } catch {
      // Gone already, or not ours to remove.
    }
  }
  return removed;
}

/** Whether a local process id is running (signal 0 checks without signalling). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM: it exists but belongs to someone else.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
