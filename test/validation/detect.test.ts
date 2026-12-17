import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { detectProject } from '../../src/validation/detect.js';

const dirs: string[] = [];
afterAll(async () => {
  await Promise.all(dirs.map((d) => rm(d, { recursive: true, force: true })));
});

async function project(files: Record<string, string>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-detect-'));
  dirs.push(dir);
  for (const [file, content] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, file)), { recursive: true });
    await writeFile(path.join(dir, file), content);
  }
  return dir;
}

const pkg = (scripts: Record<string, string>, extra: object = {}) =>
  JSON.stringify({ name: 'x', scripts, ...extra });

describe('detectProject', () => {
  it('suggests npm scripts by kind', async () => {
    const dir = await project({
      'package.json': pkg({
        typecheck: 'tsc --noEmit',
        lint: 'eslint .',
        test: 'vitest run',
        'test:integration': 'vitest run -c int.config.ts',
        build: 'tsc -p build.json',
      }),
      'package-lock.json': '{}',
    });
    const detection = await detectProject(dir);
    expect(detection.ecosystems).toEqual(['node']);
    expect(detection.packageManager).toEqual({ name: 'npm', source: 'lockfile' });
    expect(detection.suggestions.map((s) => [s.kind, s.run.join(' ')])).toEqual([
      ['typecheck', 'npm run typecheck'],
      ['lint', 'npm run lint'],
      ['unit-test', 'npm run test'],
      ['integration-test', 'npm run test:integration'],
      ['build', 'npm run build'],
    ]);
  });

  it.each([
    ['pnpm-lock.yaml', 'pnpm'],
    ['yarn.lock', 'yarn'],
    ['bun.lockb', 'bun'],
  ])('detects %s → %s', async (lockfile, pm) => {
    const dir = await project({ 'package.json': pkg({ test: 'jest' }), [lockfile]: '' });
    const detection = await detectProject(dir);
    expect(detection.packageManager).toMatchObject({ name: pm, source: 'lockfile' });
    expect(detection.suggestions[0]?.run).toEqual([pm, 'run', 'test']);
  });

  it('prefers the packageManager field and notes conflicting lockfiles', async () => {
    const dir = await project({
      'package.json': pkg({}, { packageManager: 'pnpm@9.1.0' }),
      'package-lock.json': '{}',
      'yarn.lock': '',
    });
    expect((await detectProject(dir)).packageManager).toEqual({
      name: 'pnpm',
      source: 'packageManager-field',
      note: 'Several lockfiles found: yarn.lock, package-lock.json',
    });
  });

  it('falls back to local tsc/eslint binaries without downloading, and skips npm placeholder tests', async () => {
    const dir = await project({
      'package.json': pkg({ test: 'echo "Error: no test specified" && exit 1' }),
      'tsconfig.json': '{}',
      'eslint.config.js': 'export default []',
    });
    const detection = await detectProject(dir);
    expect(detection.packageManager).toEqual({ name: 'npm', source: 'default' });
    expect(detection.suggestions.map((s) => s.run.join(' '))).toEqual([
      'npm exec --no -- tsc --noEmit',
      'npm exec --no -- eslint .',
    ]);
  });

  it('suggests commands for Rust and Go, and nothing for unknown projects', async () => {
    const rust = await detectProject(await project({ 'Cargo.toml': '' }));
    expect(rust.suggestions.map((s) => s.id)).toEqual([
      'cargo-check',
      'cargo-clippy',
      'cargo-test',
      'cargo-build',
    ]);
    const go = await detectProject(await project({ 'go.mod': '' }));
    expect(go.suggestions.map((s) => s.run.join(' '))).toContain('go test ./...');
    const empty = await detectProject(await project({ 'README.md': '' }));
    expect(empty).toMatchObject({ ecosystems: [], suggestions: [] });
  });

  it('tolerates an unparseable package.json', async () => {
    const dir = await project({ 'package.json': '{ nope', 'yarn.lock': '' });
    expect(await detectProject(dir)).toMatchObject({
      packageManager: { name: 'yarn' },
      suggestions: [],
    });
  });
});
