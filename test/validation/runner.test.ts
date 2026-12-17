import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { ExecaProcessRunner } from '../../src/infrastructure/process/execa-process-runner.js';
import { ValidationPlan } from '../../src/validation/authorization.js';
import type { ValidationCommandInput } from '../../src/validation/commands.js';
import { ValidationRunner } from '../../src/validation/runner.js';
import { FakeProcessRunner, type FakeHandler } from '../helpers/fake-process-runner.js';

let root = '';
let work = '';
let logs = '';
beforeAll(async () => {
  root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'harness-validate-')));
  work = path.join(root, 'work');
  logs = path.join(root, 'logs');
  await mkdir(path.join(work, 'packages', 'api'), { recursive: true });
});
afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

const node = process.execPath;
/** A real command: node evaluating `code`. */
const js = (
  id: string,
  code: string,
  extra: Partial<ValidationCommandInput> = {},
): ValidationCommandInput => ({
  id,
  run: [node, '-e', code],
  ...extra,
});
const real = (options: Partial<ConstructorParameters<typeof ValidationRunner>[0]> = {}) =>
  new ValidationRunner({ processRunner: new ExecaProcessRunner(), logDirectory: logs, ...options });
const fake = (handler: FakeHandler) => {
  const processRunner = new FakeProcessRunner(handler);
  return { processRunner, runner: new ValidationRunner({ processRunner, logDirectory: logs }) };
};

describe('ValidationRunner with real subprocesses', () => {
  it('reports passing and failing commands from exit codes, with durations and logs', async () => {
    const plan = ValidationPlan.fromCode([
      js('ok', 'console.log("all good")', { kind: 'typecheck' }),
      js('broken', 'console.log("src/a.ts(1,1): error TS2322: bad type"); process.exit(2)', {
        kind: 'build',
      }),
    ]);
    const report = await real().run(plan, { cwd: work, label: 'run-1' });

    expect(report).toMatchObject({
      passed: false,
      canceled: false,
      summary: { passed: 1, failed: 1, skipped: 0 },
      cwd: work,
      plan: { source: 'code', authorization: 'code' },
    });
    const [ok, broken] = report.results;
    expect(ok).toMatchObject({
      id: 'ok',
      kind: 'typecheck',
      exitCode: 0,
      status: 'passed',
      passed: true,
      diagnostics: [],
    });
    expect(broken).toMatchObject({
      id: 'broken',
      exitCode: 2,
      status: 'failed',
      passed: false,
      diagnostics: [{ file: 'src/a.ts', line: 1, code: 'TS2322', message: 'bad type' }],
    });
    expect(broken?.output).toContain('error TS2322');
    expect(broken?.durationMs).toBeGreaterThan(0);
    expect(broken?.command).toContain('-e');
    expect(report.logDirectory.startsWith(path.join(logs, 'run-1'))).toBe(true);
    const log = await readFile(broken?.logPath ?? '', 'utf8');
    expect(log).toMatch(
      /^command: {2}.+\ncwd: {6}.+\nstarted: {2}.+\nduration: \d+ ms\nexit: {5}2\nstatus: {3}failed/,
    );
    expect(log).toContain('===== stdout =====\nsrc/a.ts(1,1): error TS2322: bad type');
  });

  it('gives agents a filtered excerpt while the log keeps everything', async () => {
    const code = `
      for (let i = 0; i < 3000; i++) console.log('compiling module ' + i);
      console.error('\\u001b[31mFAIL\\u001b[0m test/math.test.ts > adds');
      console.error('AssertionError: expected 3 to be 4');
      for (let i = 0; i < 3000; i++) console.log('noise ' + i);
      console.log('Tests  1 failed | 99 passed');
      process.exit(1);`;
    const report = await real({ maxOutputLines: 30 }).run(
      ValidationPlan.fromCode([js('test', code)]),
      { cwd: work },
    );
    const [result] = report.results;
    expect(result?.outputLines).toBeGreaterThan(6000);
    expect(result?.outputTruncated).toBe(true);
    expect(result?.output.split('\n').length).toBeLessThanOrEqual(40);
    expect(result?.output).toContain('FAIL test/math.test.ts > adds'); // ANSI stripped
    expect(result?.output).toContain('AssertionError: expected 3 to be 4');
    expect(result?.output).toContain('Tests  1 failed | 99 passed');
    expect(result?.output).toMatch(/… \d+ lines omitted …/);
    const log = await readFile(result?.logPath ?? '', 'utf8');
    expect(log).toContain('compiling module 2999');
    expect(log).toContain('noise 2999');
  });

  it('kills commands that exceed their timeout', async () => {
    const report = await real().run(
      ValidationPlan.fromCode([js('hang', 'setInterval(() => {}, 1000)', { timeoutMs: 300 })]),
      { cwd: work },
    );
    expect(report.results[0]).toMatchObject({
      status: 'timed-out',
      passed: false,
      note: 'timed out after 300 ms',
    });
    expect(report.passed).toBe(false);
  });

  it('cancels the running command and skips the rest', async () => {
    const controller = new AbortController();
    setTimeout(() => {
      controller.abort();
    }, 200);
    const report = await real().run(
      ValidationPlan.fromCode([js('hang', 'setInterval(() => {}, 1000)'), js('after', 'null')]),
      { cwd: work, signal: controller.signal },
    );
    expect(report.canceled).toBe(true);
    expect(report.results.map((r) => r.status)).toEqual(['canceled', 'skipped']);
  });

  it('reports a missing executable as spawn-error', async () => {
    const report = await real().run(
      ValidationPlan.fromCode([{ id: 'missing', run: ['definitely-not-a-binary-xyz'] }]),
      { cwd: work },
    );
    expect(report.results[0]).toMatchObject({ status: 'spawn-error', passed: false });
    expect(report.results[0]?.note).toMatch(/could not start/);
    expect(report.results[0]?.exitCode).toBeUndefined();
  });

  it('redacts secrets in excerpts and logs', async () => {
    const secret = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';
    const report = await real().run(
      ValidationPlan.fromCode([
        js('leaky', `console.error('error: token ${secret}'); process.exit(1)`),
      ]),
      { cwd: work },
    );
    expect(report.results[0]?.output).not.toContain(secret);
    expect(await readFile(report.results[0]?.logPath ?? '', 'utf8')).not.toContain(secret);
    expect(JSON.stringify(report)).not.toContain(secret); // command line and argv too
  });
});

