import { randomUUID } from 'node:crypto';
import { mkdir, readdir, realpath, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { stripVTControlCharacters } from 'node:util';

import { z } from 'zod';
import type { MemoryUpdate } from '../memory/updates.js';
import type { MemoryPreview } from '../memory/store.js';

import { GLOBAL_CONFIG_FILE, loadConfigWithSources, type HarnessConfig } from '../config/config.js';
import {
  DEFAULT_AGENTS,
  ModelNameSchema,
  ROLES_OF,
  WORKFLOW_KINDS,
  WorkflowSettingsSchema,
  type WorkflowKind,
  type WorkflowRole,
} from '../config/settings.js';
import type { ConfiguredProviderId, Container } from '../container.js';
import { ContextSanitizer } from '../context/sanitize.js';
import type { AgentCapabilities } from '../core/agent/provider.js';
import type { TokenUsage } from '../core/agent/response.js';
import { REASONING_EFFORTS, type ReasoningEffort } from '../core/agent/request.js';
import {
  EFFORT_GUIDE,
  RECOMMENDATION_REASONS,
  RECOMMENDED_EFFORTS,
  RECOMMENDED_QUICK_EDIT_EFFORT,
} from '../config/efforts.js';
import { COMMAND_PRESETS, CommandRuleError, parseCommandRules } from '../config/command-rules.js';
import { HarnessError } from '../core/errors.js';
import { buildReport } from '../evaluation/report.js';
import { loadResults, RESULTS_FILE } from '../evaluation/results.js';
import { PricingTable } from '../costs/pricing.js';
import { runCostReport } from '../costs/report.js';
import { budgetUsage } from '../orchestration/budget.js';
import { readCheckout, readHandoff } from './handoff.js';
import { listDashboardSkills } from './skills.js';
import {
  ModelConfigError,
  parseEffort,
  parseModelName,
  revealCommand,
  writeProviderEffort,
  writeProviderModel,
  writeRoleDefaults,
  writeAllPhaseAgents,
  writeClaudeAllowedTools,
} from './model-config.js';
import type { WorkflowEvent } from '../orchestration/events.js';
import { isTerminal } from '../orchestration/state-machine.js';
import { FileRecordStore } from '../persistence/record-store.js';
import type { WorkflowRunState } from '../persistence/run-store.js';
import { decodeSession, fallbackProviderId } from '../routing/fallback-provider.js';
import { TaskRouter } from '../routing/router.js';
import { loadProjectConfig } from '../validation/project-config.js';
import type { FeatureTaskState } from '../workflows/feature/task-state.js';
import {
  ArchitectResultSchema,
  ArchitectureProposalSchema,
  CritiqueSchema,
} from '../workflows/architect/schemas.js';
import { architectOutcome } from '../workflows/architect/outcome.js';
import { developmentOutcome, reviewConclusion } from '../workflows/feature/outcome.js';
import { ChangeSnapshotSchema } from '../workflows/feature/schemas.js';
import type { TaskResult, TaskRunHooks } from '../workflows/tasks.js';
import {
  DirectoryError,
  listDirectory,
  resolveUserPath,
  searchRepositories,
  type DirectoryEntry,
  type DirectoryListing,
  type RepositorySearch,
  type SearchLimits,
} from './directories.js';
import type {
  AgentMetrics,
  Decision,
  EffortGuide,
  DecisionRequest,
  LogLine,
  MemoryRequest,
  Metrics,
  ModelSettings,
  Overview,
  Project,
  ProjectBranches,
  ProjectCheckout,
  QuickEditConversation,
  QuickEditStart,
  QuickEditTurn,
  TaskDetail,
  TaskDiff,
  TaskHandoff,
  TaskRequest,
  TaskRow,
} from './types.js';

const ProjectSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().min(1).max(100),
  root: z.string(),
});
const MAX_LOG_LINES = 800;
const MAX_LOG_CHARS = 5000;
const MAX_DIFF_CHARS = 500_000;
const RETAINED_JOBS = 60;

export class DashboardError extends HarnessError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super('DASHBOARD_ERROR', message);
  }
}

interface Job {
  row: TaskRow;
  requirements: string;
  request?: TaskRequest;
  controller: AbortController;
  logs: LogLine[];
  nextLine: number;
  settled: boolean;
  execution?: Promise<void>;
  decision?: { request: DecisionRequest; answer: (decision: Decision) => void };
  result?: TaskResult;
}

interface QuickEditJob {
  id: string;
  projectId: string;
  providerId: string;
  model: string | null;
  /** The provider session to continue; set only after a successful turn. */
  sessionId: string | undefined;
  running: boolean;
  turns: QuickEditTurn[];
  controller: AbortController;
  execution?: Promise<void>;
}

export class DashboardService {
  readonly #projects: FileRecordStore<Project>;
  readonly #memoryProposals = new Map<
    string,
    { projectId: string; update: MemoryUpdate; preview: MemoryPreview }
  >();
  readonly #jobs = new Map<string, Job>();
  readonly #edits = new Map<string, QuickEditJob>();
  readonly #listeners = new Set<(taskId: string | null) => void>();
  readonly #sanitize = new ContextSanitizer();
  readonly #userHome: string;
  readonly #pricing: PricingTable;
  readonly #searchLimits: Partial<SearchLimits>;
  readonly #configPath: string | undefined;
  /** The orch.id checkout this code runs from (src/ and dist/ are both two levels down). */
  readonly #harnessRoot: Promise<string | null>;

