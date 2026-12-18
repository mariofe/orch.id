import os from 'node:os';
import path from 'node:path';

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
import type { ContextBuilder } from './context/builder.js';
import { FileProjectKnowledgeStore, type ProjectKnowledgeStore } from './context/knowledge.js';
import { contextBuilderFromConfig } from './workflows/feature/run.js';
import {
  FileMemoryApprovalStore,
  ProjectMemoryManager,
  type MemoryApprovalStore,
} from './memory/store.js';
import { FileValidationTrustStore, type ValidationTrustStore } from './validation/authorization.js';
import { ValidationRunner } from './validation/runner.js';
import { GitClient } from './workspace/git.js';
import { WorkspaceManager } from './workspace/manager.js';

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
  readonly git: GitClient;
  readonly workspaces: WorkspaceManager;
  readonly validation: ValidationRunner;
  readonly validationTrust: ValidationTrustStore;
  readonly knowledge: ProjectKnowledgeStore;
  /** Project memory in repositories' `.harness/` (reviewed updates only). */
  readonly memory: ProjectMemoryManager;
  /** A new ContextBuilder with the configured budgets (one per run keeps session ledgers apart). */
  createContextBuilder(): ContextBuilder;
}

export interface ContainerOverrides {
  readonly logger?: Logger;
  readonly processRunner?: ProcessRunner;
  readonly runStore?: WorkflowRunStore;
  /** Absolute directory for task worktrees (overrides config). */
  readonly workspaceRoot?: string;
  /** Base directory for harness data outside repositories. Default ~/.codexclaude-harness. */
  readonly harnessHome?: string;
  readonly validationTrust?: ValidationTrustStore;
  readonly knowledge?: ProjectKnowledgeStore;
  readonly memoryApprovals?: MemoryApprovalStore;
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

  const home = overrides.harnessHome ?? path.join(os.homedir(), '.codexclaude-harness');
  const git = new GitClient(processRunner, { executable: config.workspaces.gitExecutable });
  const workspaces = new WorkspaceManager({
    git,
    root: path.resolve(
      overrides.workspaceRoot ?? config.workspaces.root ?? path.join(home, 'worktrees'),
    ),
    branchPrefix: config.workspaces.branchPrefix,
  });

  const validation = new ValidationRunner({
    processRunner,
    logDirectory: path.resolve(
      config.validation.logDirectory ?? path.join(home, 'validation-logs'),
    ),
    maxOutputLines: config.validation.maxOutputLines,
    maxOutputChars: config.validation.maxOutputChars,
  });
  const validationTrust =
    overrides.validationTrust ??
    new FileValidationTrustStore(
      path.resolve(config.validation.trustFile ?? path.join(home, 'trusted-validation.json')),
    );

  const knowledge =
    overrides.knowledge ??
    new FileProjectKnowledgeStore(
      path.resolve(config.context.knowledgeDirectory ?? path.join(home, 'knowledge')),
    );
  const createContextBuilder = () => contextBuilderFromConfig(config);
  const memory = new ProjectMemoryManager({
    git,
    approvals:
      overrides.memoryApprovals ??
      new FileMemoryApprovalStore(
        path.resolve(config.memory.approvalsFile ?? path.join(home, 'memory-approvals.json')),
      ),
  });

  const runStore = overrides.runStore ?? new InMemoryWorkflowRunStore();
  const workflows = new WorkflowEngine({
    agents,
    store: runStore,
    defaultAgent: config.defaultProvider,
    logger,
    workspaces,
    ...(overrides.approvals && { approvals: overrides.approvals }),
  });

  return {
    config,
    logger,
    processRunner,
    agents,
    runStore,
    workflows,
    git,
    workspaces,
    validation,
    validationTrust,
    knowledge,
    memory,
    createContextBuilder,
  };
}
