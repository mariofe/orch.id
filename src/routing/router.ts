import { z } from 'zod';

import type { HarnessConfig } from '../config/config.js';
import {
  resolveWorkflowSettings,
  ROLES_OF,
  WORKFLOW_ROLES,
  type ResolvedWorkflowSettings,
  type SettingsLayerName,
  type WorkflowKind,
  type WorkflowRole,
  type WorkflowSettings,
  type WorkflowsSettings,
} from '../config/settings.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import { HarnessError } from '../core/errors.js';
import type { Logger } from '../core/logger.js';
import {
  BUDGET_FIELDS,
  RunBudgetSchema,
  type BudgetField,
  type RunBudget,
} from '../orchestration/budget.js';
import { USABLE, type CandidateCheck, type ProviderAvailability } from './availability.js';
import {
  CATEGORY_FOR_KIND,
  CATEGORY_INFO,
  CATEGORY_PRECEDENCE,
  READ_ONLY_KINDS,
  ROLE_NEEDS,
  TASK_CATEGORIES,
  type TaskCategory,
} from './categories.js';
import { classifyWithAgent, type ClassifierOutcome } from './classifier.js';
import {
  FALLBACK_SAFE_CODES,
  parseFallbackEntry,
  type CategoryProfile,
  type FallbackCode,
  type ProjectRouting,
} from './config.js';
import type { RateLimitCooldowns } from './cooldowns.js';
import {
  FallbackAgentProvider,
  fallbackProviderId,
  type FallbackCandidate,
} from './fallback-provider.js';
import {
  BUILTIN_RULES,
  classifyByRules,
  requestsReadOnly,
  type ClassificationRule,
  type RuleClassification,
} from './rules.js';

export class RoutingError extends HarnessError {
  declare readonly code: 'ROUTING_INVALID' | 'ROUTING_FAILED';
}

export const CATEGORY_SOURCES = ['explicit', 'command', 'rules', 'classifier', 'default'] as const;
export type CategorySource = (typeof CATEGORY_SOURCES)[number];

const CandidateSchema = z.strictObject({ providerId: z.string(), model: z.string().nullable() });

/** What a task stores so a resume runs on the same providers and budget. */
export const StoredRoutingSchema = z.strictObject({
  category: z.enum(TASK_CATEGORIES),
  categorySource: z.enum(CATEGORY_SOURCES),
  chains: z.partialRecord(z.enum(WORKFLOW_ROLES), z.array(CandidateSchema).min(1)),
  fallbackOn: z.array(z.enum(FALLBACK_SAFE_CODES)),
  budget: RunBudgetSchema,
});
export type StoredRouting = z.output<typeof StoredRoutingSchema>;

export interface RoleRoute {
  readonly role: WorkflowRole;
  /** The provider the settings layers chose, and which layer chose it. */
  readonly preferred: string;
  readonly preferredFrom: SettingsLayerName;
  /** Preferred first, then fallbacks, each with its availability. */
  readonly candidates: readonly CandidateCheck[];
  /** Where the fallback list came from, e.g. `config routing.fallbacks.default`. */
  readonly fallbacksFrom: string | null;
  readonly fallbacksDisabled: string | null;
  readonly selected: string | null;
  readonly model: string | null;
  /**
   * The model the selected provider runs with when `model` is null: its
   * `providers.<id>.model` setting, or null for the CLI's own default.
   */
  readonly defaultModel: string | null;
  readonly modelNote: string | null;
  /** Providers the role may switch between at run time (first = selected). */
  readonly chain: readonly FallbackCandidate[];
  /** The agent id the workflow step uses (a provider, or a fallback chain). */
  readonly agentId: string | null;
}

export interface BudgetDecision {
  readonly effective: RunBudget;
  /** Which layer set each field: config, category, project, execution, limit, classifier-cap. */
  readonly origins: Partial<Record<BudgetField, string>>;
  readonly limits: RunBudget;
  readonly notes: readonly string[];
}

