import type { Readable } from 'node:stream';

/**
 * Port for running external processes. Provider adapters depend on this
 * interface, never on execa directly, so they can be unit-tested with a fake.
 */
export interface ProcessRequest {
  /** Executable name or path. Never a shell string. */
  readonly command: string;
  readonly args: readonly string[];
  readonly cwd: string;
  /** Extra environment variables, merged over the parent environment. */
  readonly env?: Readonly<Record<string, string>>;
  /** Text or a stream written to stdin. Stdin is closed immediately when omitted. */
  readonly input?: string | Readable;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Called for each stdout line as it arrives (without the newline). */
  readonly onStdoutLine?: (line: string) => void;
  /** Called for each stderr line as it arrives (without the newline). */
  readonly onStderrLine?: (line: string) => void;
}

export interface ProcessResult {
  /** Undefined when the process was killed by a signal. */
  readonly exitCode: number | undefined;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly canceled: boolean;
  readonly durationMs: number;
}

/**
 * Runs a process to completion. A non-zero exit code is NOT an error at this
 * layer: it is returned in the result for the caller to interpret. Only
 * failures to start the process (e.g. executable not found) reject.
 */
export interface ProcessRunner {
  run(request: ProcessRequest): Promise<ProcessResult>;
}
