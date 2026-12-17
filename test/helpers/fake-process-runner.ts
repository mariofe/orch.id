import { readFileSync } from 'node:fs';

import { ProcessSpawnError } from '../../src/infrastructure/process/execa-process-runner.js';
import type {
  ProcessRequest,
  ProcessResult,
  ProcessRunner,
} from '../../src/infrastructure/process/process-runner.js';

/** Scripted outcome of one fake process run. */
export interface FakeProcess {
  readonly stdout?: string;
  readonly stderr?: string;
  /** Default 0. */
  readonly exitCode?: number | undefined;
  /** Simulate the executable not existing. */
  readonly spawnError?: boolean;
  /** Keep "running" this long; honours the request's AbortSignal. */
  readonly delayMs?: number;
  /** Runs while the fake process is "running" (e.g. to inspect temp files). */
  readonly during?: (request: ProcessRequest) => void;
}

export type FakeHandler = (request: ProcessRequest) => FakeProcess;

/**
 * In-memory `ProcessRunner` for adapter tests. Streams stdout/stderr lines to
 * the request's callbacks like the real runner, and records every request.
 */
export class FakeProcessRunner implements ProcessRunner {
  readonly requests: ProcessRequest[] = [];

  constructor(private readonly handler: FakeHandler) {}

  get last(): ProcessRequest {
    const request = this.requests.at(-1);
    if (!request) throw new Error('FakeProcessRunner was not called');
    return request;
  }

  async run(request: ProcessRequest): Promise<ProcessResult> {
    this.requests.push(request);
    const script = this.handler(request);
    if (script.spawnError) throw new ProcessSpawnError(request.command);

    script.during?.(request);
    const stdout = script.stdout ?? '';
    const stderr = script.stderr ?? '';
    for (const line of splitLines(stdout)) request.onStdoutLine?.(line);
    for (const line of splitLines(stderr)) request.onStderrLine?.(line);

    let canceled = false;
    if (script.delayMs !== undefined) {
      canceled = await wait(script.delayMs, request.signal);
    }
    return {
      exitCode: canceled ? undefined : 'exitCode' in script ? script.exitCode : 0,
      stdout,
      stderr,
      timedOut: false,
      canceled,
      durationMs: 7,
    };
  }
}

/** Resolves true if aborted before `ms` elapsed. */
function wait(ms: number, signal: AbortSignal | undefined): Promise<boolean> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => {
      resolve(false);
    }, ms);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(timer);
        resolve(true);
      },
      { once: true },
    );
  });
}

function splitLines(text: string): string[] {
  return text.split(/\r?\n/).filter((line) => line.length > 0);
}

export function fixture(name: string): string {
  return readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8');
}
