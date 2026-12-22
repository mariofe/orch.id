import { mkdtemp, rm } from 'node:fs/promises';
import { devNull, tmpdir } from 'node:os';
import path from 'node:path';

import { HarnessError } from '../core/errors.js';
import { redactSecrets } from '../core/redact.js';
import { ProcessSpawnError } from '../infrastructure/process/execa-process-runner.js';
import type { ProcessResult, ProcessRunner } from '../infrastructure/process/process-runner.js';

/**
 * Git subcommands blocked by the generic runner. They can discard or hide user work
 * (`stash`, `clean`, `reset`, `checkout`, `restore`, `switch`), rewrite history
 * (`rebase`, `filter-branch`), delete unreachable objects (`gc`, `prune`), or
 * publish work (`push`). Enforced for every call, as a backstop to code review.
 */
export const FORBIDDEN_GIT_SUBCOMMANDS: ReadonlySet<string> = new Set([
  'push',
  'stash',
  'clean',
  'reset',
  'checkout',
  'restore',
  'switch',
  'rebase',
  'filter-branch',
  'gc',
  'prune',
]);

export class GitError extends HarnessError {
  readonly args: readonly string[];
  readonly exitCode: number | undefined;
  readonly stderr: string;

  constructor(
    code: 'GIT_FAILED' | 'GIT_UNAVAILABLE' | 'GIT_FORBIDDEN',
    message: string,
    details: { args: readonly string[]; exitCode?: number | undefined; stderr?: string },
    options?: ErrorOptions,
  ) {
    super(code, message, options);
    this.args = details.args;
    this.exitCode = details.exitCode;
    this.stderr = details.stderr ?? '';
  }
}

export interface GitRunOptions {
  readonly cwd: string;
  /** Return the result instead of throwing on a non-zero exit code. */
  readonly allowFailure?: boolean;
  readonly signal?: AbortSignal;
}

/**
 * Thin, non-interactive wrapper around the `git` CLI. Never prompts for
 * credentials, never pages, uses stable (C locale) messages, and refuses
 * `FORBIDDEN_GIT_SUBCOMMANDS`.
 */
export class GitClient {
  readonly #executable: string;

  constructor(
    private readonly runner: ProcessRunner,
    options: { executable?: string } = {},
  ) {
    this.#executable = options.executable ?? 'git';
  }

  async run(args: readonly string[], options: GitRunOptions): Promise<ProcessResult> {
    const subcommand = findSubcommand(args);
    if (subcommand === undefined || FORBIDDEN_GIT_SUBCOMMANDS.has(subcommand)) {
      throw new GitError('GIT_FORBIDDEN', `Refusing to run "git ${subcommand ?? args.join(' ')}"`, {
        args,
      });
    }
    return this.#run(args, options);
  }

  /**
   * Switches the working tree at `cwd` to an existing local branch, for a person who
   * asked for it. Never forced: Git refuses rather than overwrite local changes or
   * untracked files. Hooks are disabled, so no repository code runs. Callers check
   * that the branch exists under `refs/heads/` first.
   */
  async switchToBranch(cwd: string, branch: string): Promise<void> {
    if (branch.startsWith('-')) {
      throw new GitError('GIT_FORBIDDEN', 'Branch names cannot start with "-"', { args: [branch] });
    }
    await this.#run(
      [
        '-c',
        `core.hooksPath=${devNull}`,
        'switch',
        '--no-guess',
        '--no-overwrite-ignore',
        '--no-recurse-submodules',
        '--',
        branch,
      ],
      { cwd },
    );
  }

  /** The only switch operations available to the workspace manager: this one and `switchToBranch`. */
  async switchToNewBranch(cwd: string, branch: string, baseCommit: string): Promise<void> {
    await this.#run(
      [
        '-c',
        `core.hooksPath=${devNull}`,
        'switch',
        '--no-guess',
        '--no-overwrite-ignore',
        '--no-recurse-submodules',
        '-c',
        branch,
        '--',
        baseCommit,
      ],
      { cwd },
    );
  }

  /**
   * Writes the working state (tracked edits plus untracked, non-ignored files)
   * as a tree object and returns its id. Uses a temporary index, so
   * the real index, refs, the working files and the user's staging are untouched.
   * Only objects are written; nothing is committed.
   */
  async writeWorkingTree(cwd: string): Promise<string> {
    const dir = await mkdtemp(path.join(tmpdir(), 'harness-index-'));
    const index = path.join(dir, 'index');
    try {
      // A fresh index from HEAD, not a copy of the real one: a copied index
      // can treat a just-edited file as unchanged ("racy" stat data).
      const env = { GIT_INDEX_FILE: index };
      await this.#run(['read-tree', 'HEAD'], { cwd }, env);
      await this.#run(['add', '--all', '--', '.'], { cwd }, env);
      return (await this.#run(['write-tree'], { cwd }, env)).stdout.trim();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  async #run(
    args: readonly string[],
    options: GitRunOptions,
    extraEnv: Readonly<Record<string, string>> = {},
  ): Promise<ProcessResult> {
    const fullArgs = ['-c', 'core.quotePath=false', '-c', 'color.ui=false', ...args];
    let result: ProcessResult;
    try {
      result = await this.runner.run({
        command: this.#executable,
        args: fullArgs,
        cwd: options.cwd,
        env: {
          GIT_TERMINAL_PROMPT: '0',
          GIT_PAGER: 'cat',
          GIT_OPTIONAL_LOCKS: '0',
          LC_ALL: 'C',
          LANG: 'C',
          ...extraEnv,
        },
        timeoutMs: 120_000,
        ...(options.signal && { signal: options.signal }),
      });
    } catch (error) {
      if (error instanceof ProcessSpawnError) {
        throw new GitError(
          'GIT_UNAVAILABLE',
          'git is not installed or not on PATH',
          { args },
          {
            cause: error,
          },
        );
      }
      throw error;
    }
    if (result.exitCode !== 0 && options.allowFailure !== true) {
      const stderr = redactSecrets(result.stderr.trim());
      throw new GitError(
        'GIT_FAILED',
        `git ${args.slice(0, 2).join(' ')} failed (exit ${String(result.exitCode)}): ${stderr.split('\n')[0] ?? ''}`,
        { args, exitCode: result.exitCode, stderr },
      );
    }
    return result;
  }

  /** Runs git and returns stdout without the trailing newline. */
  async output(args: readonly string[], cwd: string): Promise<string> {
    const result = await this.run(args, { cwd });
    return result.stdout.replace(/\r?\n$/, '');
  }

  /** Runs git and reports whether it exited with 0. */
  async succeeds(args: readonly string[], cwd: string): Promise<boolean> {
    const result = await this.run(args, { cwd, allowFailure: true });
    return result.exitCode === 0;
  }
}

/** Splits NUL-separated git output (`-z`), dropping the empty trailing field. */
export function splitNul(text: string): string[] {
  const parts = text.split('\0');
  if (parts.at(-1) === '') parts.pop();
  return parts;
}

/** Global options that take a separate value argument. */
const OPTIONS_WITH_VALUE = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
]);

/** The git subcommand in `args`, skipping global options and their values. */
export function findSubcommand(args: readonly string[]): string | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (OPTIONS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (!arg.startsWith('-')) return arg;
  }
  return undefined;
}
