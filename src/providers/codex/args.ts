import type { AgentRequest, ReasoningEffort } from '../../core/agent/request.js';
import { HarnessError } from '../../core/errors.js';

/**
 * Levels the harness lets Codex take. Which ones a model accepts is in
 * Codex's model list (`supported_reasoning_levels`); `ultra` and `persistent`
 * are left out on purpose (see `REASONING_EFFORTS`).
 */
export const CODEX_REASONING_EFFORTS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
] as const satisfies readonly ReasoningEffort[];

export interface CodexArgsOptions {
  /** Path of a JSON Schema file for `--output-schema`. */
  readonly outputSchemaPath?: string;
  readonly defaultModel?: string;
  readonly defaultEffort?: ReasoningEffort;
  readonly skipGitRepoCheck: boolean;
}

/**
 * Builds `codex exec` arguments. The prompt is read from stdin (`-`).
 *
 * Permissions (never bypassed): the sandbox is `read-only` or
 * `workspace-write` (no network by default). `codex exec` is non-interactive
 * and rejects any approval request, so nothing escalates beyond the sandbox.
 * One `-c` override is used, and only this one: `model_reasoning_effort`,
 * because `codex exec` has no dedicated flag for it (codex-cli 0.177.4). Its
 * value is one of `CODEX_REASONING_EFFORTS`, validated before it gets here,
 * never a string from configuration or an agent; it changes no permission.
 *
 * Resuming: `codex exec resume` keeps the saved session's sandbox unless
 * `--sandbox` / `--cd` are given *before* `resume`, so they always are.
 */
export function buildCodexArgs(request: AgentRequest, options: CodexArgsOptions): string[] {
  const args = [
    'exec',
    '--sandbox',
    request.mode === 'write' ? 'workspace-write' : 'read-only',
    '--cd',
    request.workingDirectory,
  ];
  if (request.sessionId !== undefined) args.push('resume');

  args.push('--json');
  const model = request.model ?? options.defaultModel;
  if (model !== undefined) args.push('--model', model);
  const effort = request.effort ?? options.defaultEffort;
  if (effort !== undefined) args.push('-c', codexEffortOverride(effort));
  if (options.outputSchemaPath !== undefined)
    args.push('--output-schema', options.outputSchemaPath);
  if (options.skipGitRepoCheck) args.push('--skip-git-repo-check');

  if (request.sessionId !== undefined) args.push(request.sessionId);
  args.push('-');
  return args;
}

/** The single `-c` value the adapter ever builds; refuses anything but a known level. */
export function codexEffortOverride(effort: ReasoningEffort): string {
  if (!(CODEX_REASONING_EFFORTS as readonly string[]).includes(effort)) {
    throw new Error(`Unknown reasoning effort: ${effort}`);
  }
  return `model_reasoning_effort="${effort}"`;
}

/**
 * Backstop next to `assertNoBypassFlags`: every config override in `args`
 * must be the reasoning effort, so no other Codex setting (sandbox, approval
 * policy, executables) can ever be changed from the command line.
 */
export function assertOnlyEffortOverride(args: readonly string[]): void {
  const allowed = new Set(CODEX_REASONING_EFFORTS.map((e) => `model_reasoning_effort="${e}"`));
  for (const [index, arg] of args.entries()) {
    const value =
      arg === '-c' || arg === '--config'
        ? args[index + 1]
        : arg.startsWith('--config=')
          ? arg.slice('--config='.length)
          : null;
    if (value !== null && (value === undefined || !allowed.has(value))) {
      throw new HarnessError(
        'UNSAFE_ARGUMENTS',
        `Refusing to run Codex with a config override other than the reasoning effort: ${value ?? '(none)'}`,
      );
    }
  }
}

/** Flags the adapter relies on; checked against `codex exec --help` by `doctor`. */
export const CODEX_EXEC_REQUIRED_FLAGS = [
  '--sandbox',
  '--cd',
  '--json',
  '--model',
  '--config',
  '--output-schema',
  '--skip-git-repo-check',
] as const;

/** Flags used after `resume`; checked against `codex exec resume --help`. */
export const CODEX_RESUME_REQUIRED_FLAGS = [
  '--json',
  '--model',
  '--config',
  '--output-schema',
  '--skip-git-repo-check',
] as const;
