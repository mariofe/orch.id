import { ContextBuilder } from '../../context/builder.js';
import type { ProjectKnowledgeStore } from '../../context/knowledge.js';
import type { ProjectMemoryManager } from '../../memory/store.js';
import { HeuristicTokenCounter } from '../../context/tokens.js';
import type { HarnessConfig } from '../../config/config.js';
import { HarnessError } from '../../core/errors.js';
import type { ApprovalHandler } from '../../orchestration/approvals.js';
import type { WorkflowEventListener } from '../../orchestration/events.js';
import type { WorkflowEngine, WorkflowRunResult } from '../../orchestration/orchestrator.js';
import {
  authorizeValidation,
  type ValidationApprover,
  type ValidationPlan,
  type ValidationTrustStore,
} from '../../validation/authorization.js';
import { formatCommand } from '../../validation/commands.js';
import { detectProject } from '../../validation/detect.js';
import { loadProjectConfig } from '../../validation/project-config.js';
import type { ValidationRunner } from '../../validation/runner.js';
import type { GitClient } from '../../workspace/git.js';
import type { WorkspaceCleanupPolicy } from '../../workspace/lifecycle.js';
import { detectRepository } from '../../workspace/repository.js';
import type { FeatureResult } from './schemas.js';
import {
  createFeatureWorkflow,
  type FeatureRole,
  type FeatureWorkflowOptions,
  type FeatureWorkspacePort,
} from './workflow.js';

export class FeatureWorkflowError extends HarnessError {
  readonly details: Record<string, unknown>;
  constructor(
    code: 'NO_VALIDATION_CONFIGURED' | 'VALIDATION_NOT_AUTHORIZED',
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(code, message);
    this.details = details;
  }
}

/**
 * Loads `.harness/config.json` from the BASE commit and authorizes its
 * commands (trust store or `approve`). Required validation is mandatory: with
 * no configured commands this throws, listing detected suggestions, and runs
 * nothing.
 */
export async function prepareFeatureValidation(options: {
  git: GitClient;
  repository: string;
  base: string;
  trustStore?: ValidationTrustStore;
  approve?: ValidationApprover;
}): Promise<ValidationPlan> {
  const { root } = await detectRepository(options.git, options.repository);
  const loaded = await loadProjectConfig({ directory: root, ref: options.base, git: options.git });
  if (!loaded || loaded.commands.length === 0) {
    const detection = await detectProject(root);
    const suggestions = detection.suggestions.map((c) => ({ id: c.id, kind: c.kind, run: c.run }));
    throw new FeatureWorkflowError(
      'NO_VALIDATION_CONFIGURED',
      `No validation commands in .harness/config.json at ${options.base}. Add them (and commit) first.` +
        (suggestions.length > 0
          ? ` Detected suggestions: ${detection.suggestions.map((c) => formatCommand(c)).join('; ')}`
          : ''),
      { suggestions },
    );
  }
  const auth = await authorizeValidation({
    repositoryRoot: root,
    commands: loaded.commands,
    source: 'project-config',
    origin: loaded.source,
    failFast: loaded.config.validation.failFast,
    ...(options.trustStore && { trustStore: options.trustStore }),
    ...(options.approve && { approve: options.approve }),
  });
  if (!auth.authorized) {
    throw new FeatureWorkflowError(
      'VALIDATION_NOT_AUTHORIZED',
      `The validation commands of ${root} were not approved: ${auth.request.commands.map((c) => c.display).join('; ')}`,
      { request: auth.request },
    );
  }
  return auth.plan;
}

export interface FeatureRunDependencies {
  readonly engine: WorkflowEngine;
  readonly workspaces: FeatureWorkspacePort;
  readonly validation: ValidationRunner;
  /** Defaults for agents, models, maxCorrections and context budgets. */
  readonly config?: HarnessConfig;
  /** Enables on-demand repository state in prompts (head, status, file list). */
  readonly git?: GitClient;
  /** Persistent project knowledge to offer agents. */
  readonly knowledge?: ProjectKnowledgeStore;
  /** Project memory (`.harness/` in the repository, read at the base commit). Needs `git`. */
  readonly memory?: ProjectMemoryManager;
  /** Overrides the builder made from `config.context` (one per run by default). */
  readonly contextBuilder?: ContextBuilder;
}