export interface RoutingDecision {
  readonly text: string;
  readonly category: TaskCategory;
  readonly categorySource: CategorySource;
  readonly categoryReason: string;
  readonly allowedCategories: readonly TaskCategory[];
  readonly rules: RuleClassification;
  readonly classifier: ClassifierOutcome | null;
  readonly workflow: WorkflowKind;
  /** Settings to run with: `agents` are the agent ids in `roles[].agentId`. */
  readonly settings: ResolvedWorkflowSettings;
  readonly roles: readonly RoleRoute[];
  readonly budget: BudgetDecision;
  readonly stored: StoredRouting;
  readonly fallbackOn: readonly FallbackCode[];
  readonly availabilityChecked: boolean;
  /** Reasons the task cannot run as routed (e.g. no available provider for a role). */
  readonly problems: readonly string[];
}

export interface RouteRequest {
  /** The request text (task requirements, or a review focus). */
  readonly text: string;
  /** Repository root; the classifier runs here, read-only. */
  readonly repository: string;
  /** Workflows the caller permits. A workflow command passes one; `run` passes all, or the read-only ones. */
  readonly workflows: readonly WorkflowKind[];
  /** Chosen by the person; skips classification. */
  readonly category?: TaskCategory;
  /** Overrides `routing.classifier.enabled` for this request. */
  readonly classify?: boolean;
  /** The repository's `.harness/config.json` blocks (working tree). */
  readonly project?: { readonly workflows?: WorkflowsSettings; readonly routing?: ProjectRouting };
  /** Per-run settings (flags) for the workflow routing picks. */
  readonly execution?: (kind: WorkflowKind) => WorkflowsSettings | undefined;
  /** Per-run budget (flags). Capped by `routing.limits`. */
  readonly budget?: RunBudget;
  /** False disables fallbacks for this run. */
  readonly fallback?: boolean;
  /** Run providers' health checks. Default `routing.availability.check`. */
  readonly checkAvailability?: boolean;
  readonly signal?: AbortSignal;
}

export interface TaskRouterDependencies {
  readonly config: HarnessConfig;
  readonly agents: AgentRegistry;
  readonly availability: ProviderAvailability;
  readonly cooldowns?: RateLimitCooldowns;
  readonly logger?: Logger;
}

/**
 * Chooses a task's category, workflow, providers, models and budget.
 *
 * Deterministic by default: rules score the request text, and configuration
 * layers decide providers and models. An optional classifier agent may pick
 * the category of an ambiguous request, within the categories the caller
 * allows; it cannot choose providers, models, permissions or budgets, and a
 * category it picks can lower but never raise the budget. Every decision
 * records why it was made (`explainRoute`).
 */
export class TaskRouter {
  constructor(private readonly deps: TaskRouterDependencies) {}

