import { z } from 'zod';

import { ModelNameSchema } from '../config/settings.js';
import { HarnessError } from '../core/errors.js';
import type { DevelopmentVariant, FeatureRole } from '../workflows/feature/workflow.js';

/*
 * A strategy is one way of running a task: which stages run, which provider
 * and model each role uses, whether the corrector continues the
 * implementer's session, and how prompts are assembled. Strategies are data;
 * none is assumed to be better than another.
 */

export const FEATURE_ROLES = ['planner', 'implementer', 'reviewer', 'corrector'] as const;

const ProviderId = z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'must be a provider id');
const StrategyId = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'must be lowercase kebab-case');

export const StagesSchema = z.strictObject({
  plan: z.boolean(),
  /** Independent reviewer after passing validation. Needs `validation`. */
  review: z.boolean(),
  /** Implement → validate → correct, within `maxCorrections`. */
  validation: z.boolean(),
  /** Human approval at the end. Benchmarks never grant it: it counts as an intervention. */
  approval: z.boolean(),
});
export type Stages = z.output<typeof StagesSchema>;

export const ContextStrategySchema = z.strictObject({
  id: StrategyId,
  description: z.string().max(500).default(''),
  /** Prompt budget (estimated tokens). */
  maxTokens: z.number().int().min(1000).max(500_000),
  /** On-demand repository state in prompts (HEAD, status, file list, conventions). */
  repositoryState: z.boolean(),
  /** Compact continued sessions when they grow too large. */
  compaction: z.boolean(),
});
export type ContextStrategy = z.output<typeof ContextStrategySchema>;

const STANDARD_CONTEXT: ContextStrategy = {
  id: 'standard',
  description: 'Default budget (24k tokens) with repository state',
  maxTokens: 24_000,
  repositoryState: true,
  compaction: true,
};

export const CONTEXT_STRATEGIES: Readonly<Record<string, ContextStrategy>> = Object.freeze({
  standard: STANDARD_CONTEXT,
  minimal: {
    id: 'minimal',
    description: 'Task, criteria and results only (6k tokens), no repository state',
    maxTokens: 6_000,
    repositoryState: false,
    compaction: true,
  },
  extended: {
    id: 'extended',
    description: 'Large budget (64k tokens) with repository state',
    maxTokens: 64_000,
    repositoryState: true,
    compaction: true,
  },
  'no-compaction': {
    id: 'no-compaction',
    description: 'Default budget; continued sessions are never compacted',
    maxTokens: 24_000,
    repositoryState: true,
    compaction: false,
  },
});

const Agents = z.partialRecord(z.enum(FEATURE_ROLES), ProviderId);
const Models = z.partialRecord(z.enum(FEATURE_ROLES), ModelNameSchema);

/** A strategy as written in a suite (or built in). `extends` copies another, then overrides. */
export const StrategySpecSchema = z.strictObject({
  id: StrategyId,
  extends: StrategyId.optional(),
  description: z.string().max(500).optional(),
  stages: StagesSchema.partial().optional(),
  /** Every role uses this provider. */
  provider: ProviderId.optional(),
  /** Every role uses the implementer's provider (one agent). */
  singleAgent: z.boolean().optional(),
  agents: Agents.optional(),
  models: Models.optional(),
  /** Overrides the task's maxCorrections. */
  maxCorrections: z.number().int().min(0).max(1).optional(),
  /** `resume`: the corrector continues the implementer's session (same provider only). */
  session: z.enum(['resume', 'fresh']).optional(),
  /** A context strategy id or a definition. */
  context: z.union([StrategyId, ContextStrategySchema]).optional(),
});
export type StrategySpec = z.output<typeof StrategySpecSchema>;

