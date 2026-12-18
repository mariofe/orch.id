import { CompactionConfigSchema } from '../context/compaction.js';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { AGENT_ROLES, CONTEXT_CATEGORIES } from '../context/types.js';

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
  /** Unused; kept so existing config files stay valid. See `persistence.directory`. */
  stateDirectory: z.string().min(1).default('.harness'),
  defaultProvider: z.string().min(1).default('claude-code'),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  workspaces: z
    .strictObject({
      /**
       * Where task worktrees and their records live. Must be outside every
       * target repository. Default: ~/.codexclaude-harness/worktrees.
       */
      root: z.string().min(1).optional(),
      /** Prefix of task branches. */
      branchPrefix: z
        .string()
        .regex(
          /^[A-Za-z0-9][A-Za-z0-9._/-]*\/$/,
          'must end with "/" and contain only [A-Za-z0-9._/-]',
        )
        .default('harness/'),
      /** Path or name of the git executable. */
      gitExecutable: z.string().min(1).default('git'),
    })
    .prefault({}),
  validation: z
    .strictObject({
      /** Complete validation logs. Default: ~/.codexclaude-harness/validation-logs. */
      logDirectory: z.string().min(1).optional(),
      /** Approved repository command sets. Default: ~/.codexclaude-harness/trusted-validation.json. */
      trustFile: z.string().min(1).optional(),
      /** Limits of the filtered output given to agents, per command. */
      maxOutputLines: z.number().int().min(10).max(1000).default(60),
      maxOutputChars: z.number().int().min(500).max(100_000).default(6000),
    })
    .prefault({}),
  context: z
    .strictObject({
      /** Estimated-token budget per agent prompt. */
      maxTokens: z.number().int().min(500).max(1_000_000).default(24_000),
      /** Optional caps per category, e.g. { "repository": 8000 }. */
      categories: z
        .partialRecord(z.enum(CONTEXT_CATEGORIES), z.number().int().positive())
        .default({}),
      /** Per-role overrides of maxTokens / categories. */
      roles: z
        .partialRecord(
          z.enum(AGENT_ROLES),
          z.strictObject({
            maxTokens: z.number().int().min(500).max(1_000_000).optional(),
            categories: z
              .partialRecord(z.enum(CONTEXT_CATEGORIES), z.number().int().positive())
              .optional(),
          }),
        )
        .default({}),
      /** Characters per token for the estimate (lower = more conservative). */
      charsPerToken: z.number().min(1).max(10).default(3.5),
      /** Project knowledge notes. Default: ~/.codexclaude-harness/knowledge. */
      knowledgeDirectory: z.string().min(1).optional(),
      /** When a continued agent session is replaced by a compacted summary. */
      compaction: CompactionConfigSchema.prefault({}),
    })
    .prefault({}),
  persistence: z
    .strictObject({
      /**
       * Run checkpoints, task state and archives (outside repositories).
       * Default: ~/.codexclaude-harness/state. `memory` would make runs vanish
       * with the process (tests, experiments).
       */
      directory: z.string().min(1).optional(),
      backend: z.enum(['file', 'memory']).default('file'),
    })
    .prefault({}),
  memory: z
    .strictObject({
      /** Records of reviewed memory contents. Default: ~/.codexclaude-harness/memory-approvals.json. */
      approvalsFile: z.string().min(1).optional(),
      /** Provider for the read-only project inspection. */
      initAgent: z.string().min(1).default('claude-code'),
      initModel: z.string().min(1).optional(),
      /** Completed task summaries offered to agents. */
      maxTaskRecordsInContext: z.number().int().min(0).max(50).default(5),
    })
    .prefault({}),
  featureWorkflow: z
    .strictObject({
      /** Provider id per role. */
      agents: z
        .strictObject({
          planner: z.string().min(1).default('claude-code'),
          implementer: z.string().min(1).default('codex'),
          reviewer: z.string().min(1).default('claude-code'),
          corrector: z.string().min(1).default('codex'),
        })
        .prefault({}),
      /** Model per role (provider default when unset). */
      models: z
        .strictObject({
          planner: z.string().min(1).optional(),
          implementer: z.string().min(1).optional(),
          reviewer: z.string().min(1).optional(),
          corrector: z.string().min(1).optional(),
        })
        .prefault({}),
      maxCorrections: z.number().int().min(0).max(10).default(3),
    })
    .prefault({}),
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