  constructor(
    private readonly container: Container,
    options: {
      userHome?: string;
      searchLimits?: Partial<SearchLimits>;
      /** `--config` given to the dashboard, layered over the global file. */
      configPath?: string;
      /** The orch.id checkout the dashboard never changes; default: where this code runs from. */
      harnessRoot?: string | null;
    } = {},
  ) {
    this.#userHome = path.resolve(options.userHome ?? os.homedir());
    this.#configPath = options.configPath;
    this.#harnessRoot =
      options.harnessRoot === null
        ? Promise.resolve(null)
        : realpath(options.harnessRoot ?? fileURLToPath(new URL('../..', import.meta.url))).catch(
            () => null,
          );
    this.#searchLimits = options.searchLimits ?? {};
    this.#pricing = new PricingTable(container.config.pricing);
    this.#projects = new FileRecordStore(path.join(container.home, 'dashboard', 'projects'), {
      schema: ProjectSchema,
    });
  }

  safeText(text: string): string {
    return this.#sanitize.sanitize(text).text;
  }

  subscribe(listener: (taskId: string | null) => void): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #notify(taskId: string | null = null): void {
    for (const listener of this.#listeners) listener(taskId);
  }

  async project(id: string): Promise<Project> {
    if (!z.uuid().safeParse(id).success) throw new DashboardError(404, 'Project not found');
    const record = await this.#projects.get(id);
    if (!record) throw new DashboardError(404, 'Project not found');
    return record.data;
  }

  async skills(id: string) {
    const project = await this.project(id);
    const skills = await listDashboardSkills(project.root, this.#userHome);
    return skills.map((skill) => ({ ...skill, description: this.safeText(skill.description) }));
  }

  /**
   * A project the dashboard may change: anything but the orch.id checkout it runs
   * from. Tasks, quick edits, branch switches and memory edits there would change the
   * running dashboard, so they're refused; viewing stays possible.
   */
  async #editableProject(id: string): Promise<Project> {
    const project = await this.project(id);
    if (project.root === (await this.#harnessRoot))
      throw new DashboardError(
        409,
        'The dashboard doesn’t change orch.id itself. Use the CLI or your editor for that.',
      );
    return project;
  }

  /** The branch checked out in the project's own checkout. */
  async checkout(id: string): Promise<ProjectCheckout> {
    const project = await this.project(id);
    const checkout = await readCheckout(this.container.git, project.root, (branch) =>
      this.container.workspaces.isTaskBranch(project.root, branch),
    );
    return project.root === (await this.#harnessRoot)
      ? { ...checkout, switchable: false }
      : checkout;
  }

  /** Lists the subdirectories of a directory (default: the user's home) for the project picker. */
  async browseDirectories(directory?: string): Promise<DirectoryListing> {
    const listing = await listDirectory(directory ?? this.#userHome, this.#userHome).catch(
      rethrowDirectoryError,
    );
    const added = await this.#projectRoots();
    return {
      ...listing,
      entries: listing.entries.map((entry) => withProject(entry, added)),
    };
  }

  /** Finds Git repositories under the user's home whose folder name matches the query. */
  async findRepositories(query: string, signal?: AbortSignal): Promise<RepositorySearch> {
    const search = await searchRepositories(query, [this.#userHome], {
      limits: this.#searchLimits,
      ...(signal && { signal }),
    });
    const added = await this.#projectRoots();
    return { ...search, results: search.results.map((entry) => withProject(entry, added)) };
  }

  async #projectRoots(): Promise<Map<string, string>> {
    return new Map((await this.#projects.list()).map(({ data }) => [data.root, data.id]));
  }

  async addProject(input: string, name?: string): Promise<Project> {
    let directory: string;
    try {
      directory = resolveUserPath(input, this.#userHome);
    } catch {
      throw new DashboardError(400, 'Enter an absolute path to a local Git repository');
    }
    const info = await this.container.workspaces.detect(directory);
    if (info.isWorktree)
      throw new DashboardError(400, 'Register the main checkout of the repository');
    const root = await realpath(info.root);
    const projects = await this.#projects.list();
    const found = projects.find(({ data }) => data.root === root);
    if (found) return found.data;
    const project = ProjectSchema.parse({
      id: randomUUID(),
      root,
      name: name ?? path.basename(root).slice(0, 100),
    });
    await this.#projects.put(project.id, project);
    this.#notify();
    return project;
  }

  async renameProject(id: string, name: string): Promise<Project> {
    const current = await this.project(id);
    const project = ProjectSchema.parse({ ...current, name });
    await this.#projects.put(id, project);
    this.#notify();
    return project;
  }

  async removeProject(id: string): Promise<void> {
    await this.project(id);
    if ([...this.#jobs.values()].some((job) => job.row.projectId === id && !job.settled)) {
      throw new DashboardError(
        409,
        'Wait for this project’s dashboard tasks to finish or cancel them first',
      );
    }
    await this.#projects.delete(id);
    for (const [taskId, job] of this.#jobs) {
      if (job.row.projectId === id) this.#jobs.delete(taskId);
    }
    this.#notify();
  }

  async inspectProject(id: string) {
    return this.container.taskService.inspectProject((await this.project(id)).root);
  }

  async providerHealth(): Promise<Overview['providers']> {
    return Promise.all(this.#providers().map((provider) => this.#checkProvider(provider)));
  }

  async providerStatus(id: string): Promise<Overview['providers'][number]> {
    const provider = this.#providers().find((candidate) => candidate.id === id);
    if (!provider) throw new DashboardError(404, 'Provider not found');
    return this.#checkProvider(provider);
  }

  async #checkProvider(provider: Overview['providers'][number]) {
    const health = await this.container.agents
      .get(provider.id)
      .checkHealth?.(AbortSignal.timeout(10_000))
      .catch(() => undefined);
    return { ...provider, ...(health && { health }) };
  }

  async providerUsage(id: string) {
    if (!this.#providers().some((provider) => provider.id === id)) {
      throw new DashboardError(404, 'Provider not found');
    }
    const agent = this.container.agents.get(id);
    if (!agent.readUsageLimits)
      throw new DashboardError(409, 'This provider does not expose usage limits');
    return agent.readUsageLimits(AbortSignal.timeout(13_000));
  }

  /**
   * The models agents use, from the config file as it is now (so an edit
   * shows without a restart), with warnings when none are set.
   */
  /** The file the dashboard edits: `--config` if given (it wins over the global file). */
  #configFile(): string {
    return this.#configPath ?? path.join(this.container.home, GLOBAL_CONFIG_FILE);
  }

  /**
   * Sets a provider's default model in the config file and uses it here at once,
   * for tasks started from now on. `model` null (or empty) removes it.
   */
  async setProviderModel(providerId: string, input: unknown): Promise<ModelSettings> {
    const ids = Object.keys(this.container.config.providers);
    if (!ids.includes(providerId) || !this.container.agents.has(providerId)) {
      throw new DashboardError(404, `Unknown provider "${providerId}"`);
    }
    const id = providerId as ConfiguredProviderId;
    try {
      const model = parseModelName(input);
      const allowed = this.container.agents.get(id).capabilities.models;
      if (model !== null && allowed && !allowed.includes(model)) {
        throw new ModelConfigError(400, `${id} accepts only: ${allowed.join(', ')}`);
      }
      await writeProviderModel(this.#configFile(), id, model);
      const effective = (
        await loadConfigWithSources({
          home: this.container.home,
          ...(this.#configPath !== undefined && { configPath: this.#configPath }),
        })
      ).config.providers[id].model;
      this.container.setProviderModel(id, effective ?? null);
    } catch (error) {
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    return this.modelSettings();
  }

  /**
   * Sets the shell commands write-mode Claude Code may run, in the config file, and
   * uses them here at once. Only `Bash(command)` rules; an empty list removes them.
   */
  async setAllowedCommands(input: unknown): Promise<ModelSettings> {
    try {
      const rules = parseCommandRules(input);
      await writeClaudeAllowedTools(this.#configFile(), rules);
      const effective = (
        await loadConfigWithSources({
          home: this.container.home,
          ...(this.#configPath !== undefined && { configPath: this.#configPath }),
        })
      ).config.providers['claude-code'].allowedTools;
      this.container.setClaudeAllowedTools(effective);
    } catch (error) {
      if (error instanceof CommandRuleError) throw new DashboardError(400, error.message);
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    return this.modelSettings();
  }

  /**
   * Sets a provider's default reasoning effort in the config file and uses it
   * here at once, like `setProviderModel`. Null (or empty) removes it.
   */
  async setProviderEffort(providerId: string, input: unknown): Promise<ModelSettings> {
    const ids = Object.keys(this.container.config.providers);
    if (!ids.includes(providerId) || !this.container.agents.has(providerId)) {
      throw new DashboardError(404, `Unknown provider "${providerId}"`);
    }
    const id = providerId as ConfiguredProviderId;
    try {
      const effort = this.#checkEffort(this.container.agents.get(id), parseEffort(input));
      await writeProviderEffort(this.#configFile(), id, effort);
      const effective = (
        await loadConfigWithSources({
          home: this.container.home,
          ...(this.#configPath !== undefined && { configPath: this.#configPath }),
        })
      ).config.providers[id].effort;
      this.container.setProviderEffort(id, effective ?? null);
    } catch (error) {
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    return this.modelSettings();
  }

  /** Refuses an effort the provider can't take (fail closed, as `executeAgent` would). */
  #checkEffort(
    provider:
      { readonly displayName: string; readonly capabilities: AgentCapabilities } | undefined,
    effort: ReasoningEffort | null,
  ): ReasoningEffort | null {
    if (effort === null || !provider) return effort;
    const allowed = provider.capabilities.reasoningEfforts ?? [];
    if (!allowed.includes(effort)) {
      throw new ModelConfigError(
        400,
        allowed.length === 0
          ? `${provider.displayName} has no reasoning effort setting`
          : `${provider.displayName} accepts these reasoning efforts: ${allowed.join(', ')}`,
      );
    }
    return effort;
  }

  #effortGuide(): EffortGuide {
    return {
      levels: REASONING_EFFORTS.map((value) => ({ value, ...EFFORT_GUIDE[value] })),
      recommended: { ...RECOMMENDED_EFFORTS },
      reasons: { ...RECOMMENDATION_REASONS },
      quickEdit: RECOMMENDED_QUICK_EDIT_EFFORT,
    };
  }

  async setPhaseDefault(
    scope: 'defaults' | WorkflowKind,
    role: WorkflowRole,
    agent: string | null,
    input: unknown,
    effortInput: unknown = null,
  ): Promise<ModelSettings> {
    if (scope !== 'defaults' && !ROLES_OF[scope].includes(role))
      throw new DashboardError(400, `${role} is not a phase of ${scope}`);
    const provider = agent === null ? undefined : this.container.agents.find(agent);
    if (agent !== null && (!provider || agent.startsWith('fallback-')))
      throw new DashboardError(400, `Unknown agent "${agent}"`);
    try {
      const model = parseModelName(input);
      const allowed = provider?.capabilities.models;
      if (model !== null && allowed && !allowed.includes(model))
        throw new ModelConfigError(
          400,
          `${agent ?? 'The agent'} accepts only: ${allowed.join(', ')}`,
        );
      const inheritedAgent =
        provider ??
        this.container.agents.find(
          (scope === 'defaults'
            ? undefined
            : this.container.config.workflows[scope]?.agents?.[role]) ??
            this.container.config.workflows.defaults?.agents?.[role] ??
            DEFAULT_AGENTS[role],
        );
      const effort = this.#checkEffort(inheritedAgent, parseEffort(effortInput));
      await writeRoleDefaults(this.#configFile(), scope, role, agent, model, effort);
      const current = (
        await loadConfigWithSources({
          home: this.container.home,
          ...(this.#configPath !== undefined && { configPath: this.#configPath }),
        })
      ).config.workflows[scope];
      let settings = { ...this.container.config.workflows[scope] };
      for (const field of ['agents', 'models', 'efforts'] as const) {
        const { [field]: previous, ...otherSettings } = settings;
        const { [role]: _removed, ...inherited } = previous ?? {};
        const resolved = current?.[field]?.[role];
        const values = resolved === undefined ? inherited : { ...previous, [role]: resolved };
        settings =
          Object.keys(values).length === 0 ? otherSettings : { ...settings, [field]: values };
      }
      this.container.config.workflows[scope] = settings;
    } catch (error) {
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    return this.modelSettings();
  }

  async setAllPhaseAgents(agent: string): Promise<ModelSettings> {
    if (
      !Object.hasOwn(this.container.config.providers, agent) ||
      !this.container.agents.find(agent)
    )
      throw new DashboardError(400, `Unknown agent "${agent}"`);
    const loadOptions = {
      home: this.container.home,
      ...(this.#configPath !== undefined && { configPath: this.#configPath }),
    };
    try {
      const { config } = await loadConfigWithSources(loadOptions);
      await writeAllPhaseAgents(this.#configFile(), agent, config.workflows);
      const { config: saved } = await loadConfigWithSources(loadOptions);
      for (const scope of ['defaults', ...WORKFLOW_KINDS] as const) {
        const {
          agents: _agents,
          models: _models,
          efforts: _efforts,
          ...otherSettings
        } = this.container.config.workflows[scope] ?? {};
        this.container.config.workflows[scope] = { ...otherSettings, ...saved.workflows[scope] };
      }
    } catch (error) {
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    return this.modelSettings();
  }

  /** Shows the config file (or its folder) in the system file manager. */
  async revealConfig(): Promise<void> {
    const file = this.#configFile();
    const exists = await stat(file).then(
      (s) => s.isFile(),
      () => false,
    );
    if (!exists) await mkdir(path.dirname(file), { recursive: true });
    const { command, args } = revealCommand(process.platform, file, exists);
    const result = await this.container.processRunner
      .run({ command, args, cwd: path.dirname(file), timeoutMs: 10_000 })
      .catch(() => undefined);
    // explorer.exe exits 1 even when it worked.
    if (!result || (result.exitCode !== 0 && process.platform !== 'win32')) {
      throw new DashboardError(500, `Couldn't open the file manager; the file is ${file}`);
    }
  }

  async modelSettings(): Promise<ModelSettings> {
    const file = this.#configFile();
    const exists = await stat(file).then(
      (s) => s.isFile(),
      () => false,
    );
    let config: HarnessConfig | undefined;
    let error: string | null = null;
    try {
      config = (
        await loadConfigWithSources({
          home: this.container.home,
          ...(this.#configPath !== undefined && { configPath: this.#configPath }),
        })
      ).config;
    } catch (cause) {
      error = this.safeText(cause instanceof Error ? cause.message : String(cause));
    }
    const running = this.container.config;
    const current = config ?? running;
    const ids = Object.keys(current.providers) as (keyof HarnessConfig['providers'])[];
    const providers = await Promise.all(
      ids
        .filter((id) => this.container.agents.has(id))
        .map(async (id) => {
          const allowed = this.container.agents.get(id).capabilities.models;
          const options = (await this.container.modelOptions(id).catch(() => []))
            .filter(
              (o) =>
                ModelNameSchema.safeParse(o.value).success &&
                (!allowed || allowed.includes(o.value)),
            )
            .map((o) => {
              const known = this.container.agents.get(id).capabilities.reasoningEfforts ?? [];
              const levels = o.efforts?.filter((e): e is ReasoningEffort =>
                (known as readonly string[]).includes(e),
              );
              return {
                value: o.value,
                label: this.safeText(o.label),
                description: this.safeText(o.description),
                ...(levels && levels.length > 0 && { efforts: levels }),
                ...(o.defaultEffort !== undefined &&
                  (REASONING_EFFORTS as readonly string[]).includes(o.defaultEffort) && {
                    defaultEffort: o.defaultEffort,
                  }),
              };
            });
          const efforts = this.container.agents.get(id).capabilities.reasoningEfforts ?? [];
          return {
            id,
            name: this.container.agents.get(id).displayName,
            model: current.providers[id].model ?? null,
            effort: current.providers[id].effort ?? null,
            efforts,
            options,
          };
        }),
    );
    const roleModels = (c: HarnessConfig) =>
      (['defaults', ...WORKFLOW_KINDS] as const).flatMap((scope) =>
        Object.entries(c.workflows[scope]?.models ?? {}).map(([role, model]) => ({
          scope,
          role,
          model,
        })),
      );
    const phaseDefaults = (c: HarnessConfig): ModelSettings['phaseDefaults'] =>
      Object.fromEntries(
        (['defaults', ...WORKFLOW_KINDS] as const).map((scope) => [
          scope,
          {
            agents: c.workflows[scope]?.agents ?? {},
            models: c.workflows[scope]?.models ?? {},
            efforts: c.workflows[scope]?.efforts ?? {},
          },
        ]),
      );
    const models = (c: HarnessConfig) =>
      JSON.stringify([
        ids.map((id) => [c.providers[id].model ?? null, c.providers[id].effort ?? null]),
        phaseDefaults(c),
        c.providers['claude-code'].allowedTools,
      ]);
    const shown = this.#displayPath(file);
    const warnings: string[] = [];
    if (!exists && this.#configPath === undefined) {
      warnings.push(
        `No config file at ${shown}: every agent runs on its CLI's default model, often the most capable and most expensive one.`,
      );
    }
    for (const p of providers) {
      if (p.model === null && exists)
        warnings.push(`${p.name} has no model set: it runs on its CLI's default model.`);
    }
    return {
      configFile: shown,
      exists,
      error,
      restartNeeded: config !== undefined && models(config) !== models(running),
      providers,
      roleModels: roleModels(current),
      phaseDefaults: phaseDefaults(current),
      commands: {
        rules: [...current.providers['claude-code'].allowedTools],
        presets: COMMAND_PRESETS.map((preset) => ({ ...preset, rules: [...preset.rules] })),
      },
      effortGuide: this.#effortGuide(),
      warnings,
    };
  }

  #displayPath(file: string): string {
    const relative = path.relative(this.#userHome, file);
    return relative && !relative.startsWith('..') && !path.isAbsolute(relative)
      ? path.join('~', relative)
      : file;
  }

  #providers(): Overview['providers'] {
    return this.container.agents
      .list()
      .filter((agent) => !agent.id.startsWith('fallback-'))
      .map((agent) => ({
        id: agent.id,
        name: agent.displayName,
        models: agent.capabilities.models,
        efforts: agent.capabilities.reasoningEfforts ?? [],
      }));
  }

  async overview(projectId?: string): Promise<Overview> {
    const harnessRoot = await this.#harnessRoot;
    const projects = (await this.#projects.list())
      .map(({ data }) => (data.root === harnessRoot ? { ...data, harness: true } : data))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (projectId !== undefined && !projects.some((project) => project.id === projectId)) {
      throw new DashboardError(404, 'Project not found');
    }
    const selected = new Map(
      projects
        .filter((project) => projectId === undefined || project.id === projectId)
        .map((project) => [project.root, project.id]),
    );
    if (selected.size === 0)
      return {
        projects,
        roles: ROLES_OF,
        tasks: [],
        providers: this.#providers(),
        effortGuide: this.#effortGuide(),
        metrics: metrics([], this.#agentMetrics([], true)),
      };
    const [summaries, records, runs] = await Promise.all([
      this.container.taskService.list(),
      this.container.tasks.list(),
      this.container.runStore.list(),
    ]);
    const repositories = new Map(records.map(({ data }) => [data.taskId, data.options.repository]));
    const tasks = new Map<string, TaskRow>();
    for (const summary of summaries) {
      const repository = repositories.get(summary.taskId);
      const projectId = repository === undefined ? undefined : selected.get(repository);
      if (projectId !== undefined) tasks.set(summary.taskId, { ...summary, projectId });
    }
    for (const job of this.#jobs.values()) {
      if (![...selected.values()].includes(job.row.projectId)) continue;
      const saved = tasks.get(job.row.taskId);
      if (saved && job.settled) continue;
      tasks.set(job.row.taskId, {
        ...job.row,
        ...(job.decision && { status: 'awaiting-approval' }),
        ...(saved && { branch: saved.branch, runId: saved.runId }),
      });
    }
    const rows = [...tasks.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const knownRuns = new Set(rows.map(({ runId }) => runId));
    const projectRuns = runs.filter((run) => knownRuns.has(run.runId));
    return {
      projects,
      roles: ROLES_OF,
      tasks: rows,
      providers: this.#providers(),
      effortGuide: this.#effortGuide(),
      metrics: metrics(projectRuns, this.#agentMetrics(projectRuns, true)),
    };
  }

  #agentMetrics(runs: readonly WorkflowRunState[], includeRegistered: boolean): AgentMetrics[] {
    const windows = this.container.config.context.compaction.contextWindows;
    const windowFor = (id: string, usage?: TokenUsage) =>
      (Object.hasOwn(windows, id) ? windows[id] : undefined) ??
      usage?.contextWindowTokens ??
      this.container.agents.find(id)?.capabilities.contextWindowTokens ??
      null;
    const entries = new Map<string, AgentMetrics>();
    const row = (id: string) => {
      const current = entries.get(id);
      if (current) return current;
      const created: AgentMetrics = {
        id,
        label: this.#agentLabel(id),
        calls: 0,
        durationMs: 0,
        tokens: 0,
        measured: 0,
        context: { windowTokens: windowFor(id), remainingTokens: null, measuredAt: null },
      };
      entries.set(id, created);
      return created;
    };

    if (includeRegistered) {
      for (const { id } of this.#providers()) row(id);
    }
    for (const run of runs) {
      for (const attempt of run.attempts) {
        const { agent } = attempt;
        if (!agent) continue;
        // Routed fallback sessions identify the provider that actually did the work.
        const owner =
          agent.providerId.startsWith('fallback-') && agent.sessionId
            ? decodeSession(agent.sessionId)?.providerId
            : undefined;
        const id = owner ?? agent.providerId;
        const data = row(id);
        data.calls += 1;
        data.durationMs += Math.max(
          0,
          Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt),
        );
        if (!agent.usage) continue;
        const used =
          agent.usage.contextUsedTokens === undefined
            ? agent.usage.inputTokens + agent.usage.outputTokens
            : agent.usage.contextUsedTokens;
        if (used === null) continue;
        data.measured += 1;
        data.tokens += used;
        if (data.context.measuredAt !== null && data.context.measuredAt >= attempt.finishedAt)
          continue;
        const window = windowFor(id, agent.usage);
        data.context = {
          windowTokens: window,
          remainingTokens: window === null ? null : Math.max(0, window - used),
          measuredAt: attempt.finishedAt,
        };
      }
    }
    return [...entries.values()].sort((a, b) => b.calls - a.calls || a.id.localeCompare(b.id));
  }

  async start(input: TaskRequest): Promise<TaskRow> {
    const project = await this.#editableProject(input.projectId);
    const id = `task-${randomUUID()}`;
    const job = this.#job(
      {
        taskId: id,
        runId: id,
        projectId: project.id,
        title: input.title ?? input.requirements.split('\n')[0]?.slice(0, 120) ?? 'Task',
        workflow: input.workflow,
        status: 'pending',
        activity: 'running',
        stage: 'routing',
        branch: null,
        updatedAt: new Date().toISOString(),
      },
      input.requirements,
      input,
    );
    this.#execute(job, async (hooks) => {
      const projectConfig = await loadProjectConfig({ directory: project.root });
      const decision = await this.container.router.route({
        text: input.requirements,
        repository: project.root,
        workflows: input.workflow === 'auto' ? WORKFLOW_KINDS : [input.workflow],
        project: {
          ...(projectConfig?.config.workflows && { workflows: projectConfig.config.workflows }),
          ...(projectConfig?.config.routing && { routing: projectConfig.config.routing }),
        },
        execution: (kind) => {
          const applies = (role: string) => ROLES_OF[kind].some((candidate) => role === candidate);
          const agents = Object.fromEntries(
            Object.entries(input.settings.agents ?? {}).filter(([role]) => applies(role)),
          );
          const models = Object.fromEntries(
            Object.entries(input.settings.models ?? {}).filter(([role]) => applies(role)),
          );
          const efforts = Object.fromEntries(
            Object.entries(input.settings.efforts ?? {}).filter(([role]) => applies(role)),
          );
          return { [kind]: WorkflowSettingsSchema.parse({ agents, models, efforts }) };
        },
        signal: job.controller.signal,
      });
      job.controller.signal.throwIfAborted();
      TaskRouter.assertRunnable(decision);
      job.row = { ...job.row, workflow: decision.workflow };
      this.#log(
        job,
        'routing',
        'harness',
        `Selected ${decision.workflow} (${decision.categoryReason}) · ${decision.roles.map((role) => `${role.role}: ${role.preferred}`).join(', ')}`,
      );
      const common = {
        repository: project.root,
        settings: decision.settings,
        routing: decision.stored,
        ...hooks,
        ...(input.base && { base: input.base }),
      };
      if (decision.workflow === 'review') {
        return this.container.taskService.review({
          ...common,
          runId: id,
          focus: input.requirements,
          ...(input.title && { title: input.title }),
        });
      }
      const options = {
        ...common,
        taskId: id,
        requirements: input.requirements,
        ...(input.title && { title: input.title }),
      };
      if (decision.workflow === 'architect') return this.container.taskService.architect(options);
      return this.container.taskService.start(decision.workflow, {
        ...options,
        ...(input.stayOnBranch && { stayOnBranch: true }),
      });
    });
    return job.row;
  }

  async resume(id: string): Promise<TaskRow> {
    const { row, task } = await this.detail(id);
    if (
      !task ||
      (row.activity !== 'interrupted' && row.activity !== 'awaiting-approval') ||
      this.#jobs.get(id)?.settled === false
    ) {
      throw new DashboardError(409, 'Only interrupted or paused tasks can be resumed');
    }
    await this.#editableProject(row.projectId);
    const job = this.#job(
      { ...row, activity: 'running', status: 'pending' },
      task.requirements.text,
    );
    this.#execute(job, (hooks) => this.container.taskService.resume(id, hooks));
    return job.row;
  }

  /**
   * Starts a new task with a failed or canceled task's request, workflow, providers,
   * models and base commit. The original task, its branch and worktree are kept.
   */
  async retry(id: string): Promise<TaskRow> {
    const { row, task: savedTask } = await this.detail(id);
    const job = this.#jobs.get(id);
    if ((row.status !== 'failed' && row.status !== 'canceled') || job?.settled === false)
      throw new DashboardError(409, 'Only failed or canceled tasks can be retried');
    await this.#editableProject(row.projectId);
    // Setup can fail before the workflow writes its first checkpoint.
    if (job?.request && !savedTask) return this.start(job.request);
    const { task, project } = await this.#storedTask(id);
    const workspace = task.workspace && (await this.container.workspaces.get(task.taskId));
    if (workspace?.existingBranch) {
      const checkout = await this.container.workspaces.detect(project.root);
      if (checkout.branch !== workspace.branch)
        throw new DashboardError(409, `Switch to ${workspace.branch} to retry this task.`);
    }
    return this.start({
      projectId: project.id,
      ...(task.requirements.title !== null && { title: task.requirements.title }),
      requirements: task.requirements.text,
      workflow: task.options.workflow,
      base: workspace?.existingBranch ? 'HEAD' : (task.baseCommit ?? task.options.base),
      ...(workspace?.existingBranch && { stayOnBranch: true }),
      settings: {
        agents: task.options.agents,
        models: task.options.models,
        efforts: task.options.efforts,
      },
    });
  }

  async cancel(id: string): Promise<void> {
    const job = this.#jobs.get(id);
    if (job && !job.settled) {
      job.controller.abort(new Error('Canceled from dashboard'));
      this.#notify(id);
      return;
    }
    await this.#storedTask(id);
    await this.container.taskService.cancel(id);
    this.#notify(id);
  }

  decide(taskId: string, requestId: string, decision: Decision): void {
    const pending = this.#jobs.get(taskId)?.decision;
    if (pending?.request.id !== requestId)
      throw new DashboardError(409, 'This approval is no longer pending');
    if (decision === 'defer' && pending.request.kind !== 'workflow') {
      throw new DashboardError(400, 'Validation authorization must be approved or rejected');
    }
    pending.answer(decision);
  }

  #job(row: TaskRow, requirements: string, request?: TaskRequest): Job {
    const previous = this.#jobs.get(row.taskId);
    if (previous?.settled === false) throw new DashboardError(409, 'Task is already running');
    const job: Job = {
      row,
      requirements,
      ...(request && { request }),
      logs: previous?.logs ?? [],
      nextLine: previous?.nextLine ?? 0,
      controller: new AbortController(),
      settled: false,
    };
    this.#jobs.set(row.taskId, job);
    this.#notify(row.taskId);
    return job;
  }

  #execute(job: Job, work: (hooks: TaskRunHooks) => Promise<TaskResult>): void {
    const signal = job.controller.signal;
    const hooks: TaskRunHooks = {
      signal,
      onEvent: (event) => {
        this.#event(job, event);
      },
      approve: async (request) => {
        const decision = await this.#decision(job, {
          kind: 'workflow',
          title: request.title,
          summary: request.summary,
          details: request.details,
        });
        return {
          approved: decision === 'approve',
          deferred: decision === 'defer',
          approver: 'dashboard',
        };
      },
      approveValidation: async (request) =>
        (await this.#decision(job, {
          kind: 'validation',
          title: 'Authorize validation commands',
          summary: request.origin ?? request.repositoryRoot,
          commands: request.commands,
        })) === 'approve',
    };
    job.execution = (async () => {
      try {
        const result = await work(hooks);
        job.result = result;
        job.row = {
          ...job.row,
          runId: result.runId,
          status: result.status,
          branch: result.state.workspace?.branch ?? null,
          activity: result.status === 'awaiting-approval' ? 'awaiting-approval' : 'finished',
          ...(result.status === 'failed' && { error: this.safeText(result.error.message) }),
        };
      } catch (error) {
        const message = this.safeText(error instanceof Error ? error.message : String(error));
        job.row = {
          ...job.row,
          status: signal.aborted ? 'canceled' : 'failed',
          activity: 'finished',
          error: message,
        };
        this.#log(job, job.row.stage ?? 'task', 'harness', message, 'warn');
      } finally {
        job.settled = true;
        job.row = { ...job.row, updatedAt: new Date().toISOString() };
        const completed = [...this.#jobs.entries()].filter(([, other]) => other.settled);
        for (const [id] of completed.slice(0, Math.max(0, completed.length - RETAINED_JOBS)))
          this.#jobs.delete(id);
        this.#notify(job.row.taskId);
      }
    })();
  }

  #decision(job: Job, content: Omit<DecisionRequest, 'id'>): Promise<Decision> {
    const signal = job.controller.signal;
    if (signal.aborted) return Promise.resolve('reject');
    return new Promise((resolve) => {
      const request = { ...content, id: randomUUID() };
      const onAbort = () => {
        answer('reject');
      };
      const answer = (decision: Decision) => {
        signal.removeEventListener('abort', onAbort);
        delete job.decision;
        this.#log(
          job,
          job.row.stage ?? 'approval',
          'human',
          decision === 'approve'
            ? 'Approved'
            : decision === 'defer'
              ? 'Decision deferred'
              : 'Rejected',
          decision === 'reject' ? 'warn' : 'info',
        );
        this.#notify(job.row.taskId);
        resolve(decision);
      };
      job.decision = { request, answer };
      signal.addEventListener('abort', onAbort, { once: true });
      this.#notify(job.row.taskId);
    });
  }

  #event(job: Job, event: WorkflowEvent): void {
    job.row = { ...job.row, runId: event.runId, updatedAt: event.timestamp.toISOString() };
    if (event.type === 'run-status' && !isTerminal(event.to)) {
      job.row = { ...job.row, status: event.to };
    }
    if (event.type === 'workspace-created')
      job.row = { ...job.row, branch: event.workspace.branch };
    if (event.type === 'step-started') {
      job.row = { ...job.row, stage: event.stepId };
      this.#log(job, event.stepId, 'harness', `Started · attempt ${event.attempt}`);
    } else if (event.type === 'step-succeeded') {
      this.#log(job, event.stepId, 'harness', 'Step completed');
    } else if (event.type === 'step-failed') {
      this.#log(job, event.stepId, 'harness', event.failure.message, 'warn');
    } else if (event.type === 'agent-event') {
      const agent = event.event;
      const owner =
        agent.type === 'completed'
          ? this.#sessionProvider(agent.providerId, agent.response.sessionId)
          : 'actualProviderId' in agent
            ? agent.actualProviderId
            : undefined;
      const source = this.#agentLabel(owner ?? agent.providerId);
      if (agent.type === 'text') this.#log(job, event.stepId, source, agent.text, 'output');
      if (agent.type === 'diagnostic')
        this.#log(job, event.stepId, source, agent.message, agent.level);
      if (agent.type === 'tool-call')
        this.#log(job, event.stepId, source, `Tool: ${agent.toolName}`, 'tool');
      if (
        agent.type === 'completed' &&
        agent.response.output &&
        !job.logs.some(
          (line) =>
            line.step === event.stepId &&
            line.level === 'output' &&
            line.text === agent.response.output,
        )
      ) {
        this.#log(job, event.stepId, source, agent.response.output, 'output');
      }
    }
    this.#notify(job.row.taskId);
  }

  #sessionProvider(id: string, sessionId?: string): string | undefined {
    return id.startsWith('fallback-') && sessionId
      ? decodeSession(sessionId)?.providerId
      : undefined;
  }

  #agentLabel(id: string, task?: FeatureTaskState): string {
    if (id === 'codex') return 'Codex';
    if (id === 'claude-code') return 'Claude Code';
    const routing = task?.options.routing;
    if (id.startsWith('fallback-') && routing) {
      const chain = Object.values(routing.chains).find(
        (candidates) => fallbackProviderId(candidates, routing.fallbackOn) === id,
      );
      if (chain)
        return chain
          .map(({ providerId, model }) => {
            const label = this.#agentLabel(providerId);
            return model === null ? label : `${label} / ${model}`;
          })
          .join(' → ');
    }
    return (
      this.container.agents.find(id)?.displayName ??
      (id.startsWith('fallback-') ? 'Agent fallback' : id)
    );
  }

  #log(
    job: Job,
    step: string,
    source: string,
    text: string,
    level: LogLine['level'] = 'info',
  ): void {
    const sanitized = stripVTControlCharacters(this.safeText(text));
    job.logs.push({
      id: ++job.nextLine,
      time: new Date().toISOString(),
      step,
      source,
      level,
      text:
        sanitized.length > MAX_LOG_CHARS
          ? `${sanitized.slice(0, MAX_LOG_CHARS)}\n… truncated`
          : sanitized,
    });
    if (job.logs.length > MAX_LOG_LINES) job.logs.shift();
  }

  async #storedTask(id: string) {
    if (!/^[a-z0-9][a-z0-9-]{0,100}$/.test(id)) throw new DashboardError(404, 'Task not found');
    const record = await this.container.tasks.get(id);
    if (!record) throw new DashboardError(404, 'Task not found');
    const project = (await this.#projects.list()).find(
      ({ data }) => data.root === record.data.options.repository,
    );
    if (!project) throw new DashboardError(404, 'Add the task’s project to inspect this run');
    return { task: record.data, project: project.data };
  }

  async detail(id: string): Promise<TaskDetail> {
    const job = this.#jobs.get(id);
    const stored = await this.#storedTask(id).catch((error: unknown) => {
      if (!job || !(error instanceof DashboardError) || error.status !== 404) throw error;
      return undefined;
    });
    const run =
      (await this.container.runStore.get(stored?.task.runId ?? job?.row.runId ?? id)) ??
      job?.result?.state;
    const task = stored?.task;
    let row = job?.row;
    if (stored && task && (!job || job.settled)) {
      const status = run?.status ?? task.status;
      const holder = isTerminal(status)
        ? undefined
        : await this.container.runStore.holder?.(task.runId);
      row = {
        projectId: stored.project.id,
        taskId: id,
        runId: task.runId,
        workflow: task.options.workflow,
        title:
          task.requirements.title ?? task.requirements.text.split('\n')[0]?.slice(0, 120) ?? 'Task',
        status,
        activity: isTerminal(status)
          ? 'finished'
          : holder?.alive === true
            ? 'running'
            : status === 'awaiting-approval'
              ? 'awaiting-approval'
              : 'interrupted',
        stage: run?.currentStepId ?? task.stage,
        branch: task.workspace?.branch ?? null,
        updatedAt: run?.updatedAt ?? task.updatedAt,
        ...(job?.row.error && { error: job.row.error }),
      };
    }
    if (!row) throw new DashboardError(404, 'Task not found');
    const publicTask = task
      ? (({ sessions: _sessions, archived: _archived, ...rest }) => rest)(task)
      : null;
    const publicRun: TaskDetail['run'] = run
      ? {
          createdAt: run.createdAt,
          attempts: run.attempts.map(({ agent, ...attempt }) => ({
            ...attempt,
            ...(agent && {
              providerLabel: this.#agentLabel(
                this.#sessionProvider(agent.providerId, agent.sessionId) ?? agent.providerId,
                task,
              ),
              agent: {
                providerId: agent.providerId,
                mode: agent.mode,
                ...(agent.usage && { usage: agent.usage }),
              },
            }),
          })),
          outputs: Object.fromEntries(
            Object.entries(run.outputs).filter(([id]) => id !== 'snapshot'),
          ),
          transitions: run.transitions,
          ...(run.output !== undefined && { output: run.output }),
          ...(run.finishedAt && { finishedAt: run.finishedAt }),
          ...(run.error && { error: run.error }),
        }
      : null;
    const architecture = row.workflow === 'architect' && run ? architectureReport(run) : undefined;
    const costs = run ? runCostReport(run, this.#pricing) : null;
    const kind = task?.options.workflow ?? row.workflow;
    const outcome =
      task && (kind === 'feature' || kind === 'fix' || kind === 'quick')
        ? developmentOutcome({
            status: job?.decision ? 'awaiting-approval' : row.status,
            branch: task.workspace?.branch ?? row.branch,
            validationPassed: task.validation ? task.validation.passed : null,
            review: task.review,
            corrections: task.corrections.used,
          })
        : null;
    return {
      row: job?.decision ? { ...row, status: 'awaiting-approval' } : row,
      requirements: task?.requirements.text ?? job?.requirements ?? '',
      task: publicTask,
      run: publicRun,
      agentLabels: Object.fromEntries(
        Object.entries(task?.options.agents ?? {}).map(([role, id]) => [
          role,
          this.#agentLabel(id, task),
        ]),
      ),
      ...(architecture && { architecture }),
      outcome,
      reviewConclusion: task?.review ? reviewConclusion(task.review) : null,
      logs: job?.logs ?? [],
      archiveCount: task?.archived.length ?? 0,
      stages: run?.definition?.steps ?? [],
      decision: job?.decision?.request ?? null,
      usage: budgetUsage(run?.attempts ?? [], run?.activeMs ?? 0),
      costs: costs && {
        ...costs,
        sessions: costs.sessions.map((session) => ({
          ...session,
          providerId: this.#agentLabel(
            this.#sessionProvider(session.providerId, session.sessionId) ?? session.providerId,
            task,
          ),
        })),
      },
      agents: this.#agentMetrics(run ? [run] : [], false),
    };
  }

  async archives(id: string) {
    const { task } = await this.#storedTask(id);
    const records = await Promise.all(
      task.archived.slice(-75).map((key) => this.container.archive.get(key)),
    );
    return records.flatMap((record) => (record ? [record.data] : []));
  }

  async diff(id: string): Promise<TaskDiff> {
    const { task } = await this.#storedTask(id);
    if (!task.workspace && task.options.workflow === 'review') {
      const run = await this.container.runStore.get(task.runId);
      const { data: snapshot } = ChangeSnapshotSchema.safeParse(run?.outputs['snapshot']);
      if (!snapshot) throw new DashboardError(409, 'Review snapshot is not available yet');
      return {
        changes: { files: snapshot.files, summary: snapshot.summary },
        diff: this.safeText(snapshot.diff),
        truncated: snapshot.diffTruncated,
      };
    }
    const { changes, diff } = await this.container.taskService.diff(id);
    return {
      changes,
      diff: this.safeText(diff).slice(0, MAX_DIFF_CHARS),
      truncated: diff.length > MAX_DIFF_CHARS,
    };
  }

  /** Local Git state of the task's branch; reads only, never contacts a remote. */
  async handoff(id: string): Promise<TaskHandoff> {
    const { task } = await this.#storedTask(id);
    const workspace = task.workspace && (await this.container.workspaces.get(task.taskId));
    if (!workspace) throw new DashboardError(409, 'This task has no branch to hand off');
    return readHandoff(this.container.git, workspace, (branch) =>
      this.container.workspaces.isTaskBranch(workspace.repositoryRoot, branch),
    );
  }

  async memory(id: string) {
    return this.container.memory.load((await this.project(id)).root);
  }

  async proposeMemory(id: string, request: MemoryRequest) {
    const project = await this.#editableProject(id);
    const update = await this.container.memory.propose(project.root, {
      ...request,
      source: { kind: 'user', ref: 'dashboard' },
    });
    return this.#rememberProposal(
      id,
      update,
      await this.container.memory.preview(project.root, update),
    );
  }

  #rememberProposal(projectId: string, update: MemoryUpdate, preview: MemoryPreview) {
    this.#memoryProposals.set(update.id, { projectId, update, preview });
    if (this.#memoryProposals.size > 50) {
      const oldest = this.#memoryProposals.keys().next().value;
      if (oldest) this.#memoryProposals.delete(oldest);
    }
    return { update, preview };
  }

  async applyMemory(id: string, proposalId: string) {
    const project = await this.#editableProject(id);
    const proposal = this.#memoryProposals.get(proposalId);
    if (proposal?.projectId !== id)
      throw new DashboardError(409, 'Preview the edit again before applying it');
    this.#memoryProposals.delete(proposalId);
    const result = await this.container.memory.apply(project.root, proposal.update, {
      approve: ({ preview }) => JSON.stringify(preview) === JSON.stringify(proposal.preview),
    });
    this.#notify();
    return result;
  }

  async proposeProjectConfig(id: string) {
    const proposal = await this.container.taskService.proposeProjectConfig(
      (await this.#editableProject(id)).root,
    );
    return 'update' in proposal
      ? this.#rememberProposal(id, proposal.update, proposal.preview)
      : { reason: proposal.reason };
  }

  async benchmarks(): Promise<string[]> {
    const root = path.join(this.container.home, 'benchmarks');
    const entries = await readdir(root, { withFileTypes: true }).catch((error: unknown) => {
      if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return [];
      throw error;
    });
    const results = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory() && /^[\w.-]+$/.test(entry.name))
        .map(async ({ name }) => {
          const file = await stat(path.join(root, name, RESULTS_FILE)).catch(() => undefined);
          return file?.isFile() ? name : undefined;
        }),
    );
    return results
      .flatMap((id) => (id ? [id] : []))
      .sort()
      .reverse();
  }

  async benchmark(id: string, baseline?: string) {
    if (!(await this.benchmarks()).includes(id))
      throw new DashboardError(404, 'Benchmark not found');
    const results = await loadResults(path.join(this.container.home, 'benchmarks', id));
    if (!results) throw new DashboardError(404, 'Benchmark results not found');
    return buildReport(results, baseline === undefined ? {} : { baseline });
  }

  /** Local branches of the project, and whether its checkout can switch now. */
  async branches(id: string): Promise<ProjectBranches> {
    const project = await this.project(id);
    const [checkout, branches, info] = await Promise.all([
      this.checkout(id),
      this.container.workspaces.listBranches(project.root),
      this.container.workspaces.detect(project.root),
    ]);
    const { staged, unstaged, conflicted } = info.status;
    return {
      checkout,
      branches: branches.map((branch) => ({ ...branch })),
      changedFiles: new Set([...staged, ...unstaged, ...conflicted]).size,
      operation: info.operationInProgress ?? null,
    };
  }

  /**
   * Checks out an existing local branch in the project's own checkout, because the
   * person asked for it. Refused with uncommitted changes, during a Git operation, or
   * while a task or quick edit uses the checkout (`WorkspaceManager.switchBranch`).
   */
  async switchBranch(id: string, branch: string): Promise<ProjectCheckout> {
    const project = await this.#editableProject(id);
    await this.container.workspaces.switchBranch(project.root, branch);
    this.#notify();
    return this.checkout(id);
  }

  /**
   * Runs one quick edit: a single agent call in the project's checkout on its current
   * branch. A `conversationId` continues an earlier conversation's agent session.
   */
  async startQuickEdit(input: QuickEditStart): Promise<QuickEditConversation> {
    const project = await this.#editableProject(input.projectId);
    const provider = this.container.agents.find(input.providerId);
    if (!provider) throw new DashboardError(404, `Unknown agent "${input.providerId}"`);
    let model: string | null;
    try {
      model = parseModelName(input.model ?? '');
    } catch (error) {
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    const allowed = provider.capabilities.models;
    if (model !== null && allowed && !allowed.includes(model))
      throw new DashboardError(400, `${provider.displayName} doesn't offer ${model}`);
    let effort: ReasoningEffort | null;
    try {
      effort = this.#checkEffort(provider, input.effort ?? null);
    } catch (error) {
      if (error instanceof ModelConfigError) throw new DashboardError(error.status, error.message);
      throw error;
    }
    let edit = input.conversationId ? this.#edits.get(input.conversationId) : undefined;
    if (input.conversationId && !edit)
      throw new DashboardError(404, 'This conversation has ended; start a new one');
    if (edit && (edit.projectId !== project.id || edit.providerId !== provider.id))
      throw new DashboardError(409, 'Start a new conversation to use another project or agent');
    if (edit?.running) throw new DashboardError(409, 'Wait for the current edit to finish');
    if (!edit) {
      edit = {
        id: randomUUID(),
        projectId: project.id,
        providerId: provider.id,
        model,
        sessionId: undefined,
        running: false,
        turns: [],
        controller: new AbortController(),
      };
      this.#edits.set(edit.id, edit);
      for (const id of [...this.#edits.keys()].slice(0, Math.max(0, this.#edits.size - 20))) {
        if (this.#edits.get(id)?.running === false) this.#edits.delete(id);
      }
    }
    const conversation = edit;
    const turn: QuickEditTurn = {
      id: conversation.turns.length + 1,
      prompt: this.safeText(input.prompt),
      status: 'running',
      startedAt: new Date().toISOString(),
      finishedAt: null,
      branch: null,
      logs: [],
      output: '',
      error: null,
      changes: null,
      costUsd: null,
      durationMs: null,
    };
    conversation.turns.push(turn);
    conversation.running = true;
    conversation.controller = new AbortController();
    const signal = conversation.controller.signal;
    let nextLine = 0;
    const line = (source: string, text: string, level: LogLine['level']) => {
      const sanitized = stripVTControlCharacters(this.safeText(text));
      turn.logs.push({
        id: ++nextLine,
        time: new Date().toISOString(),
        step: 'edit',
        source,
        level,
        text:
          sanitized.length > MAX_LOG_CHARS
            ? `${sanitized.slice(0, MAX_LOG_CHARS)}\n… truncated`
            : sanitized,
      });
      if (turn.logs.length > MAX_LOG_LINES) turn.logs.shift();
      this.#notify();
    };
    conversation.execution = (async () => {
      try {
        const result = await this.container.quickEdits.run({
          repository: project.root,
          providerId: provider.id,
          model: conversation.model ?? undefined,
          ...(effort !== null && { effort }),
          prompt: input.prompt,
          sessionId: conversation.sessionId,
          signal,
          onEvent: (event) => {
            if (event.type === 'text') line(event.providerId, event.text, 'output');
            if (event.type === 'tool-call')
              line(event.providerId, `Tool: ${event.toolName}`, 'tool');
            if (event.type === 'diagnostic')
              line(event.providerId, event.message, event.level === 'warn' ? 'warn' : 'info');
          },
        });
        const { response } = result;
        turn.status = response.status;
        turn.branch = result.branch ?? null;
        turn.output = this.safeText(response.output);
        turn.durationMs = response.durationMs;
        turn.costUsd = response.usage?.costUsd ?? null;
        turn.changes =
          result.changes?.map(({ path: file, previousPath, status }) => ({
            path: file,
            status,
            ...(previousPath !== undefined && { previousPath }),
          })) ?? null;
        if (response.status !== 'succeeded') turn.error = this.safeText(response.error.message);
        // A failed call may still have opened a session; only a success continues one.
        if (response.status === 'succeeded' && response.sessionId)
          conversation.sessionId = response.sessionId;
      } catch (error) {
        turn.status = signal.aborted ? 'canceled' : 'failed';
        turn.error = this.safeText(error instanceof Error ? error.message : String(error));
      } finally {
        turn.finishedAt = new Date().toISOString();
        conversation.running = false;
        this.#notify();
      }
    })();
    this.#notify();
    return this.quickEdit(conversation.id);
  }

  quickEdit(id: string): QuickEditConversation {
    const edit = this.#edits.get(id);
    if (!edit) throw new DashboardError(404, 'This conversation has ended; start a new one');
    return {
      id: edit.id,
      projectId: edit.projectId,
      providerId: edit.providerId,
      model: edit.model,
      continues: edit.sessionId !== undefined,
      running: edit.running,
      turns: edit.turns.map((turn) => ({ ...turn, logs: [...turn.logs] })),
    };
  }

  cancelQuickEdit(id: string): void {
    const edit = this.#edits.get(id);
    if (!edit) throw new DashboardError(404, 'This conversation has ended; start a new one');
    if (edit.running) edit.controller.abort(new Error('Canceled from dashboard'));
  }

  hasActiveJobs(): boolean {
    return (
      [...this.#jobs.values()].some((job) => !job.settled) ||
      [...this.#edits.values()].some((edit) => edit.running)
    );
  }

  async stop(): Promise<void> {
    for (const job of this.#jobs.values()) {
      if (job.settled) continue;
      if (job.decision?.request.kind === 'workflow') job.decision.answer('defer');
      else job.controller.abort(new Error('Dashboard is shutting down'));
    }
    for (const edit of this.#edits.values())
      if (edit.running) edit.controller.abort(new Error('Dashboard is shutting down'));
    await Promise.allSettled([
      ...[...this.#jobs.values()].flatMap(({ execution }) => (execution ? [execution] : [])),
      ...[...this.#edits.values()].flatMap(({ execution }) => (execution ? [execution] : [])),
    ]);
  }
}

function metrics(runs: readonly WorkflowRunState[], byProvider: AgentMetrics[]): Metrics {
  const values = runs
    .flatMap((run) => (isTerminal(run.status) && run.activeMs !== undefined ? [run.activeMs] : []))
    .sort((a, b) => a - b);
  const mid = Math.floor(values.length / 2);
  const medianDurationMs = values.length
    ? ((values[mid] ?? 0) + (values[Math.floor((values.length - 1) / 2)] ?? 0)) / 2
    : null;
  return {
    ...budgetUsage(
      runs.flatMap((run) => run.attempts),
      runs.reduce((sum, run) => sum + (run.activeMs ?? 0), 0),
    ),
    runs: runs.length,
    completed: runs.filter((run) => isTerminal(run.status)).length,
    passed: runs.filter((run) => run.status === 'succeeded').length,
    medianDurationMs,
    byProvider,
  };
}

function withProject(entry: DirectoryEntry, roots: ReadonlyMap<string, string>): DirectoryEntry {
  const projectId = roots.get(entry.path);
  return projectId ? { ...entry, projectId } : entry;
}

function architectureReport(run: WorkflowRunState): TaskDetail['architecture'] {
  const result = ArchitectResultSchema.safeParse(run.output).data;
  if (result)
    return {
      proposal: result.proposal,
      critique: result.critique,
      accepted: result.accepted,
      outcome: architectOutcome(result),
    };
  const proposal = ArchitectureProposalSchema.safeParse(
    run.outputs['revise'] ?? run.outputs['propose'],
  ).data;
  if (!proposal) return undefined;
  const critique = CritiqueSchema.safeParse(run.outputs['critique']).data;
  return { proposal, critique: critique ?? null, accepted: null, outcome: null };
}

function rethrowDirectoryError(error: unknown): never {
  if (error instanceof DirectoryError) throw new DashboardError(error.status, error.message);
  throw error;
}
