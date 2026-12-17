import type { AgentCapabilities, AgentProvider } from '../../core/agent/provider.js';
import type { AgentResponse } from '../../core/agent/response.js';
import { NotImplementedError } from '../../core/errors.js';
import type { ProcessRunner } from '../../infrastructure/process/process-runner.js';

export interface CodexProviderOptions {
  readonly processRunner: ProcessRunner;
  /** Defaults to `codex` on PATH. */
  readonly executable?: string;
  readonly defaultTimeoutMs: number;
}

/**
 * Adapter for the Codex CLI (`codex exec --sandbox ...`).
 * Not implemented yet — see AGENTS.md "Provider adapters" and
 * docs/spikes/codex-agent.spike.ts for the intended CLI mapping.
 */
export class CodexProvider implements AgentProvider {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';
  /** Intended capabilities; verify against the installed CLI when implementing. */
  readonly capabilities: AgentCapabilities = {
    modelSelection: true,
    sessionResume: true,
    structuredOutput: true,
    writeMode: true,
    streaming: true,
    tokenUsage: true,
  };

  constructor(protected readonly options: CodexProviderOptions) {}

  run(): Promise<AgentResponse> {
    return Promise.reject(new NotImplementedError('CodexProvider.run'));
  }
}