/** A strategy ready to run: everything decided. */
export interface ResolvedStrategy {
  readonly id: string;
  readonly description: string;
  readonly stages: Stages;
  readonly agents: Readonly<Record<FeatureRole, string>>;
  readonly models: Readonly<Partial<Record<FeatureRole, string>>>;
  /** null: the task's (or suite's) value. */
  readonly maxCorrections: number | null;
  readonly session: 'resume' | 'fresh';
  readonly context: ContextStrategy;
  /** Roles whose agent actually runs with these stages. */
  readonly roles: readonly FeatureRole[];
  /** Notes about settings that have no effect (e.g. resume across providers). */
  readonly notes: readonly string[];
}

const NONE: Stages = { plan: false, review: false, validation: false, approval: false };

/**
 * Built-in strategies. Providers are named only where the strategy is about a
 * provider (`codex-only`, `claude-only`); the others use the configured
 * default provider per role.
 */
export const BUILTIN_STRATEGIES: readonly StrategySpec[] = [
  {
    id: 'codex-only',
    description: 'Codex alone: one implementation turn, no harness validation loop',
    stages: NONE,
    provider: 'codex',
    maxCorrections: 0,
  },
  {
    id: 'claude-only',
    description: 'Claude Code alone: one implementation turn, no harness validation loop',
    stages: NONE,
    provider: 'claude-code',
    maxCorrections: 0,
  },
  {
    id: 'single-agent-validated',
    description: 'One agent implements; validation failures go back to the same agent',
    stages: { ...NONE, validation: true },
    singleAgent: true,
  },
  {
    id: 'planner-implementer',
    description: 'A planner, then an implementer with validation and one correction',
    stages: { ...NONE, plan: true, validation: true },
  },
  {
    id: 'implementer-reviewer',
    description:
      "Implementation with validation, then an independent reviewer of the task's criteria",
    stages: { ...NONE, validation: true, review: true },
  },
  {
    id: 'full-workflow',
    description:
      'The feature workflow: implement, validate, review, one correction, human approval',
    stages: { plan: false, review: true, validation: true, approval: true },
  },
  {
    id: 'single-agent-fresh',
    extends: 'single-agent-validated',
    description: 'As single-agent-validated, but each correction starts a fresh session',
    session: 'fresh',
  },
  {
    id: 'context-minimal',
    extends: 'single-agent-validated',
    description: 'As single-agent-validated, with minimal prompts',
    context: 'minimal',
  },
  {
    id: 'context-extended',
    extends: 'single-agent-validated',
    description: 'As single-agent-validated, with a large prompt budget',
    context: 'extended',
  },
];

/** Strategies used when neither the suite nor the command line chooses. */
export const DEFAULT_STRATEGY_IDS = [
  'codex-only',
  'claude-only',
  'single-agent-validated',
  'planner-implementer',
  'implementer-reviewer',
  'full-workflow',
] as const;

export class StrategyError extends HarnessError {
  constructor(message: string) {
    super('INVALID_STRATEGY', message);
  }
}

/**
 * Resolves a strategy by id from the built-ins plus `custom` (custom ones
 * win). `defaults` are the configured providers per role.
 */
