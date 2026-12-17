import { describe, expect, it } from 'vitest';

import {
  ExecaProcessRunner,
  ProcessSpawnError,
} from '../../src/infrastructure/process/execa-process-runner.js';

// Uses the current Node binary as the child process so the tests are
// portable across macOS, Linux and Windows.
const node = process.execPath;
const runner = new ExecaProcessRunner();

describe('ExecaProcessRunner', () => {
  it('captures stdout, stderr and exit code without throwing on failure', async () => {
    const result = await runner.run({
      command: node,
      args: ['-e', 'process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'],
      cwd: process.cwd(),
    });
    expect(result).toMatchObject({ exitCode: 3, stdout: 'out', stderr: 'err', timedOut: false });
  });

  it('passes stdin input and environment variables', async () => {
    const result = await runner.run({
      command: node,
      args: [
        '-e',
        'let d="";process.stdin.on("data",c=>d+=c).on("end",()=>process.stdout.write(d+process.env.HARNESS_TEST))',
      ],
      cwd: process.cwd(),
      input: 'in-',
      env: { HARNESS_TEST: 'env' },
    });
    expect(result.stdout).toBe('in-env');
  });

  it('streams stdout and stderr lines to callbacks while still buffering them', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const result = await runner.run({
      command: node,
      args: ['-e', 'process.stdout.write("a\\nb\\npartial"); process.stderr.write("e1\\n")'],
      cwd: process.cwd(),
      onStdoutLine: (l) => out.push(l),
      onStderrLine: (l) => err.push(l),
    });
    expect(out).toEqual(['a', 'b', 'partial']);
    expect(err).toEqual(['e1']);
    // execa re-joins transformed lines and may add a final newline.
    expect(result.stdout).toMatch(/^a\nb\npartial\n?$/);
  });

  it('survives a throwing line callback', async () => {
    const result = await runner.run({
      command: node,
      args: ['-e', 'console.log("x")'],
      cwd: process.cwd(),
      onStdoutLine: () => {
        throw new Error('listener bug');
      },
    });
    expect(result.exitCode).toBe(0);
  });

  it('reports timeouts', async () => {
    const result = await runner.run({
      command: node,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      cwd: process.cwd(),
      timeoutMs: 100,
    });
    expect(result.timedOut).toBe(true);
  });

  it('reports cancellation via AbortSignal', async () => {
    const controller = new AbortController();
    const pending = runner.run({
      command: node,
      args: ['-e', 'setTimeout(() => {}, 10_000)'],
      cwd: process.cwd(),
      signal: controller.signal,
    });
    setTimeout(() => {
      controller.abort();
    }, 50);
    expect((await pending).canceled).toBe(true);
  });

  it('throws ProcessSpawnError when the executable does not exist', async () => {
    await expect(
      runner.run({ command: 'definitely-not-a-real-binary-xyz', args: [], cwd: process.cwd() }),
    ).rejects.toThrow(ProcessSpawnError);
  });
});
