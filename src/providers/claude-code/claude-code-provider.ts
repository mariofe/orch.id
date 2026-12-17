import type { AgentCapabilities, AgentProvider } from '../../core/agent/provider.js';
import type { AgentResponse } from '../../core/agent/response.js';
import { NotImplementedError } from '../../core/errors.js';
import type { ProcessRunner } from '../../infrastructure/process/process-runner.js';

export interface ClaudeCodeProviderOptions {
  readonly processRunner: ProcessRunner;
  /** Defaults to `claude` on PATH. */
  readonly executable?: string;
  readonly defaultTimeoutMs: number;
}

/**
 * Adapter for the Claude Code CLI (`claude -p ... --output-format json`).
 * Not implemented yet — see AGENTS.md "Provider adapters" and
 * docs/spikes/claude-agent.spike.ts for the intended CLI mapping.
 */
export class ClaudeCodeProvider implements AgentProvider {
  readonly id = 'claude-code';
  readonly displayName = 'Claude Code CLI';
  /** Intended capabilities; verify against the installed CLI when implementing. */
  readonly capabilities: AgentCapabilities = {
    modelSelection: true,
    sessionResume: true,
    structuredOutput: true,
    writeMode: true,
    streaming: true,
    tokenUsage: true,
  };

  constructor(protected readonly options: ClaudeCodeProviderOptions) {}

  run(): Promise<AgentResponse> {
    return Promise.reject(new NotImplementedError('ClaudeCodeProvider.run'));
  }
}