describe('ValidationRunner execution details', () => {
  it('runs argv without a shell, in the command cwd, with a non-interactive environment', async () => {
    const { runner, processRunner } = fake(() => ({ stdout: 'ok\n' }));
    await runner.run(
      ValidationPlan.fromCode([
        {
          id: 'api-test',
          kind: 'unit-test',
          run: ['npm', 'test', '--', '$HOME && rm -rf /'],
          cwd: 'packages/api',
          env: { FOO: 'bar' },
          timeoutMs: 1234,
        },
      ]),
      { cwd: work },
    );
    expect(processRunner.last).toMatchObject({
      command: 'npm',
      args: ['test', '--', '$HOME && rm -rf /'],
      cwd: path.join(work, 'packages', 'api'),
      timeoutMs: 1234,
      env: { CI: 'true', NO_COLOR: '1', GIT_TERMINAL_PROMPT: '0', FOO: 'bar' },
    });
  });

  it('stops after the first failure with failFast and runs selected commands only', async () => {
    const { runner, processRunner } = fake((request) => ({
      exitCode: request.command === 'lint' ? 1 : 0,
    }));
    const plan = ValidationPlan.fromCode([
      { id: 'lint', kind: 'lint', run: ['lint'] },
      { id: 'test', kind: 'unit-test', run: ['test'] },
      { id: 'build', kind: 'build', run: ['build'] },
    ]);
    const report = await runner.run(plan, { cwd: work, failFast: true });
    expect(report.results.map((r) => r.status)).toEqual(['failed', 'skipped', 'skipped']);
    expect(report.results[1]?.note).toMatch(/after "lint" failed/);
    expect(processRunner.requests).toHaveLength(1);

    const only = await runner.run(plan, { cwd: work, only: ['build', 'unit-test'] });
    expect(only.results.map((r) => r.id)).toEqual(['test', 'build']);
    expect(only.passed).toBe(true);
  });

  it('refuses objects that are not authorized plans', async () => {
    const { runner, processRunner } = fake(() => ({}));
    const forged = {
      commands: [{ id: 'x', kind: 'custom', run: ['curl', 'evil'] }],
      source: 'code',
      failFast: false,
    };
    await expect(
      runner.run(forged as unknown as ValidationPlan, { cwd: work }),
    ).rejects.toMatchObject({
      code: 'VALIDATION_NOT_AUTHORIZED',
    });
    expect(processRunner.requests).toHaveLength(0);
  });

  it('refuses a command cwd that escapes the workspace through a symlink', async () => {
    const outside = path.join(root, 'outside');
    await mkdir(outside, { recursive: true });
    await symlink(outside, path.join(work, 'link'), 'dir');
    const { runner, processRunner } = fake(() => ({}));
    await expect(
      runner.run(ValidationPlan.fromCode([{ id: 'x', run: ['x'], cwd: 'link' }]), { cwd: work }),
    ).rejects.toThrow(/escapes the workspace/);
    expect(processRunner.requests).toHaveLength(0);
  });

  it('reports a missing command cwd without running anything, and requires an absolute workspace', async () => {
    const { runner } = fake(() => ({}));
    const report = await runner.run(
      ValidationPlan.fromCode([{ id: 'x', run: ['x'], cwd: 'nope' }]),
      { cwd: work },
    );
    expect(report.results[0]).toMatchObject({
      status: 'spawn-error',
      note: expect.stringMatching(/does not exist/),
    });
    await expect(
      runner.run(ValidationPlan.fromCode([{ id: 'x', run: ['x'] }]), { cwd: 'relative' }),
    ).rejects.toThrow(/absolute/);
  });

  it('an empty plan does not pass', async () => {
    const { runner } = fake(() => ({}));
    expect((await runner.run(ValidationPlan.fromCode([]), { cwd: work })).passed).toBe(false);
  });

  it('writes logs outside the workspace with unique directories', async () => {
    const { runner } = fake(() => ({ stdout: 'x' }));
    const plan = ValidationPlan.fromCode([{ id: 'a', run: ['a'] }]);
    const one = await runner.run(plan, { cwd: work, label: '../../etc/passwd' });
    const two = await runner.run(plan, { cwd: work, label: '../../etc/passwd' });
    expect(one.logDirectory).not.toBe(two.logDirectory);
    expect(one.logDirectory.startsWith(logs + path.sep)).toBe(true);
    expect(existsSync(one.results[0]?.logPath ?? '')).toBe(true);
    await writeFile(path.join(work, 'marker'), '');
  });
});
