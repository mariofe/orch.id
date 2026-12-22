import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  listDirectory,
  resolveUserPath,
  searchRepositories,
} from '../../src/dashboard/directories.js';

let home = '';
beforeEach(async () => {
  home = await mkdtemp(path.join(os.tmpdir(), 'harness-dirs-'));
  // realpath: macOS temp dirs live behind /var → /private/var.
  home = await (await import('node:fs/promises')).realpath(home);
});
afterEach(async () => {
  await rm(home, { recursive: true, force: true });
});

async function repo(relative: string, gitFile = false): Promise<string> {
  const dir = path.join(home, relative);
  await mkdir(dir, { recursive: true });
  if (gitFile) await writeFile(path.join(dir, '.git'), 'gitdir: elsewhere\n');
  else await mkdir(path.join(dir, '.git'));
  return dir;
}

describe('resolveUserPath', () => {
  it('expands ~ and requires absolute paths', () => {
    expect(resolveUserPath('~', home)).toBe(home);
    expect(resolveUserPath('~/code/', home)).toBe(path.join(home, 'code'));
    expect(resolveUserPath(' /tmp/x/.. ', home)).toBe(path.resolve('/tmp'));
    expect(() => resolveUserPath('code', home)).toThrow(/absolute/);
    expect(() => resolveUserPath('~other/x', home)).toThrow(/absolute/);
  });
});

describe('listDirectory', () => {
  it('lists visible folders only and marks repositories', async () => {
    await repo('code/app');
    await mkdir(path.join(home, 'code', 'notes'));
    await mkdir(path.join(home, 'code', '.cache'));
    await writeFile(path.join(home, 'code', 'readme.txt'), 'x');
    await symlink(path.join(home, 'code', 'app'), path.join(home, 'code', 'linked'));
    await symlink(path.join(home, 'missing'), path.join(home, 'code', 'broken'));
    const listing = await listDirectory('~/code', home);
    expect(listing).toMatchObject({
      path: path.join(home, 'code'),
      parent: home,
      home,
      repository: false,
      truncated: false,
    });
    expect(listing.entries.map((e) => [e.name, e.repository])).toEqual([
      ['app', true],
      ['linked', true],
      ['notes', false],
    ]);
    expect((await listDirectory(path.join(home, 'code', 'app'), home)).repository).toBe(true);
    expect((await listDirectory('/', home)).parent).toBeNull();
  });

  it('reports missing paths and files clearly', async () => {
    await writeFile(path.join(home, 'file'), 'x');
    await expect(listDirectory('~/nope', home)).rejects.toMatchObject({ status: 404 });
    await expect(listDirectory('~/file', home)).rejects.toMatchObject({ status: 400 });
    await expect(listDirectory('relative', home)).rejects.toMatchObject({ status: 400 });
  });
});

describe('searchRepositories', () => {
  it('finds repositories by folder name, best matches first', async () => {
    await repo('work/harness');
    await repo('WebstormProjects/coding-agent-harness');
    await repo('a/b/c/harness-old', true);
    await repo('other/unrelated');
    const { results, truncated } = await searchRepositories('harness', [home]);
    expect(results.map((r) => path.relative(home, r.path))).toEqual([
      path.join('work', 'harness'),
      path.join('a', 'b', 'c', 'harness-old'),
      path.join('WebstormProjects', 'coding-agent-harness'),
    ]);
    expect(truncated).toBe(false);
    // Separators and case don't matter; loose matches come last.
    expect((await searchRepositories('Coding Agent', [home])).results).toHaveLength(1);
    expect((await searchRepositories('cah', [home])).results.map((r) => r.name)).toEqual([
      'coding-agent-harness',
    ]);
    expect((await searchRepositories('  ', [home])).results).toEqual([]);
  });

  it('skips hidden, dependency and system folders, links and repository insides', async () => {
    await repo('.config/app-hidden');
    await repo('node_modules/app-dep');
    await repo('Library/app-lib');
    await repo('code/app-main');
    await repo('code/app-main/packages/app-nested');
    await mkdir(path.join(home, 'elsewhere'));
    await repo('elsewhere/app-linked');
    await symlink(path.join(home, 'elsewhere'), path.join(home, 'code', 'link'));
    const { results } = await searchRepositories('app', [path.join(home)]);
    expect(results.map((r) => path.relative(home, r.path))).toEqual([
      path.join('code', 'app-main'),
      path.join('elsewhere', 'app-linked'),
    ]);
  });

  it('stops at its limits and says so', async () => {
    for (let i = 0; i < 6; i++) await repo(`code/app-${String(i)}`);
    await repo('deep/1/2/3/app-deep');
    const limited = await searchRepositories('app', [home], { limits: { maxResults: 2 } });
    expect(limited).toMatchObject({ truncated: true });
    expect(limited.results).toHaveLength(2);
    const shallow = await searchRepositories('deep', [home], { limits: { maxDepth: 3 } });
    expect(shallow.results).toEqual([]);
    let clock = 0;
    const timed = await searchRepositories('app', [home], {
      limits: { timeMs: 10 },
      now: () => (clock += 20),
    });
    expect(timed.truncated).toBe(true);
    const aborted = await searchRepositories('app', [home], { signal: AbortSignal.abort() });
    expect(aborted).toMatchObject({ truncated: true, results: [] });
  });
});