export interface FeatureRunOptions {
  readonly repository: string;
  /** Explicit base commit-ish for the worktree (and for reading validation config). */
  readonly base: string;
  readonly requirements: string;
  readonly title?: string;
  /** From `prepareFeatureValidation` (or `ValidationPlan.fromCode`). */
  readonly validationPlan: ValidationPlan;
  /** Decides the final human approval. Without it the run ends rejected. */
  readonly approve?: ApprovalHandler;
  readonly agents?: Partial<Record<FeatureRole, string>>;
  readonly models?: Partial<Record<FeatureRole, string>>;
  readonly maxCorrections?: number;
  readonly taskId?: string;
  /** Default `keep`: the branch is what you review and merge. */
  readonly cleanup?: WorkspaceCleanupPolicy;
  readonly signal?: AbortSignal;
  readonly onEvent?: WorkflowEventListener;
  readonly workflowOptions?: Pick<
    FeatureWorkflowOptions,
    'timeouts' | 'maxDiffChars' | 'commitAuthor' | 'continueImplementationSession'
  >;
}

/** A ContextBuilder with the configured budgets (defaults without config). */
export function contextBuilderFromConfig(config?: HarnessConfig): ContextBuilder {
  if (!config) return new ContextBuilder();
  return new ContextBuilder({
    counter: new HeuristicTokenCounter(config.context.charsPerToken),
    budget: { maxTokens: config.context.maxTokens, categories: config.context.categories },
    roleBudgets: config.context.roles,
  });
}

/** Runs the feature-development workflow in a new isolated workspace. */
export async function runFeatureWorkflow(
  deps: FeatureRunDependencies,
  options: FeatureRunOptions,
): Promise<WorkflowRunResult<FeatureResult>> {
  const defaults = deps.config?.featureWorkflow;
  const maxCorrections = options.maxCorrections ?? defaults?.maxCorrections;
  const workflow = createFeatureWorkflow({
    workspaces: deps.workspaces,
    validation: { runner: deps.validation, plan: options.validationPlan },
    agents: definedOnly({ ...defaults?.agents, ...options.agents }),
    models: definedOnly({ ...defaults?.models, ...options.models }),
    ...(maxCorrections !== undefined && { maxCorrections }),
    ...options.workflowOptions,
    context: {
      builder: deps.contextBuilder ?? contextBuilderFromConfig(deps.config),
      ...(deps.git && { git: deps.git }),
      ...(deps.knowledge && { knowledge: deps.knowledge }),
      ...(deps.memory && { memory: deps.memory }),
      ...(deps.config && { maxTaskRecords: deps.config.memory.maxTaskRecordsInContext }),
    },
  });
  return deps.engine.run(
    workflow,
    {
      requirements: options.requirements,
      ...(options.title !== undefined && { title: options.title }),
    },
    {
      allowWrite: true,
      workspace: {
        repository: options.repository,
        base: options.base,
        description: options.title ?? options.requirements.slice(0, 40),
        cleanup: options.cleanup ?? 'keep',
        ...(options.taskId !== undefined && { taskId: options.taskId }),
      },
      ...(options.approve && { approvals: options.approve }),
      ...(options.signal && { signal: options.signal }),
      ...(options.onEvent && { onEvent: options.onEvent }),
    },
  );
}

function definedOnly(
  value: Partial<Record<FeatureRole, string | undefined>>,
): Partial<Record<FeatureRole, string>> {
  const result: Partial<Record<FeatureRole, string>> = {};
  for (const [role, id] of Object.entries(value) as [FeatureRole, string | undefined][]) {
    if (id !== undefined) result[role] = id;
  }
  return result;
}
