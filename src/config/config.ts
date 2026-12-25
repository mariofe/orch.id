import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { CompactionConfigSchema } from '../context/compaction.js';
import { AGENT_ROLES, CONTEXT_CATEGORIES } from '../context/types.js';

import { ReasoningEffortSchema } from '../core/agent/request.js';
import { ConfigError } from '../core/errors.js';
import { PricingConfigSchema } from '../costs/pricing.js';
import { RoutingConfigSchema } from '../routing/config.js';
import {
  defaultHarnessHome,
  mergeJson,
  ModelNameSchema,
  WorkflowsSettingsSchema,
} from './settings.js';

/** Name of the global config file in the harness home. */
export const GLOBAL_CONFIG_FILE = 'config.json';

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
  model: ModelNameSchema.optional(),
};

const ClaudeCodeConfigSchema = z.strictObject({
  ...providerBase,
  /** Reasoning effort when a request names none (`claude --effort`); the CLI's default otherwise. */
  effort: ReasoningEffortSchema.exclude(['minimal']).optional(),
  /**
   * Extra Claude Code permission rules granted in `write` mode only, e.g.
   * `"Bash(npm test)"`. Never applied to read-only runs.
   */
  allowedTools: z.array(z.string().min(1)).default([]),
});

const CodexConfigSchema = z.strictObject({
  ...providerBase,
  /** Reasoning effort when a request names none; Codex's `model_reasoning_effort` otherwise. */
  effort: ReasoningEffortSchema.optional(),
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
       * target repository. Default: ~/.orch.id/worktrees.
       */
      root: z.string().min(1).optional(),
      /**
       * Unset (default): task branches are named for the work, e.g.
       * `feature/retry-button-dashboard-3f9a2c1` or `bugfix/login-redirect-0b7e4d2`
       * (type, two or three words of the request, a hash of the task id).
       * Set, e.g. `"harness/"`: task branches are `<branchPrefix><taskId>`.
       */
      branchPrefix: z
        .string()
        .regex(
          /^[A-Za-z0-9][A-Za-z0-9._/-]*\/$/,
          'must end with "/" and contain only [A-Za-z0-9._/-]',
        )
        .optional(),
      /** Path or name of the git executable. */
      gitExecutable: z.string().min(1).default('git'),
      /**
       * Where code-changing tasks work by default:
       * - `project-checkout`: a new task branch, created and checked out in
       *   your own checkout, left checked out at the end (your IDE shows it,
       *   and `git checkout` of the branch just works). Needs a clean checkout
       *   and no other task in it; otherwise the task uses a worktree and
       *   says so.
       * - `worktree`: a separate Git worktree per task; your checkout is
       *   never touched.
       */
      mode: z.enum(['project-checkout', 'worktree']).default('project-checkout'),
    })
    .prefault({}),
  validation: z
    .strictObject({
      /** Complete validation logs. Default: ~/.orch.id/validation-logs. */
      logDirectory: z.string().min(1).optional(),
      /** Approved repository command sets. Default: ~/.orch.id/trusted-validation.json. */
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
      /** Project knowledge notes. Default: ~/.orch.id/knowledge. */
      knowledgeDirectory: z.string().min(1).optional(),
      /** When a continued agent session is replaced by a compacted summary. */
      compaction: CompactionConfigSchema.prefault({}),
    })
    .prefault({}),
  persistence: z
    .strictObject({
      /**
       * Run checkpoints, task state and archives (outside repositories).
       * Default: ~/.orch.id/state. `memory` would make runs vanish
       * with the process (tests, experiments).
       */
      directory: z.string().min(1).optional(),
      backend: z.enum(['file', 'memory']).default('file'),
    })
    .prefault({}),
  memory: z
    .strictObject({
      /** Records of reviewed memory contents. Default: ~/.orch.id/memory-approvals.json. */
      approvalsFile: z.string().min(1).optional(),
      /** Provider for the read-only project inspection. */
      initAgent: z.string().min(1).default('claude-code'),
      initModel: z.string().min(1).optional(),
      /** Completed task summaries offered to agents. */
      maxTaskRecordsInContext: z.number().int().min(0).max(50).default(5),
    })
    .prefault({}),
  /**
   * Workflow settings (providers per role, models, timeouts, limits,
   * validation selection). Projects and command-line flags layer over these;
   * see `src/config/settings.ts`.
   */
  workflows: WorkflowsSettingsSchema.default({}),
  /** Task categories, provider fallbacks, availability, classifier and budgets (docs/routing.md). */
  routing: RoutingConfigSchema.prefault({}),
  /** Token prices used to check provider-reported costs (docs/costs.md). */
  pricing: PricingConfigSchema.prefault({}),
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
  /** Explicit config file (`--config`), layered over the global one. It must exist. */
  readonly configPath?: string;
  /** Resolves a relative `configPath`. Default: the process's working directory. */
  readonly cwd?: string;
  /** Harness home holding the global `config.json`. Default: `defaultHarnessHome()`. */
  readonly home?: string;
  readonly readTextFile?: (filePath: string) => Promise<string>;
}

export interface LoadedConfig {
  readonly config: HarnessConfig;
  /** Files that were read, lowest precedence first. */
  readonly files: readonly string[];
  /** The global config path, whether or not it exists. */
  readonly globalPath: string;
}

/**
 * Loads the user's configuration: `<home>/config.json` (global, optional),
 * then `--config <file>` (required to exist) over it. Both are the user's
 * own files and may set anything. A `harness.config.json` lying in the
 * working directory is NOT loaded automatically: it may come from a cloned
 * repository, and executables or permissions must never come from there.
 * Per-project workflow settings go in the repository's `.harness/config.json`
 * (`workflows`), which can only choose providers, models and limits.
 */
export async function loadConfigWithSources(
  options: LoadConfigOptions = {},
): Promise<LoadedConfig> {
  const readTextFile = options.readTextFile ?? ((p: string) => readFile(p, 'utf8'));
  const globalPath = path.join(options.home ?? defaultHarnessHome(), GLOBAL_CONFIG_FILE);
  const files: string[] = [];
  let merged: unknown = {};
  const global = await readJson(globalPath, readTextFile, false);
  if (global !== undefined) {
    parseConfig(global, `global config ${globalPath}`);
    merged = mergeJson(merged, global);
    files.push(globalPath);
  }
  if (options.configPath !== undefined) {
    const explicit = path.resolve(options.cwd ?? process.cwd(), options.configPath);
    const json = await readJson(explicit, readTextFile, true);
    parseConfig(json, `config file ${explicit}`);
    merged = mergeJson(merged, json);
    files.push(explicit);
  }
  return {
    config: parseConfig(merged, `configuration (${files.join(' + ') || 'defaults'})`),
    files,
    globalPath,
  };
}

export async function loadConfig(options: LoadConfigOptions = {}): Promise<HarnessConfig> {
  return (await loadConfigWithSources(options)).config;
}

async function readJson(
  filePath: string,
  readTextFile: (filePath: string) => Promise<string>,
  required: boolean,
): Promise<unknown> {
  let raw: string;
  try {
    raw = await readTextFile(filePath);
  } catch (error) {
    if (!required && isFileNotFound(error)) return undefined;
    throw new ConfigError(`Cannot read config file ${filePath}`, { cause: error });
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    throw new ConfigError(`Config file ${filePath} is not valid JSON`, { cause: error });
  }
}

function isFileNotFound(error: unknown): boolean {
  return error instanceof Error && 'code' in error && error.code === 'ENOENT';
}
