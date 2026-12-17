import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { ConfigError } from '../core/errors.js';

export const DEFAULT_CONFIG_FILE = 'harness.config.json';

const providerBase = {
  /** Executable to invoke; defaults to the provider's standard binary on PATH. */
  executable: z.string().min(1).optional(),
  /** Default per-run timeout. */
  timeoutMs: z
    .number()
    .int()
    .positive()
    .default(10 * 60_000),
  /** Model used when a request names none; the CLI's own default otherwise. */
  model: z.string().min(1).optional(),
};

const ClaudeCodeConfigSchema = z.strictObject({
  ...providerBase,
  /**
   * Extra Claude Code permission rules granted in `write` mode only, e.g.
   * `"Bash(npm test)"`. Never applied to read-only runs.
   */
  allowedTools: z.array(z.string().min(1)).default([]),
});

const CodexConfigSchema = z.strictObject({
  ...providerBase,
  /**
   * Pass `--skip-git-repo-check`, letting Codex run outside a Git repository
   * or trusted directory. Off by default: the check is a safety net.
   */
  skipGitRepoCheck: z.boolean().default(false),
});

export const HarnessConfigSchema = z.strictObject({
  /** Where run records and transcripts are stored, relative to the config file. */
  stateDirectory: z.string().min(1).default('.harness'),
  defaultProvider: z.string().min(1).default('claude-code'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  providers: z
    .strictObject({
      'claude-code': ClaudeCodeConfigSchema.prefault({}),
      codex: CodexConfigSchema.prefault({}),
    })
    .prefault({}),
});

export type HarnessConfig = z.output<typeof HarnessConfigSchema>;
export type HarnessConfigInput = z.input<typeof HarnessConfigSchema>;
export type ClaudeCodeConfig = z.output<typeof ClaudeCodeConfigSchema>;
export type CodexConfig = z.output<typeof CodexConfigSchema>;

export function parseConfig(input: unknown, source = 'configuration'): HarnessConfig {
  const parsed = HarnessConfigSchema.safeParse(input);
  if (!parsed.success) {
    throw new ConfigError(`Invalid ${source}:\n${z.prettifyError(parsed.error)}`, {
      cause: parsed.error,
    });
  }
  return parsed.data;
}

export interface LoadConfigOptions {
  /** Explicit config file. When set, the file must exist. */
  readonly configPath?: string;
  /** Directory searched for `harness.config.json` when no path is given. */
  readonly cwd?: string;
  readonly readTextFile?: (filePath: string) => Promise<string>;
}

/**
 * Loads configuration from disk. Without an explicit path, a missing default
 * config file is not an error: built-in defaults are used instead.
 */
export async function loadConfig(options: LoadConfigOptions = {}): Promise<HarnessConfig> {
  const readTextFile = options.readTextFile ?? ((p: string) => readFile(p, 'utf8'));
  const filePath = path.resolve(
    options.cwd ?? process.cwd(),
    options.configPath ?? DEFAULT_CONFIG_FILE,
  );

  let raw: string;
  try {
    raw = await readTextFile(filePath);
  } catch (error) {
    if (options.configPath === undefined && isFileNotFound(error)) {
      return parseConfig({});
    }
    throw new ConfigError(`Cannot read config file ${filePath}`, { cause: error });
  }

  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`Config file ${filePath} is not valid JSON`, { cause: error });
  }
  return parseConfig(json, `config file ${filePath}`);
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
