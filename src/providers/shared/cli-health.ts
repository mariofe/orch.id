import type { ProcessRunner } from '../../infrastructure/process/process-runner.js';
import { ProcessSpawnError } from '../../infrastructure/process/execa-process-runner.js';

const HEALTH_TIMEOUT_MS = 20_000;

export type QuickRunResult =
  | { readonly kind: 'missing' }
  | {
      readonly kind: 'ran';
      readonly exitCode: number | undefined;
      readonly stdout: string;
      readonly stderr: string;
      readonly timedOut: boolean;
    };

/** Runs a short, non-agent CLI command (version, help, auth status). */
export async function quickRun(
  runner: ProcessRunner,
  command: string,
  args: readonly string[],
  signal?: AbortSignal,
): Promise<QuickRunResult> {
  try {
    const result = await runner.run({
      command,
      args,
      cwd: process.cwd(),
      timeoutMs: HEALTH_TIMEOUT_MS,
      ...(signal && { signal }),
    });
    return {
      kind: 'ran',
      exitCode: result.exitCode,
      stdout: result.stdout,
      stderr: result.stderr,
      timedOut: result.timedOut,
    };
  } catch (error) {
    if (error instanceof ProcessSpawnError) return { kind: 'missing' };
    throw error;
  }
}

/** Extracts the first `x.y.z` version number. */
export function parseVersion(text: string): string | undefined {
  return /\b(\d+\.\d+\.\d+)\b/.exec(text)?.[1];
}

/** Returns the flags that do not appear in a `--help` text. */
export function missingFlags(helpText: string, flags: readonly string[]): string[] {
  return flags.filter(
    (flag) => !new RegExp(`(^|[\\s,])${escapeRegExp(flag)}(?=[\\s,=<\\[]|$)`, 'm').test(helpText),
  );
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
