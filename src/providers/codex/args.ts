import type { AgentRequest } from '../../core/agent/request.js';

export interface CodexArgsOptions {
  /** Path of a JSON Schema file for `--output-schema`. */
  readonly outputSchemaPath?: string;
  readonly defaultModel?: string;
  readonly skipGitRepoCheck: boolean;
}

/**
 * Builds `codex exec` arguments. The prompt is read from stdin (`-`).
 *
 * Permissions (never bypassed): the sandbox is `read-only` or
 * `workspace-write` (no network by default). `codex exec` is non-interactive
 * and rejects any approval request, so nothing escalates beyond the sandbox.
 * No `-c` config overrides are used.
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
  if (options.outputSchemaPath !== undefined)
    args.push('--output-schema', options.outputSchemaPath);
  if (options.skipGitRepoCheck) args.push('--skip-git-repo-check');

  if (request.sessionId !== undefined) args.push(request.sessionId);
  args.push('-');
  return args;
}

/** Flags the adapter relies on; checked against `codex exec --help` by `doctor`. */
export const CODEX_EXEC_REQUIRED_FLAGS = [
  '--sandbox',
  '--cd',
  '--json',
  '--model',
  '--output-schema',
  '--skip-git-repo-check',
] as const;

/** Flags used after `resume`; checked against `codex exec resume --help`. */
export const CODEX_RESUME_REQUIRED_FLAGS = [
  '--json',
  '--model',
  '--output-schema',
  '--skip-git-repo-check',
] as const;
