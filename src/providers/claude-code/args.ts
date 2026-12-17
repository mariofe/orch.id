import type { AgentRequest } from '../../core/agent/request.js';

/** Built-in tools available in read-only mode. Fixed on purpose: not configurable. */
export const CLAUDE_READ_ONLY_TOOLS = ['Read', 'Grep', 'Glob'] as const;

export interface ClaudeArgsOptions {
  readonly outputJsonSchema?: Record<string, unknown>;
  readonly defaultModel?: string;
  /** Extra permission rules for write mode only. */
  readonly allowedTools: readonly string[];
}

/**
 * Builds `claude` arguments for a non-interactive run. The prompt is sent on
 * stdin (not argv) so it never shows up in process listings and has no
 * length limit.
 *
 * Permissions (never bypassed):
 * - every mode: `--permission-prompts none` denies anything that would need a
 *   human; `--strict-mcp-config` loads no MCP servers; `--no-chrome`.
 * - read-only: `--permission-mode dontAsk` and only the Read/Grep/Glob tools
 *   exist, so nothing can write, run commands or reach the network.
 * - write: `--permission-mode acceptEdits` auto-approves edits inside the
 *   working directory; other actions are denied unless allowed by the user's
 *   Claude Code settings or `allowedTools`.
 */
export function buildClaudeArgs(request: AgentRequest, options: ClaudeArgsOptions): string[] {
  const args = [
    '--print',
    '--output-format',
    'stream-json',
    '--verbose',
    '--permission-prompts',
    'none',
    '--strict-mcp-config',
    '--no-chrome',
  ];

  if (request.mode === 'read-only') {
    args.push('--permission-mode', 'dontAsk', '--tools', CLAUDE_READ_ONLY_TOOLS.join(','));
  } else {
    args.push('--permission-mode', 'acceptEdits');
    for (const rule of options.allowedTools) args.push('--allowedTools', rule);
  }

  const model = request.model ?? options.defaultModel;
  if (model !== undefined) args.push('--model', model);
  if (request.sessionId !== undefined) args.push('--resume', request.sessionId);
  if (options.outputJsonSchema) {
    args.push('--json-schema', JSON.stringify(options.outputJsonSchema));
  }
  return args;
}

/** Flags the adapter relies on; checked against `claude --help` by `doctor`. */
export const CLAUDE_REQUIRED_FLAGS = [
  '--print',
  '--output-format',
  '--verbose',
  '--permission-prompts',
  '--permission-mode',
  '--strict-mcp-config',
  '--no-chrome',
  '--tools',
  '--allowedTools',
  '--model',
  '--resume',
  '--json-schema',
] as const;
