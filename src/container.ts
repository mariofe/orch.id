import type { HarnessConfig } from './config/config.js';
import { createStreamLogger, type Logger } from './core/logger.js';
import { ExecaProcessRunner } from './infrastructure/process/execa-process-runner.js';
import type { ProcessRunner } from './infrastructure/process/process-runner.js';
import { ClaudeCodeProvider } from './providers/claude-code/claude-code-provider.js';
import { CodexProvider } from './providers/codex/codex-provider.js';
import { AgentRegistry } from './core/agent/registry.js';
import type { ApprovalHandler } from './orchestration/approvals.js';
import { WorkflowEngine } from './orchestration/orchestrator.js';
import { InMemoryWorkflowRunStore, type WorkflowRunStore } from './persistence/run-store.js';

/**
 * Composition root. This is the only place that chooses concrete
 * implementations; everything else receives its dependencies explicitly.
 */
export interface Container {
  readonly config: HarnessConfig;
  readonly logger: Logger;
  readonly processRunner: ProcessRunner;
  readonly agents: AgentRegistry;
  readonly runStore: WorkflowRunStore;
  readonly workflows: WorkflowEngine;
}

export interface ContainerOverrides {
  readonly logger?: Logger;
  readonly processRunner?: ProcessRunner;
  readonly runStore?: WorkflowRunStore;
  /** Decides workflow approval gates. Default: reject everything. */
  readonly approvals?: ApprovalHandler;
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
      allowedTools: claude.allowedTools,
      ...(claude.executable !== undefined && { executable: claude.executable }),
      ...(claude.model !== undefined && { defaultModel: claude.model }),
    }),
    new CodexProvider({
      processRunner,
      defaultTimeoutMs: codex.timeoutMs,
      skipGitRepoCheck: codex.skipGitRepoCheck,
      ...(codex.executable !== undefined && { executable: codex.executable }),
      ...(codex.model !== undefined && { defaultModel: codex.model }),
    }),
  ]);

  const runStore = overrides.runStore ?? new InMemoryWorkflowRunStore();
  const workflows = new WorkflowEngine({
    agents,
    store: runStore,
    defaultAgent: config.defaultProvider,
    logger,
    ...(overrides.approvals && { approvals: overrides.approvals }),
  });

  return { config, logger, processRunner, agents, runStore, workflows };
}
