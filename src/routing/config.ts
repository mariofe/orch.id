import { z } from 'zod';

import { RunBudgetSchema } from '../orchestration/budget.js';
import {
  ModelNameSchema,
  ProviderIdSchema,
  WORKFLOW_KINDS,
  WORKFLOW_ROLES,
  WorkflowSettingsSchema,
} from '../config/settings.js';
import { TASK_CATEGORIES } from './categories.js';

/**
 * Provider failures after which another provider may take over the same
 * attempt. All of them happen before an agent can have changed anything that
 * matters (or, for rate limits, are the case the write-step retry policy
 * already accepts). Timeouts and crashes are deliberately not here.
 */
export const FALLBACK_SAFE_CODES = [
  'RATE_LIMITED',
  'PROVIDER_UNAVAILABLE',
  'AUTHENTICATION_FAILED',
  'MODEL_UNAVAILABLE',
] as const;
export type FallbackCode = (typeof FALLBACK_SAFE_CODES)[number];

const CategoryEnum = z.enum(TASK_CATEGORIES);
const RuleIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: 'must be lowercase kebab-case' });
const KeywordSchema = z.string().trim().min(1).max(80);

const ruleShape = {
  id: RuleIdSchema,
  category: CategoryEnum,
  /** Words or phrases, matched case-insensitively on word boundaries. Each match adds `weight`. */
  keywords: z.array(KeywordSchema).min(1).max(100).optional(),
  weight: z.number().min(0.1).max(10).default(1),
  /** The rule applies only to requests with at least / at most this many words. */
  minWords: z.number().int().min(1).optional(),
  maxWords: z.number().int().min(1).optional(),
};

function hasCondition(rule: {
  keywords?: unknown;
  pattern?: unknown;
  minWords?: unknown;
  maxWords?: unknown;
}): boolean {
  return (
    rule.keywords !== undefined ||
    rule.pattern !== undefined ||
    rule.minWords !== undefined ||
    rule.maxWords !== undefined
  );
}

export const RoutingRuleSchema = z
  .strictObject({
    ...ruleShape,
    /** A regular expression (case-insensitive). Global config only. */
    pattern: z
      .string()
      .min(1)
      .max(200)
      .refine(
        (p) => {
          try {
            new RegExp(p, 'i');
            return true;
          } catch {
            return false;
          }
        },
        { error: 'must be a valid regular expression' },
      )
      .optional(),
  })
  .refine(hasCondition, { error: 'a rule needs keywords, a pattern, minWords or maxWords' });
export type RoutingRule = z.output<typeof RoutingRuleSchema>;

/** Repositories may add keyword rules, but no regular expressions. */
export const ProjectRoutingRuleSchema = z
  .strictObject(ruleShape)
  .refine(hasCondition, { error: 'a rule needs keywords, minWords or maxWords' });

/**
 * A fallback: a provider id (its configured default model), or
 * `provider:model` for a specific model, e.g. `claude-code:sonnet`.
 */
export const FallbackEntrySchema = z.string().superRefine((value, ctx) => {
  const { providerId, model } = parseFallbackEntry(value);
  if (!ProviderIdSchema.safeParse(providerId).success) {
    ctx.addIssue({ code: 'custom', message: 'must be "provider" or "provider:model"' });
  } else if (model !== null && !ModelNameSchema.safeParse(model).success) {
    ctx.addIssue({ code: 'custom', message: `"${model}" is not a valid model name` });
  }
});

export function parseFallbackEntry(value: string): { providerId: string; model: string | null } {
  const index = value.indexOf(':');
  return index < 0
    ? { providerId: value, model: null }
    : { providerId: value.slice(0, index), model: value.slice(index + 1) };
}

const FallbacksSchema = z.partialRecord(
  z.enum([...WORKFLOW_ROLES, 'default']),
  z.array(FallbackEntrySchema).max(5),
);

/** A category's settings: the same keys as a workflow's, plus its budget. */
export const ProjectCategoryProfileSchema = WorkflowSettingsSchema.extend({
  budget: RunBudgetSchema.optional(),
  fallbacks: FallbacksSchema.optional(),
});

/** The global config may also map a category to another workflow. */
export const CategoryProfileSchema = ProjectCategoryProfileSchema.extend({
  workflow: z.enum(WORKFLOW_KINDS).optional(),
});
export type CategoryProfile = z.output<typeof CategoryProfileSchema>;

export const RoutingConfigSchema = z.strictObject({
  /** Category when no rule matches (`harness run`). */
  defaultCategory: CategoryEnum.default('complex-feature'),
  /**
   * Below this confidence the rules' answer counts as ambiguous: the
   * classifier is asked if enabled, else the top score (or precedence) wins.
   */
  ambiguityThreshold: z.number().min(0).max(1).default(0.3),
  /** Use the built-in keyword rules (see `harness route --rules`). */
  builtinRules: z.boolean().default(true),
  rules: z.array(RoutingRuleSchema).max(200).default([]),
  categories: z.partialRecord(CategoryEnum, CategoryProfileSchema).default({}),
  /** Fallback providers in order, per role or for every role (`default`). */
  fallbacks: FallbacksSchema.default({}),
  rateLimit: z
    .strictObject({
      /** Switch to the next candidate when one of `fallbackOn` happens. */
      fallback: z.boolean().default(true),
      /**
       * When no fallbacks are configured for a role, fall back to every other
       * registered provider (its default model), in registration order. No
       * provider is preferred: the configured one always goes first.
       */
      fallbackToOtherProviders: z.boolean().default(true),
      fallbackOn: z.array(z.enum(FALLBACK_SAFE_CODES)).default([...FALLBACK_SAFE_CODES]),
      /** How long a rate-limited provider is skipped by routing. */
      cooldownMs: z
        .number()
        .int()
        .min(0)
        .max(24 * 3_600_000)
        .default(15 * 60_000),
    })
    .prefault({}),
  availability: z
    .strictObject({
      /** Run each candidate's health check (installed, signed in) before routing to it. */
      check: z.boolean().default(true),
      cacheMs: z.number().int().min(0).default(60_000),
    })
    .prefault({}),
  classifier: z
    .strictObject({
      /** Ask an agent to classify requests the rules find ambiguous. Off by default. */
      enabled: z.boolean().default(false),
      /** Default: `defaultProvider`. Always runs read-only with a fresh session. */
      agent: ProviderIdSchema.optional(),
      model: ModelNameSchema.optional(),
      timeoutMs: z.number().int().min(5000).max(600_000).default(120_000),
      /** Classifier answers below this confidence are ignored. */
      minConfidence: z.number().min(0).max(1).default(0.6),
    })
    .prefault({}),
  /** Default budget for every task (categories and flags may lower or set it). */
  budget: RunBudgetSchema.default({}),
  /** Hard ceilings: no category, project, classifier or flag can exceed these. */
  limits: RunBudgetSchema.default({}),
});
export type RoutingConfig = z.output<typeof RoutingConfigSchema>;

/**
 * What a repository may set in `.harness/config.json` → `routing`: keyword
 * rules, provider/model preferences per category, fallbacks, and a budget
 * that can only lower the global one. It cannot remap categories to other
 * workflows or set classifier or limit options.
 */
export const ProjectRoutingSchema = z.strictObject({
  rules: z.array(ProjectRoutingRuleSchema).max(50).optional(),
  categories: z.partialRecord(CategoryEnum, ProjectCategoryProfileSchema).optional(),
  fallbacks: FallbacksSchema.optional(),
  budget: RunBudgetSchema.optional(),
});
export type ProjectRouting = z.output<typeof ProjectRoutingSchema>;
