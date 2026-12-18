import path from 'node:path';

import { nodeFileSystem, writeFileAtomic, type AtomicFileSystem } from './atomic-file.js';
import { assertRecordId } from './record-store.js';

/**
 * Cancellation requests for runs executing in another process. The process
 * running a run polls `isRequested` and aborts it (the same path as Ctrl-C:
 * agents and commands are stopped, the workspace is preserved).
 */
export interface CancellationRequests {
  request(runId: string, reason?: string): Promise<void>;
  isRequested(runId: string): Promise<boolean>;
  clear(runId: string): Promise<void>;
}

/** One small file per request (`<runId>.cancel`). */
export class FileCancellationRequests implements CancellationRequests {
  readonly #fs: AtomicFileSystem;
  constructor(
    readonly directory: string,
    options: { fs?: AtomicFileSystem } = {},
  ) {
    this.#fs = options.fs ?? nodeFileSystem;
  }

  async request(runId: string, reason = 'canceled by request'): Promise<void> {
    assertRecordId(runId);
    await writeFileAtomic(
      this.#file(runId),
      JSON.stringify({ reason, at: new Date().toISOString(), pid: process.pid }),
      { fs: this.#fs },
    );
  }

  async isRequested(runId: string): Promise<boolean> {
    assertRecordId(runId);
    try {
      await this.#fs.stat(this.#file(runId));
      return true;
    } catch {
      return false;
    }
  }

  async clear(runId: string): Promise<void> {
    assertRecordId(runId);
    await this.#fs.unlink(this.#file(runId)).catch(() => undefined);
  }

  #file(runId: string): string {
    return path.join(this.directory, `${runId}.cancel`);
  }
}

export class InMemoryCancellationRequests implements CancellationRequests {
  readonly #requested = new Set<string>();
  request(runId: string): Promise<void> {
    this.#requested.add(runId);
    return Promise.resolve();
  }
  isRequested(runId: string): Promise<boolean> {
    return Promise.resolve(this.#requested.has(runId));
  }
  clear(runId: string): Promise<void> {
    this.#requested.delete(runId);
    return Promise.resolve();
  }
}
