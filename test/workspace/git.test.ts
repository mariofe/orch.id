import { describe, expect, it } from 'vitest';

import { findSubcommand, GitClient, splitNul } from '../../src/workspace/git.js';
import { parseNameStatus, parseNumstat } from '../../src/workspace/changes.js';
import { FakeProcessRunner } from '../helpers/fake-process-runner.js';

describe('GitClient', () => {
  it.each([
    [['push', 'origin', 'main']],
    [['stash']],
    [['-c', 'core.editor=x', 'stash', 'push']],
    [['-C', '/tmp', 'reset', '--hard']],
    [['clean', '-fdx']],
    [['checkout', '--', '.']],
    [['restore', '.']],
    [['--no-pager']],
  ])('refuses %j without spawning git', async (args) => {
    const runner = new FakeProcessRunner(() => ({}));
    await expect(new GitClient(runner).run(args, { cwd: '/' })).rejects.toMatchObject({
      code: 'GIT_FORBIDDEN',
    });
    expect(runner.requests).toHaveLength(0);
  });

  it('runs non-interactively with stable output settings', async () => {
    const runner = new FakeProcessRunner(() => ({ stdout: 'abc\n' }));
    const git = new GitClient(runner, { executable: '/usr/bin/git' });
    expect(await git.output(['rev-parse', 'HEAD'], '/repo')).toBe('abc');
    expect(runner.requests[0]).toMatchObject({
      command: '/usr/bin/git',
      args: ['-c', 'core.quotePath=false', '-c', 'color.ui=false', 'rev-parse', 'HEAD'],
      cwd: '/repo',
      env: { GIT_TERMINAL_PROMPT: '0', GIT_PAGER: 'cat', LC_ALL: 'C' },
    });
  });

  it('throws GitError with redacted stderr on failure unless allowed', async () => {
    const runner = new FakeProcessRunner(() => ({
      exitCode: 128,
      stderr: 'fatal: auth failed for https://x:ghp_abcdefghijklmnopqrstuvwxyz0123456789@host\n',
    }));
    const git = new GitClient(runner);
    const error = await git.run(['fetch'], { cwd: '/' }).catch((e: unknown) => e);
    expect(error).toMatchObject({ code: 'GIT_FAILED', exitCode: 128 });
    expect((error as Error).message).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect((await git.run(['fetch'], { cwd: '/', allowFailure: true })).exitCode).toBe(128);
  });

  it('reports a missing git executable as GIT_UNAVAILABLE', async () => {
    const { ExecaProcessRunner } =
      await import('../../src/infrastructure/process/execa-process-runner.js');
    const git = new GitClient(new ExecaProcessRunner(), { executable: 'definitely-not-git-xyz' });
    await expect(git.run(['status'], { cwd: process.cwd() })).rejects.toMatchObject({
      code: 'GIT_UNAVAILABLE',
    });
  });

  it('finds the subcommand after global options', () => {
    expect(findSubcommand(['-c', 'a=b', '--no-pager', 'status'])).toBe('status');
    expect(findSubcommand(['-c', 'a=b'])).toBeUndefined();
  });
});

describe('git output parsers', () => {
  it('splits NUL-separated output', () => {
    expect(splitNul('a\0b c\0')).toEqual(['a', 'b c']);
    expect(splitNul('')).toEqual([]);
  });

  it('parses name-status with renames', () => {
    expect(parseNameStatus('M\0a.ts\0R087\0old name.ts\0new name.ts\0D\0gone.ts\0')).toEqual([
      { path: 'a.ts', status: 'modified' },
      { path: 'new name.ts', previousPath: 'old name.ts', status: 'renamed' },
      { path: 'gone.ts', status: 'deleted' },
    ]);
  });

  it('parses numstat with renames and binaries', () => {
    const parsed = parseNumstat('3\t1\ta.ts\0' + '0\t0\t\0old.ts\0new.ts\0' + '-\t-\timg.png\0');
    expect(Object.fromEntries(parsed)).toEqual({
      'a.ts': { additions: 3, deletions: 1, binary: false },
      'new.ts': { additions: 0, deletions: 0, binary: false },
      'img.png': { additions: null, deletions: null, binary: true },
    });
  });
});
