import { PassThrough } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';
import { stripVTControlCharacters } from 'node:util';

import type { ProviderUsageWindow } from '../../core/agent/provider.js';
import type { ProcessRunner } from '../../infrastructure/process/process-runner.js';

const COMMAND = '/usage';
const TIMEOUT_MS = 12_000;
const MAX_CAPTURE = 50_000;
const MODEL_NAMES = new Map([
  ['sonnetonly', 'Sonnet'],
  ['opusonly', 'Opus'],
  ['haikuonly', 'Haiku'],
  ['fableonly', 'Fable'],
]);

function resetLabel(line: string): string | undefined {
  const match =
    /^resets\s*(?:(\w{3})\s*(\d{1,2})\s*at\s*)?(\d{1,2}(?::\d{2})?\s*(?:am|pm)?)(?:\s*\(([\w/+:-]+)\))?/i.exec(
      line,
    );
  if (!match?.[3]) return undefined;
  const date = match[1] && match[2] ? `${match[1]} ${match[2]}, ` : '';
  const zone = match[4] ? ` (${match[4]})` : '';
  return `${date}${match[3].trim()}${zone}`;
}

/** Extracts only account usage percentages and reset labels from the terminal screen. */
export function parseClaudeUsageWindows(screen: string): ProviderUsageWindow[] {
  const windows = new Map<string, ProviderUsageWindow>();
  let heading: Pick<ProviderUsageWindow, 'bucket' | 'windowMinutes'> | undefined;
  let key: string | undefined;
  for (const raw of stripVTControlCharacters(screen).split(/[\r\n]+/)) {
    const line = raw.trim();
    const label = /^current\s*(session|week)(?:\s*\(([^)]+)\))?$/i.exec(line);
    if (label) {
      const qualifier = (label[2] ?? '').replaceAll(/\s/g, '').toLowerCase();
      const bucket =
        qualifier === '' || qualifier === 'allmodels' ? 'claude-code' : MODEL_NAMES.get(qualifier);
      heading = bucket
        ? { bucket, windowMinutes: label[1]?.toLowerCase() === 'session' ? 300 : 10_080 }
        : undefined;
      key = undefined;
    } else if (heading) {
      const percentage = /(?<![\d.])(\d{1,3}(?:\.\d+)?)\s*%\s*used\s*$/i.exec(line)?.[1];
      if (percentage !== undefined && Number(percentage) <= 100) {
        key = `${heading.bucket}:${String(heading.windowMinutes)}`;
        windows.set(key, {
          ...heading,
          remainingPercent: 100 - Number(percentage),
          resetsAt: null,
        });
        heading = undefined;
      } else if (/what.s\s*contributing|usage\s*credits/i.test(line)) {
        heading = undefined;
        key = undefined;
      }
    } else if (key) {
      const label = resetLabel(line);
      const window = windows.get(key);
      if (label && window) windows.set(key, { ...window, resetLabel: label });
    }
  }
  return [...windows.values()];
}

// A pty exposes the built-in CLI screen while the port continues to capture plain newline-delimited frames.
const PTY_BRIDGE = `
import base64
import fcntl
import os
import pty
import select
import signal
import struct
import sys
import termios
import time

def stop(*_):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, stop)
signal.signal(signal.SIGINT, stop)
pid, fd = pty.fork()
if pid == 0:
    os.execvp(sys.argv[1], sys.argv[1:])

def kill_child(sig):
    try:
        os.killpg(pid, sig)
    except ProcessLookupError:
        pass

def reap_child():
    deadline = time.monotonic() + 0.5
    while time.monotonic() < deadline:
        if os.waitpid(pid, os.WNOHANG)[0]:
            return
        time.sleep(0.025)
    kill_child(signal.SIGKILL)
    os.waitpid(pid, 0)

try:
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 42, 105, 0, 0))
    while True:
        ready, _, _ = select.select([0, fd], [], [])
        if 0 in ready:
            data = os.read(0, 4096)
            if not data:
                break
            os.write(fd, data)
        if fd in ready:
            try:
                data = os.read(fd, 16384)
            except OSError:
                break
            if not data:
                break
            print(base64.b64encode(data).decode('ascii'), flush=True)
finally:
    signal.signal(signal.SIGTERM, signal.SIG_IGN)
    signal.signal(signal.SIGINT, signal.SIG_IGN)
    kill_child(signal.SIGTERM)
    os.close(fd)
    reap_child()
`;

/** Reads the built-in /usage panel without submitting an agent prompt. */
export async function readClaudeUsageLimits(
  runner: ProcessRunner,
  executable: string,
  signal?: AbortSignal,
): Promise<readonly ProviderUsageWindow[]> {
  if (process.platform !== 'darwin' && process.platform !== 'linux') return [];
  const input = new PassThrough();
  const decoder = new StringDecoder('utf8');
  let output = '';
  let windows: ProviderUsageWindow[] = [];
  let phase: 'startup' | 'menu' | 'usage' = 'startup';
  let settle: ReturnType<typeof setTimeout> | undefined;
  const finish = () => {
    input.end();
  };
  try {
    await runner.run({
      command: 'python3',
      args: [
        '-u',
        '-c',
        PTY_BRIDGE,
        executable,
        '--safe-mode',
        '--strict-mcp-config',
        '--no-chrome',
        '--permission-mode',
        'plan',
        '--tools',
        '',
        '--settings',
        JSON.stringify({ disableAllHooks: true, tui: 'default' }),
      ],
      cwd: process.cwd(),
      env: { TERM: 'xterm-256color', COLUMNS: '100', LINES: '42' },
      input,
      timeoutMs: TIMEOUT_MS,
      ...(signal && { signal }),
      onStdoutLine: (line) => {
        if (input.writableEnded) return;
        output = (output + decoder.write(Buffer.from(line, 'base64'))).slice(-MAX_CAPTURE);
        const plain = stripVTControlCharacters(output);
        if (phase === 'startup' && /❯\s*(?:Try\b|$)/m.test(plain)) {
          phase = 'menu';
          output = '';
          input.write(COMMAND);
        } else if (phase === 'menu' && /\/usage\s+show\s*session\s*cost/i.test(plain)) {
          // Confirm this CLI recognized the built-in slash command before pressing Enter.
          phase = 'usage';
          output = '';
          input.write('\r');
        } else if (phase === 'usage') {
          const measured = parseClaudeUsageWindows(output);
          if (measured.length > 0) {
            windows = measured;
            settle ??= setTimeout(finish, 900);
          }
        }
      },
    });
    return windows;
  } finally {
    clearTimeout(settle);
    input.destroy();
  }
}