  get #routing() {
    return this.deps.config.routing;
  }

  /** The rules in effect: built-in (unless disabled), global, then the project's. */
  rules(project?: ProjectRouting): ClassificationRule[] {
    const routing = this.#routing;
    const configured = routing.rules.map((r) => toRule(r, 'config'));
    const fromProject = (project?.rules ?? []).map((r) => toRule(r, 'project'));
    return [...(routing.builtinRules ? BUILTIN_RULES : []), ...configured, ...fromProject];
  }

  workflowOf(category: TaskCategory): WorkflowKind {
    return this.#routing.categories[category]?.workflow ?? CATEGORY_INFO[category].workflow;
  }

  async route(request: RouteRequest): Promise<RoutingDecision> {
    const routing = this.#routing;
    const readOnly = requestsReadOnly(request.text);
    // Advice defaults to a proposal when neither read-only topic matches.
    const workflows = readOnly
      ? READ_ONLY_KINDS.filter((kind) => request.workflows.includes(kind))
      : request.workflows;
    const allowed = TASK_CATEGORIES.filter((c) => workflows.includes(this.workflowOf(c)));
    if (allowed.length === 0) {
      throw new RoutingError(
        'ROUTING_INVALID',
        readOnly
          ? 'The request asks for read-only work, but no read-only workflow is available for this request. Choose Architect or Review and check routing.categories.'
          : `No task category runs ${workflows.join(' or ')}; check routing.categories`,
      );
    }
    const rules = classifyByRules(request.text, this.rules(request.project?.routing), {
      allowed,
      ambiguityThreshold: routing.ambiguityThreshold,
    });

    // 1. Category.
    const deterministic = rules.category ?? this.#defaultCategory(allowed, workflows);
    let category: TaskCategory;
    let source: CategorySource;
    let reason: string;
    let classifier: ClassifierOutcome | null = null;
    if (request.category !== undefined) {
      if (!allowed.includes(request.category)) {
        throw new RoutingError(
          'ROUTING_INVALID',
          `Category "${request.category}" runs the ${this.workflowOf(request.category)} workflow, which is not allowed here (allowed categories: ${allowed.join(', ')})`,
        );
      }
      category = request.category;
      source = 'explicit';
      reason = 'chosen with --category';
    } else if (allowed.length === 1) {
      category = allowed[0] ?? deterministic;
      source = 'command';
      reason = `the only category for the ${this.workflowOf(category)} workflow`;
    } else if (rules.category !== null && !rules.ambiguous) {
      category = rules.category;
      source = 'rules';
      reason = `highest rule score (confidence ${String(rules.confidence)})`;
    } else {
      category = deterministic;
      source = rules.category === null ? 'default' : 'rules';
      reason =
        rules.category === null
          ? 'no rule matched; default category'
          : `rules were ambiguous (confidence ${String(rules.confidence)}); highest score${rules.tieBrokenAmong ? ', tie broken by precedence' : ''}`;
      if (request.classify ?? routing.classifier.enabled) {
        classifier = await this.#classify(request, allowed, rules);
        if (classifier.status === 'accepted' && classifier.category) {
          category = classifier.category;
          source = 'classifier';
          reason = `classifier (${classifier.providerId}, confidence ${String(classifier.confidence)}): ${classifier.rationale ?? ''}`;
        } else {
          reason += `; classifier ${classifier.status}: ${classifier.reason ?? ''}`;
        }
      }
    }

    // 2. Workflow and settings.
    const workflow = this.workflowOf(category);
    const configProfile = routing.categories[category];
    const projectProfile = request.project?.routing?.categories?.[category];
    const resolved = resolveWorkflowSettings(workflow, [
      { name: 'config', settings: this.deps.config.workflows },
      { name: 'category', settings: asWorkflows(workflow, configProfile) },
      { name: 'project', settings: request.project?.workflows },
      { name: 'project', settings: asWorkflows(workflow, projectProfile) },
      { name: 'execution', settings: request.execution?.(workflow) },
    ]);

    // 3. Providers per role.
    const check = request.checkAvailability ?? routing.availability.check;
    const fallbackOn = [...routing.rateLimit.fallbackOn];
    const runtimeFallback = routing.rateLimit.fallback && request.fallback !== false;
    const problems: string[] = [];
    const roles: RoleRoute[] = [];
    const agents = { ...resolved.agents };
    const models: Partial<Record<WorkflowRole, string>> = {};
    for (const role of ROLES_OF[workflow]) {
      const route = await this.#routeRole(role, resolved, request, configProfile, projectProfile, {
        check,
        runtimeFallback,
        fallbackOn,
      });
      roles.push(route);
      if (route.agentId === null) {
        problems.push(
          `No available provider for ${role}: ${route.candidates.map((c) => `${c.providerId} (${c.status}${c.reason === undefined ? '' : `: ${c.reason}`})`).join(', ')}`,
        );
        continue;
      }
      agents[role] = route.agentId;
      // A chain carries its models itself; a single provider gets the selected candidate's.
      if (route.model !== null && route.chain.length === 1) models[role] = route.model;
    }

    // 4. Budget.
    const budget = this.#budget(request, category, source, deterministic, classifier);

    const chains: StoredRouting['chains'] = {};
    for (const r of roles) if (r.chain.length > 0) chains[r.role] = [...r.chain];
    return {
      text: request.text,
      category,
      categorySource: source,
      categoryReason: readOnly ? `${reason}; request explicitly asks for read-only work` : reason,
      allowedCategories: allowed,
      rules,
      classifier,
      workflow,
      settings: { ...resolved, agents, models },
      roles,
      budget,
      stored: { category, categorySource: source, chains, fallbackOn, budget: budget.effective },
      fallbackOn,
      availabilityChecked: check,
      problems,
    };
  }

  /** Throws `ROUTING_FAILED` listing the problems, if any. */
  static assertRunnable(decision: RoutingDecision): void {
    if (decision.problems.length > 0) {
      throw new RoutingError('ROUTING_FAILED', decision.problems.join('; '));
    }
  }

  /**
   * Registers the fallback chains a routing needs (idempotent). Call before
   * starting or resuming a task routed with fallbacks.
   */
  activate(stored: StoredRouting): void {
    for (const chain of Object.values(stored.chains)) {
      if (chain.length < 2) continue;
      const id = fallbackProviderId(chain, stored.fallbackOn);
      if (this.deps.agents.has(id)) continue;
      this.deps.agents.register(
        new FallbackAgentProvider({
          chain,
          agents: this.deps.agents,
          fallbackOn: stored.fallbackOn,
          cooldownMs: this.#routing.rateLimit.cooldownMs,
          ...(this.deps.cooldowns && { cooldowns: this.deps.cooldowns }),
          ...(this.deps.logger && { logger: this.deps.logger }),
        }),
      );
    }
  }

  /** Records a rate limit seen on a provider used directly (fallback chains record their own). */
  async noteRateLimit(providerId: string, message: string): Promise<void> {
    if (providerId.startsWith('fallback-')) return;
    await this.deps.cooldowns
      ?.record(providerId, this.#routing.rateLimit.cooldownMs, `rate limited: ${message}`)
      .catch(() => undefined);
  }

  #defaultCategory(
    allowed: readonly TaskCategory[],
    workflows: readonly WorkflowKind[],
  ): TaskCategory {
    const configured = this.#routing.defaultCategory;
    if (allowed.includes(configured)) return configured;
    for (const kind of workflows) {
      if (allowed.includes(CATEGORY_FOR_KIND[kind])) return CATEGORY_FOR_KIND[kind];
    }
    const first = CATEGORY_PRECEDENCE.find((c) => allowed.includes(c)) ?? allowed[0];
    if (first === undefined) throw new RoutingError('ROUTING_INVALID', 'No category is allowed');
    return first;
  }

  async #classify(
    request: RouteRequest,
    allowed: readonly TaskCategory[],
    rules: RuleClassification,
  ): Promise<ClassifierOutcome> {
    const c = this.#routing.classifier;
    const providerId = c.agent ?? this.deps.config.defaultProvider;
    const outcome = await classifyWithAgent({
      agents: this.deps.agents,
      providerId,
      ...(c.model !== undefined && { model: c.model }),
      timeoutMs: c.timeoutMs,
      minConfidence: c.minConfidence,
      text: request.text,
      allowed,
      ruleScores: rules.scores,
      workingDirectory: request.repository,
      ...(request.signal && { signal: request.signal }),
    });
    if (outcome.status === 'failed' && outcome.reason?.startsWith('RATE_LIMITED')) {
      await this.noteRateLimit(providerId, outcome.reason);
    }
    return outcome;
  }

  async #routeRole(
    role: WorkflowRole,
    resolved: ResolvedWorkflowSettings,
    request: RouteRequest,
    configProfile: CategoryProfile | undefined,
    projectProfile: NonNullable<ProjectRouting['categories']>[TaskCategory],
    options: { check: boolean; runtimeFallback: boolean; fallbackOn: readonly FallbackCode[] },
  ): Promise<RoleRoute> {
    const preferred = resolved.agents[role] ?? this.deps.config.defaultProvider;
    const preferredFrom: SettingsLayerName = resolved.origins[`agents.${role}`] ?? 'default';
    const preferredModel = resolved.models[role] ?? null;

    const configured = pickFallbacks(role, [
      ['config routing.fallbacks', this.#routing.fallbacks],
      ['config routing.categories fallbacks', configProfile?.fallbacks],
      ['project routing.fallbacks', request.project?.routing?.fallbacks],
      ['project routing.categories fallbacks', projectProfile?.fallbacks],
    ]);
    // Without configured fallbacks, the other registered providers take over
    // (no provider preferred: the configured one always goes first).
    const others = this.deps.agents
      .ids()
      .filter((id) => id !== preferred && !id.startsWith('fallback-'));
    const automatic =
      !configured && this.#routing.rateLimit.fallbackToOtherProviders && others.length > 0
        ? { list: others, from: 'the other registered providers (automatic)' }
        : undefined;
    const offered = configured ?? automatic;
    let fallbacksDisabled: string | null = null;
    if (offered && offered.list.length > 0) {
      if (request.fallback === false) fallbacksDisabled = 'disabled for this run (--no-fallback)';
      else if (preferredFrom === 'execution') fallbacksDisabled = 'provider chosen for this run';
    }
    const spec = fallbacksDisabled === null ? offered : undefined;
    const entries = [
      { providerId: preferred, model: preferredModel },
      ...(spec?.list ?? []).map(parseFallbackEntry),
    ];
    const seen = new Set<string>();
    const unique = entries.filter((e) => {
      const key = `${e.providerId}\0${e.model ?? ''}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    const needs = ROLE_NEEDS[role];
    const candidates = await Promise.all(
      unique.map((e) =>
        this.deps.availability.check(e.providerId, needs, e.model, { health: options.check }),
      ),
    );
    const usable = candidates.filter((c) => USABLE.has(c.status));
    const selected = usable[0];
    const chain: FallbackCandidate[] = !selected
      ? []
      : options.runtimeFallback
        ? usable.map((c) => ({ providerId: c.providerId, model: c.model }))
        : [{ providerId: selected.providerId, model: selected.model }];
    const agentId =
      chain.length > 1
        ? fallbackProviderId(chain, options.fallbackOn)
        : (selected?.providerId ?? null);
    const modelNote =
      selected &&
      selected.providerId !== preferred &&
      preferredModel !== null &&
      selected.model === null
        ? `"${preferredModel}" was set for ${preferred}; ${selected.providerId} uses its configured default model`
        : null;
    return {
      role,
      preferred,
      preferredFrom,
      candidates,
      fallbacksFrom: spec?.from ?? null,
      fallbacksDisabled,
      selected: selected?.providerId ?? null,
      model: selected?.model ?? null,
      defaultModel: selected ? this.#providerModel(selected.providerId) : null,
      modelNote,
      chain,
      agentId,
    };
  }

  #providerModel(providerId: string): string | null {
    const providers: Partial<Record<string, { model?: string | undefined }>> =
      this.deps.config.providers;
    return providers[providerId]?.model ?? null;
  }

  #budget(
    request: RouteRequest,
    category: TaskCategory,
    source: CategorySource,
    deterministic: TaskCategory,
    classifier: ClassifierOutcome | null,
  ): BudgetDecision {
    const routing = this.#routing;
    const project = request.project?.routing;
    const effective: Record<string, number> = {};
    const origins: Partial<Record<BudgetField, string>> = {};
    const notes: string[] = [];
    for (const field of BUDGET_FIELDS) {
      let value: number | undefined;
      let origin: string | undefined;
      const set = (v: number | undefined, o: string) => {
        if (v !== undefined) {
          value = v;
          origin = o;
        }
      };
      set(routing.budget[field], 'config');
      set(routing.categories[category]?.budget?.[field], 'category');
      // A repository can only lower the configured budget.
      for (const v of [
        project?.budget?.[field],
        project?.categories?.[category]?.budget?.[field],
      ]) {
        if (v !== undefined && (value === undefined || v < value)) {
          value = v;
          origin = 'project';
        }
      }
      // The person running the task decides for this run (still capped by limits below).
      set(request.budget?.[field], 'execution');
      // A category chosen by the classifier must not get more than the rules' choice would.
      if (
        source === 'classifier' &&
        (origin === 'config' || origin === 'category' || origin === undefined)
      ) {
        const cap = routing.categories[deterministic]?.budget?.[field] ?? routing.budget[field];
        if (cap !== undefined && (value === undefined || cap < value)) {
          value = cap;
          origin = 'classifier-cap';
        }
      }
      const limit = routing.limits[field];
      if (limit !== undefined && (value === undefined || value > limit)) {
        value = limit;
        origin = 'limit';
      }
      if (value !== undefined && origin !== undefined) {
        effective[field] = value;
        origins[field] = origin;
      }
    }
    // The classifier's own measured usage counts against the task.
    const used = classifier?.usage;
    if (used) {
      const tokens = used.inputTokens + used.outputTokens;
      const maxTokens = effective['maxTokens'];
      if (maxTokens !== undefined && tokens > 0) {
        effective['maxTokens'] = Math.max(1, maxTokens - tokens);
        notes.push(`${String(tokens)} classifier tokens deducted from the token budget`);
      }
      const maxCost = effective['maxCostUsd'];
      if (maxCost !== undefined && used.costUsd !== undefined && used.costUsd > 0) {
        effective['maxCostUsd'] = Math.max(0.0001, maxCost - used.costUsd);
        notes.push(`$${used.costUsd.toFixed(4)} classifier cost deducted from the cost budget`);
      }
    }
    return {
      effective: RunBudgetSchema.parse(effective),
      origins,
      limits: { ...routing.limits },
      notes,
    };
  }
}

function pickFallbacks(
  role: WorkflowRole,
  layers: readonly (readonly [string, Partial<Record<string, readonly string[]>> | undefined])[],
): { list: readonly string[]; from: string } | undefined {
  let picked: { list: readonly string[]; from: string } | undefined;
  for (const [name, fallbacks] of layers) {
    const forRole = fallbacks?.[role];
    const general = fallbacks?.['default'];
    if (forRole !== undefined) picked = { list: forRole, from: `${name}.${role}` };
    else if (general !== undefined) picked = { list: general, from: `${name}.default` };
  }
  return picked;
}

function asWorkflows(
  kind: WorkflowKind,
  profile:
    (WorkflowSettings & { budget?: unknown; fallbacks?: unknown; workflow?: unknown }) | undefined,
): WorkflowsSettings | undefined {
  if (!profile) return undefined;
  const { budget: _b, fallbacks: _f, workflow: _w, ...settings } = profile;
  return { [kind]: settings };
}

function toRule(
  r: {
    id: string;
    category: TaskCategory;
    weight: number;
    keywords?: string[] | undefined;
    pattern?: string | undefined;
    minWords?: number | undefined;
    maxWords?: number | undefined;
  },
  source: 'config' | 'project',
): ClassificationRule {
  return {
    id: r.id,
    category: r.category,
    weight: r.weight,
    source,
    ...(r.keywords !== undefined && { keywords: r.keywords }),
    ...(r.pattern !== undefined && { pattern: r.pattern }),
    ...(r.minWords !== undefined && { minWords: r.minWords }),
    ...(r.maxWords !== undefined && { maxWords: r.maxWords }),
  };
}
