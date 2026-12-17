import { execa } from 'execa';

import { HarnessError } from '../../core/errors.js';
import type { ProcessRequest, ProcessResult, ProcessRunner } from './process-runner.js';

export class ProcessSpawnError extends HarnessError {
  constructor(command: string, options?: ErrorOptions) {
    super('PROCESS_SPAWN_FAILED', `Failed to start process "${command}"`, options);
  }
}

/** An execa line transform that observes each line and passes it through unchanged. */
function lineTap(onLine: (line: string) => void) {
  return function* (line: string) {
    try {
      onLine(line);
    } catch {
      // A listener bug must not break output capture or kill the process.
    }
    yield line;
  };
}

/**
 * `ProcessRunner` backed by execa. Arguments are passed as an array and no
 * shell is used, which avoids quoting/injection issues and behaves the same
 * on macOS, Linux and Windows.
 */
export class ExecaProcessRunner implements ProcessRunner {
  async run(request: ProcessRequest): Promise<ProcessResult> {
    const result = await execa(request.command, [...request.args], {
      cwd: request.cwd,
      extendEnv: true,
      shell: false,
      reject: false,
      stripFinalNewline: false,
      windowsHide: true,
      forceKillAfterDelay: 5_000,
      ...(request.env && { env: request.env }),
      ...(request.timeoutMs !== undefined && { timeout: request.timeoutMs }),
      ...(request.signal && { cancelSignal: request.signal }),
      ...(request.input === undefined ? { stdin: 'ignore' as const } : { input: request.input }),
      ...(request.onStdoutLine && { stdout: [lineTap(request.onStdoutLine)] }),
      ...(request.onStderrLine && { stderr: [lineTap(request.onStderrLine)] }),
    });

    const spawnFailed =
      result.failed && result.exitCode === undefined && !result.timedOut && !result.isCanceled;
    if (spawnFailed && result.signal === undefined) {
      throw new ProcessSpawnError(request.command, { cause: result.cause ?? result });
    }

    return {
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
      canceled: result.isCanceled,
      durationMs: result.durationMs,
    };
  }
}