export function resolveStrategy(
  id: string,
  options: {
    readonly custom?: readonly StrategySpec[];
    readonly defaults: Readonly<Record<FeatureRole, string>>;
    readonly defaultModels?: Readonly<Partial<Record<FeatureRole, string>>>;
  },
): ResolvedStrategy {
  const specs = new Map<string, StrategySpec>();
  for (const spec of BUILTIN_STRATEGIES) specs.set(spec.id, spec);
  for (const spec of options.custom ?? []) specs.set(spec.id, StrategySpecSchema.parse(spec));

  const chain: StrategySpec[] = [];
  let current: string | undefined = id;
  while (current !== undefined) {
    const spec = specs.get(current);
    if (!spec) {
      throw new StrategyError(
        chain.length === 0
          ? `Unknown strategy "${id}". Known: ${[...specs.keys()].join(', ')}`
          : `Strategy "${chain.at(-1)?.id ?? id}" extends unknown strategy "${current}"`,
      );
    }
    if (chain.includes(spec)) throw new StrategyError(`Strategy "${id}" extends itself in a cycle`);
    chain.unshift(spec);
    current = spec.extends;
  }

  let stages: Stages = { ...NONE, validation: true };
  let provider: string | undefined;
  let singleAgent = false;
  let agents: Partial<Record<FeatureRole, string>> = {};
  let models: Partial<Record<FeatureRole, string>> = {};
  let maxCorrections: number | null = null;
  let session: 'resume' | 'fresh' = 'resume';
  let context: ContextStrategy = STANDARD_CONTEXT;
  let description = '';
  for (const spec of chain) {
    for (const key of ['plan', 'review', 'validation', 'approval'] as const) {
      const value = spec.stages?.[key];
      if (value !== undefined) stages = { ...stages, [key]: value };
    }
    if (spec.provider !== undefined) provider = spec.provider;
    if (spec.singleAgent !== undefined) singleAgent = spec.singleAgent;
    agents = { ...agents, ...spec.agents };
    models = { ...models, ...spec.models };
    if (spec.maxCorrections !== undefined) maxCorrections = spec.maxCorrections;
    if (spec.session !== undefined) session = spec.session;
    if (spec.context !== undefined) context = contextStrategy(spec.context);
    if (spec.description !== undefined) description = spec.description;
  }
  if (stages.review && !stages.validation) {
    throw new StrategyError(
      `Strategy "${id}": a review needs validation (review follows passing checks)`,
    );
  }

  const base =
    provider !== undefined
      ? fill(provider)
      : singleAgent
        ? fill(options.defaults.implementer)
        : { ...options.defaults };
  const resolvedAgents: Record<FeatureRole, string> = { ...base, ...agents };
  const roles: FeatureRole[] = [
    ...(stages.plan ? (['planner'] as const) : []),
    'implementer',
    ...(stages.review ? (['reviewer'] as const) : []),
    ...(stages.validation || stages.review ? (['corrector'] as const) : []),
  ];
  // Configured default models apply only where the role keeps its default provider.
  const resolvedModels: Partial<Record<FeatureRole, string>> = {};
  for (const role of roles) {
    const model =
      models[role] ??
      (resolvedAgents[role] === options.defaults[role] ? options.defaultModels?.[role] : undefined);
    if (model !== undefined) resolvedModels[role] = model;
  }
  const notes: string[] = [];
  if (
    session === 'resume' &&
    roles.includes('corrector') &&
    resolvedAgents.corrector !== resolvedAgents.implementer
  ) {
    notes.push(
      'session "resume" has no effect: the corrector uses another provider than the implementer',
    );
  }
  if (maxCorrections === 0 && stages.validation) {
    notes.push('maxCorrections 0: validation can fail the run but nothing is corrected');
  }
  return {
    id,
    description,
    stages,
    agents: resolvedAgents,
    models: resolvedModels,
    maxCorrections,
    session,
    context,
    roles,
    notes,
  };
}

/** The workflow variant for a strategy's stages. */
export function variantFor(strategy: ResolvedStrategy): DevelopmentVariant {
  return {
    id: `benchmark-${strategy.id}`,
    description: strategy.description || `Benchmark strategy ${strategy.id}`,
    ...strategy.stages,
  };
}

export function knownStrategies(custom: readonly StrategySpec[] = []): StrategySpec[] {
  const specs = new Map<string, StrategySpec>();
  for (const spec of BUILTIN_STRATEGIES) specs.set(spec.id, spec);
  for (const spec of custom) specs.set(spec.id, spec);
  return [...specs.values()];
}

function contextStrategy(value: string | ContextStrategy): ContextStrategy {
  if (typeof value !== 'string') return value;
  const found = CONTEXT_STRATEGIES[value];
  if (!found) {
    throw new StrategyError(
      `Unknown context strategy "${value}". Known: ${Object.keys(CONTEXT_STRATEGIES).join(', ')}`,
    );
  }
  return found;
}

function fill(provider: string): Record<FeatureRole, string> {
  return { planner: provider, implementer: provider, reviewer: provider, corrector: provider };
}
