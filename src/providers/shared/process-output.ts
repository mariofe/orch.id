import type { ProcessOutputCapture } from '../../core/agent/response.js';
import { redactSecrets } from '../../core/redact.js';

export const DEFAULT_CAPTURE_LIMIT = 256 * 1024;

/** Redacted, size-bounded copy of a process's output (keeps the most recent part). */
export function captureProcessOutput(
  stdout: string,
  stderr: string,
  limit = DEFAULT_CAPTURE_LIMIT,
): ProcessOutputCapture {
  const out = tail(stdout, limit);
  const err = tail(stderr, limit);
  return {
    stdout: redactSecrets(out.text),
    stderr: redactSecrets(err.text),
    truncated: out.truncated || err.truncated,
  };
}

function tail(text: string, limit: number): { text: string; truncated: boolean } {
  if (text.length <= limit) return { text, truncated: false };
  return { text: text.slice(text.length - limit), truncated: true };
}

/** First non-empty, non-noise line of stderr, redacted, for error messages. */
export function summarizeStderr(stderr: string, maxLength = 500): string {
  const lines = stderr
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  const meaningful = lines.find((l) => /error/i.test(l)) ?? lines[0] ?? '';
  return redactSecrets(meaningful).slice(0, maxLength);
}
