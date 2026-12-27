import path from 'node:path';

import type { HarnessConfig } from './config/config.js';
import { createStreamLogger, type Logger } from './core/logger.js';
import { ExecaProcessRunner } from './infrastructure/process/execa-process-runner.js';
import type { ProcessRunner } from './infrastructure/process/process-runner.js';
import { ClaudeCodeProvider } from './providers/claude-code/claude-code-provider.js';
import { CodexProvider } from './providers/codex/codex-provider.js';
import { CLAUDE_MODEL_OPTIONS } from './providers/claude-code/models.js';
import { codexModelsCachePath, readCodexModelOptions } from './providers/codex/models.js';
import type { ModelOption } from './providers/shared/model-options.js';
import { AgentRegistry } from './core/agent/registry.js';
import type { ApprovalHandler } from './orchestration/approvals.js';
import { WorkflowEngine } from './orchestration/orchestrator.js';
import {
  FileWorkflowRunStore,
  InMemoryWorkflowRunStore,
  type WorkflowRunStore,
} from './persistence/run-store.js';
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
import {
  FileRecordStore,
  InMemoryRecordStore,
  type RecordStore,
  type StoreIssue,
} from './persistence/record-store.js';
import {
  ArchivedOutputSchema,
  FeatureTaskStateSchema,
  type ArchivedOutput,
  type FeatureTaskState,
} from './workflows/feature/task-state.js';
import { defaultHarnessHome } from './config/settings.js';
import type { ReasoningEffort } from './core/agent/request.js';
import type { AgentProvider } from './core/agent/provider.js';
import {
  FileCancellationRequests,
  InMemoryCancellationRequests,
} from './persistence/cancellation.js';
import { QuickEditService } from './workflows/edit/quick-edit.js';
import { TaskService } from './workflows/tasks.js';
import { WorkspaceManager } from './workspace/manager.js';
import { ProviderAvailability } from './routing/availability.js';
import { CooldownSchema, RateLimitCooldowns, type Cooldown } from './routing/cooldowns.js';
import { TaskRouter } from './routing/router.js';

/**
 * Composition root. This is the only place that chooses concrete
 * implementations; everything else receives its dependencies explicitly.
 */
/** The built-in providers with a config block. */
export type ConfiguredProviderId = keyof HarnessConfig['providers'];

export interface Container {
  readonly config: HarnessConfig;
  /**
   * Uses `model` (null: the CLI's default) as a built-in provider's default model
   * from now on, for routing and for agent calls. Changes only this process.
   */
  setProviderModel(providerId: ConfiguredProviderId, model: string | null): void;
  /** Sets a provider's default reasoning effort for runs started from now on. */
  setProviderEffort(providerId: ConfiguredProviderId, effort: ReasoningEffort | null): void;
  /** Sets the commands write-mode Claude Code may run (`providers.claude-code.allowedTools`). */
  setClaudeAllowedTools(rules: readonly string[]): void;
  /** Models a person can pick for a built-in provider (may be empty). Reads only. */
  modelOptions(providerId: ConfiguredProviderId): Promise<readonly ModelOption[]>;
  /** Data directory outside repositories (global config, state, worktrees, logs). */
  readonly home: string;
  /** Start, resume, cancel, list and inspect tasks. */
  readonly taskService: TaskService;
  /** One agent call on a repository's checked-out branch, outside any task. */
  readonly quickEdits: QuickEditService;
  readonly logger: Logger;
  readonly processRunner: ProcessRunner;
  readonly agents: AgentRegistry;
  readonly runStore: WorkflowRunStore;
  /** Compact state per feature task, and the archive of verbose outputs. */
  readonly tasks: RecordStore<FeatureTaskState>;
  readonly archive: RecordStore<ArchivedOutput>;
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
  /** Chooses category, workflow, providers, models and budget for a task. */
  readonly router: TaskRouter;
  /** Providers recently rate-limited (shared across processes). */
  readonly cooldowns: RateLimitCooldowns;
}

export interface ContainerOverrides {
  readonly logger?: Logger;
  readonly processRunner?: ProcessRunner;
  /** The Codex model cache to read model options from (tests). */
  readonly codexModelsCache?: string;
  /** Replaces the built-in providers (tests register mock providers under the real ids). */
  readonly providers?: readonly AgentProvider[];
  readonly runStore?: WorkflowRunStore;
  readonly tasks?: RecordStore<FeatureTaskState>;
  readonly archive?: RecordStore<ArchivedOutput>;
  /** Absolute directory for task worktrees (overrides config). */
  readonly workspaceRoot?: string;
  /** Base directory for harness data outside repositories. Default ~/.orch.id. */
  readonly harnessHome?: string;
  readonly validationTrust?: ValidationTrustStore;
  readonly knowledge?: ProjectKnowledgeStore;
  readonly memoryApprovals?: MemoryApprovalStore;
  /** Decides workflow approval gates. Default: reject everything. */
  readonly approvals?: ApprovalHandler;
  readonly cooldowns?: RecordStore<Cooldown>;
  readonly now?: () => Date;
}

