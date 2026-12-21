import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll } from 'vitest';

import { ExecaProcessRunner } from '../../src/infrastructure/process/execa-process-runner.js';
import { GitClient } from '../../src/workspace/git.js';
import { WorkspaceManager, type WorkspaceManagerOptions } from '../../src/workspace/manager.js';

/**
 * Real-git test sandbox. Every test file using it gets a temp directory and a
 * Git environment isolated from the user's global/system config (no signing,
 * hooks, aliases or credential helpers leak in).
 */
export function useGitSandbox() {
  let base = '';
  let counter = 0;
  const saved: Record<string, string | undefined> = {};
  const isolatedEnv = (dir: string): Record<string, string> => ({
    GIT_CONFIG_GLOBAL: path.join(dir, 'gitconfig'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.invalid',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.invalid',
  });

  beforeAll(async () => {
    base = await realpath(await mkdtemp(path.join(os.tmpdir(), 'harness-git-')));
    await writeFile(path.join(base, 'gitconfig'), '[init]\n\tdefaultBranch = main\n');
    for (const [key, value] of Object.entries(isolatedEnv(base))) {
      saved[key] = process.env[key];
      process.env[key] = value;
    }
  });

  afterAll(async () => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) Reflect.deleteProperty(process.env, key);
      else process.env[key] = value;
    }
    await rm(base, { recursive: true, force: true });
  });

  const git = new GitClient(new ExecaProcessRunner());

  /** A fresh repository with one commit (README.md, src/app.ts). */
  async function createRepo() {
    counter += 1;
    const dir = path.join(base, `case-${String(counter)}`);
    const root = path.join(dir, 'repo');
    await mkdir(root, { recursive: true });
    const sh = (args: string[], cwd = root) => git.output(args, cwd);
    await sh(['init', '--quiet', '-b', 'main']);
    await sh(['config', 'commit.gpgsign', 'false']);
    await sh(['config', 'core.hooksPath', path.join(dir, 'no-hooks')]);
    await writeFile(path.join(root, 'README.md'), '# demo\n');
    await mkdir(path.join(root, 'src'));
    await writeFile(path.join(root, 'src', 'app.ts'), 'export const a = 1;\nexport const b = 2;\n');
    await sh(['add', '.']);
    await sh(['commit', '--quiet', '-m', 'initial']);

    const write = (file: string, content: string | Buffer, cwd = root) =>
      mkdir(path.dirname(path.join(cwd, file)), { recursive: true }).then(() =>
        writeFile(path.join(cwd, file), content),
      );
    const read = (file: string, cwd = root) => readFile(path.join(cwd, file), 'utf8');
    const commitAll = async (message: string, cwd = root) => {
      await sh(['add', '--all'], cwd);
      await sh(['commit', '--quiet', '-m', message], cwd);
      return sh(['rev-parse', 'HEAD'], cwd);
    };
    // Most tests name branches by task id; the descriptive default has its own tests.
    const manager = (options: Partial<WorkspaceManagerOptions> = {}) =>
      new WorkspaceManager({
        git,
        root: path.join(dir, 'worktrees'),
        branchPrefix: 'harness/',
        ...options,
      });

    return { dir, root, git, sh, write, read, commitAll, manager };
  }

  return { git, createRepo };
}

export type TestRepo = Awaited<ReturnType<ReturnType<typeof useGitSandbox>['createRepo']>>;
