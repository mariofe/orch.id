import type { HarnessConfig } from './config/config.js';
import { createStreamLogger, type Logger } from './core/logger.js';
import { ExecaProcessRunner } from './infrastructure/process/execa-process-runner.js';
import type { ProcessRunner } from './infrastructure/process/process-runner.js';
import { ClaudeCodeProvider } from './providers/claude-code/claude-code-provider.js';
import { CodexProvider } from './providers/codex/codex-provider.js';
import { AgentRegistry } from './core/agent/registry.js';

/**
 * Composition root. This is the only place that chooses concrete
 * implementations; everything else receives its dependencies explicitly.
 */
export interface Container {
  readonly config: HarnessConfig;
  readonly logger: Logger;
  readonly processRunner: ProcessRunner;
  readonly agents: AgentRegistry;
}

export interface ContainerOverrides {
  readonly logger?: Logger;
  readonly processRunner?: ProcessRunner;
}

export function createContainer(
  config: HarnessConfig,
  overrides: ContainerOverrides = {},
): Container {
  const logger = overrides.logger ?? createStreamLogger({ level: config.logLevel });
  const processRunner = overrides.processRunner ?? new ExecaProcessRunner();

  const claude = config.providers['claude-code'];
  const codex = config.providers.codex;

  const agents = new AgentRegistry([
    new ClaudeCodeProvider({
      processRunner,
      defaultTimeoutMs: claude.timeoutMs,
      ...(claude.executable === undefined ? {} : { executable: claude.executable }),
    }),
    new CodexProvider({
      processRunner,
      defaultTimeoutMs: codex.timeoutMs,
      ...(codex.executable === undefined ? {} : { executable: codex.executable }),
    }),
  ]);

  return { config, logger, processRunner, agents };
}