export function createContainer(
  config: HarnessConfig,
  overrides: ContainerOverrides = {},
): Container {
  const logger = overrides.logger ?? createStreamLogger({ level: config.logLevel });
  const processRunner = overrides.processRunner ?? new ExecaProcessRunner();

  const claude = config.providers['claude-code'];
  const codex = config.providers.codex;

  const agents = new AgentRegistry(
    overrides.providers ?? [
      new ClaudeCodeProvider({
        processRunner,
        defaultTimeoutMs: claude.timeoutMs,
        allowedTools: claude.allowedTools,
        ...(claude.executable !== undefined && { executable: claude.executable }),
        ...(claude.model !== undefined && { defaultModel: claude.model }),
        ...(claude.effort !== undefined && { defaultEffort: claude.effort }),
      }),
      new CodexProvider({
        processRunner,
        defaultTimeoutMs: codex.timeoutMs,
        skipGitRepoCheck: codex.skipGitRepoCheck,
        ...(codex.executable !== undefined && { executable: codex.executable }),
        ...(codex.model !== undefined && { defaultModel: codex.model }),
        ...(codex.effort !== undefined && { defaultEffort: codex.effort }),
      }),
    ],
  );

  const home = overrides.harnessHome ?? defaultHarnessHome();
  const git = new GitClient(processRunner, { executable: config.workspaces.gitExecutable });
  const workspaces = new WorkspaceManager({
    git,
    root: path.resolve(
      overrides.workspaceRoot ?? config.workspaces.root ?? path.join(home, 'worktrees'),
    ),
    ...(config.workspaces.branchPrefix !== undefined && {
      branchPrefix: config.workspaces.branchPrefix,
    }),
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

  const stateDir = path.resolve(config.persistence.directory ?? path.join(home, 'state'));
  const durable = config.persistence.backend === 'file';
  const onIssue = (issue: StoreIssue) => {
    logger.warn(`State record ${issue.id}: ${issue.problem} (${issue.action})`);
  };
  const runStore =
    overrides.runStore ??
    (durable ? new FileWorkflowRunStore(stateDir, { onIssue }) : new InMemoryWorkflowRunStore());
  const tasks =
    overrides.tasks ??
    (durable
      ? new FileRecordStore(path.join(stateDir, 'tasks'), {
          schema: FeatureTaskStateSchema,
          onIssue,
        })
      : new InMemoryRecordStore<FeatureTaskState>());
  const archive =
    overrides.archive ??
    (durable
      ? new FileRecordStore(path.join(stateDir, 'archive'), {
          schema: ArchivedOutputSchema,
          onIssue,
        })
      : new InMemoryRecordStore<ArchivedOutput>());
  const cancellations = durable
    ? new FileCancellationRequests(path.join(stateDir, 'cancel'))
    : new InMemoryCancellationRequests();
  const workflows = new WorkflowEngine({
    agents,
    store: runStore,
    cancellations,
    defaultAgent: config.defaultProvider,
    logger,
    workspaces,
    taskGraph: { workspaces, git, validation },
    ...(overrides.approvals && { approvals: overrides.approvals }),
  });

  const cooldowns = new RateLimitCooldowns(
    overrides.cooldowns ??
      (durable
        ? new FileRecordStore(path.join(stateDir, 'routing', 'cooldowns'), {
            schema: CooldownSchema,
            onIssue,
          })
        : new InMemoryRecordStore<Cooldown>()),
    overrides.now,
  );
  const router = new TaskRouter({
    config,
    agents,
    cooldowns,
    logger,
    availability: new ProviderAvailability({
      agents,
      cooldowns,
      cacheMs: config.routing.availability.cacheMs,
      ...(overrides.now && { now: overrides.now }),
    }),
  });

  const taskService = new TaskService({
    router,
    engine: workflows,
    workspaces,
    validation,
    validationTrust,
    git,
    config,
    tasks,
    archive,
    knowledge,
    memory,
    createContextBuilder,
  });

  const quickEdits = new QuickEditService({ agents, workspaces, git, logger });

  const setProviderModel = (providerId: ConfiguredProviderId, model: string | null): void => {
    const providerConfig: { model?: string | undefined } = config.providers[providerId];
    if (model === null) delete providerConfig.model;
    else providerConfig.model = model;
    const provider = agents.find(providerId);
    if (provider instanceof ClaudeCodeProvider || provider instanceof CodexProvider)
      provider.defaultModel = model ?? undefined;
  };

  const setProviderEffort = (
    providerId: ConfiguredProviderId,
    effort: ReasoningEffort | null,
  ): void => {
    const providerConfig: { effort?: ReasoningEffort | undefined } = config.providers[providerId];
    if (effort === null) delete providerConfig.effort;
    else providerConfig.effort = effort;
    const provider = agents.find(providerId);
    if (provider instanceof ClaudeCodeProvider || provider instanceof CodexProvider)
      provider.defaultEffort = effort ?? undefined;
  };

  const setClaudeAllowedTools = (rules: readonly string[]): void => {
    config.providers['claude-code'].allowedTools = [...rules];
    const provider = agents.find('claude-code');
    if (provider instanceof ClaudeCodeProvider) provider.allowedTools = [...rules];
  };

  const modelOptions = async (providerId: ConfiguredProviderId): Promise<readonly ModelOption[]> =>
    providerId === 'claude-code'
      ? CLAUDE_MODEL_OPTIONS
      : readCodexModelOptions(overrides.codexModelsCache ?? codexModelsCachePath());

  return {
    router,
    cooldowns,
    config,
    setProviderModel,
    setProviderEffort,
    setClaudeAllowedTools,
    modelOptions,
    home,
    taskService,
    quickEdits,
    logger,
    processRunner,
    agents,
    runStore,
    tasks,
    archive,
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
