import { existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import { ReasoningEffortSchema, type ReasoningEffort } from '../core/agent/request.js';
import { HarnessError } from '../core/errors.js';

/**
 * Workflow settings: which provider and model each role uses, timeouts,
 * correction and revision limits, and validation selection. They come from
 * up to three layers, later ones winning field by field:
 *
 * 1. configuration files (global `~/.orch.id/config.json`, then
 *    `--config <file>`), under `workflows`;
 * 2. the project, `.harness/config.json` under `workflows` in the repository;
 * 3. the execution: command-line flags.
 *
 * Within a layer, `workflows.defaults` applies to every workflow and
 * `workflows.<name>` overrides it. Everything here is safe to take from
 * repository content: it can pick registered providers, model names and
 * limits, never executables, permissions or file locations.
 */

export const WORKFLOW_KINDS = ['quick', 'fix', 'feature', 'review', 'architect'] as const;
export type WorkflowKind = (typeof WORKFLOW_KINDS)[number];
export const DEFAULT_ARCHITECT_REVISIONS = 0;

export const WORKFLOW_ROLES = [
  'planner',
  'implementer',
  'reviewer',
  'corrector',
  'architect',
  'critic',
] as const;
export type WorkflowRole = (typeof WORKFLOW_ROLES)[number];

/** Roles each workflow uses. */
export const ROLES_OF: Readonly<Record<WorkflowKind, readonly WorkflowRole[]>> = {
  quick: ['implementer'],
  fix: ['implementer', 'corrector'],
  feature: ['planner', 'implementer', 'reviewer', 'corrector'],
  review: ['reviewer'],
  architect: ['architect', 'critic'],
};

export const ProviderIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, 'must be a provider id such as "codex" or "claude-code"');
/** Model names go to a CLI as one argv element; never let one look like a flag. */
export const ModelNameSchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,99}$/,
    'must be a model name such as "sonnet" or "gpt-5"',
  );
const TimeoutSchema = z
  .number()
  .int()
  .min(1000, 'at least 1000 ms')
  .max(24 * 3_600_000, 'at most 24 h');

const RoleEnum = z.enum(WORKFLOW_ROLES);

export const WorkflowSettingsSchema = z.strictObject({
  /** Provider id per role. */
  agents: z.partialRecord(RoleEnum, ProviderIdSchema).optional(),
  /** Model per role (the provider's default when unset). */
  models: z.partialRecord(RoleEnum, ModelNameSchema).optional(),
  /** Reasoning effort per role (the provider's default when unset). */
  efforts: z.partialRecord(RoleEnum, ReasoningEffortSchema).optional(),
  /** Milliseconds per agent role, plus `validation` for the whole validation step. */
  timeouts: z.partialRecord(z.enum([...WORKFLOW_ROLES, 'validation']), TimeoutSchema).optional(),
  /** Correction rounds after the first implementation (fix, feature): 0 or 1. */
  maxCorrections: z.number().int().min(0).max(1, 'at most 1: a task is corrected once').optional(),
  /** Revisions after the first proposal (architect). */
  maxRevisions: z.number().int().min(0).max(5).optional(),
  validation: z
    .strictObject({
      /** Run validation at all. Only `quick` may turn it off (it is off there by default). */
      run: z.boolean().optional(),
      /** Ids of configured commands to run (default: all). */
      only: z.array(z.string().min(1)).min(1).optional(),
      failFast: z.boolean().optional(),
    })
    .optional(),
});
export type WorkflowSettings = z.output<typeof WorkflowSettingsSchema>;

export const WorkflowsSettingsSchema = z.strictObject({
  defaults: WorkflowSettingsSchema.optional(),
  quick: WorkflowSettingsSchema.optional(),
  fix: WorkflowSettingsSchema.optional(),
  feature: WorkflowSettingsSchema.optional(),
  review: WorkflowSettingsSchema.optional(),
  architect: WorkflowSettingsSchema.optional(),
});
export type WorkflowsSettings = z.output<typeof WorkflowsSettingsSchema>;

export const DEFAULT_AGENTS: Readonly<Record<WorkflowRole, string>> = {
  planner: 'claude-code',
  implementer: 'codex',
  reviewer: 'claude-code',
  corrector: 'codex',
  architect: 'claude-code',
  // A different provider than the architect: a second opinion, not a self-review.
  critic: 'codex',
};

export const DEFAULT_TIMEOUTS: Readonly<Record<WorkflowRole | 'validation', number>> = {
  planner: 15 * 60_000,
  implementer: 45 * 60_000,
  reviewer: 15 * 60_000,
  corrector: 30 * 60_000,
  architect: 20 * 60_000,
  critic: 15 * 60_000,
  validation: 60 * 60_000,
};

const DEFAULT_MAX_CORRECTIONS: Readonly<Record<WorkflowKind, number>> = {
  quick: 0,
  fix: 1,
  feature: 1,
  review: 0,
  architect: 0,
};

/**
 * `category`: the global config's profile for the routed task category
 * (`routing.categories`). A project's category profile counts as `project`.
 */
export const SETTINGS_LAYER_NAMES = [
  'default',
  'config',
  'category',
  'project',
  'execution',
] as const;
export type SettingsLayerName = (typeof SETTINGS_LAYER_NAMES)[number];

export interface SettingsLayer {
  readonly name: Exclude<SettingsLayerName, 'default'>;
  readonly settings: WorkflowsSettings | undefined;
}

/** Plain data; stored with a task so a resume runs with the same settings. */
export const ResolvedWorkflowSettingsSchema = z.strictObject({
  kind: z.enum(WORKFLOW_KINDS),
  agents: z.partialRecord(RoleEnum, z.string()),
  models: z.partialRecord(RoleEnum, z.string()),
  /** Absent in settings stored before efforts existed. */
  efforts: z.partialRecord(RoleEnum, ReasoningEffortSchema).default({}),
  timeouts: z.partialRecord(z.enum([...WORKFLOW_ROLES, 'validation']), z.number()),
  maxCorrections: z.number().int(),
  maxRevisions: z.number().int(),
  validation: z.strictObject({
    run: z.boolean(),
    only: z.array(z.string()).nullable(),
    failFast: z.boolean().nullable(),
  }),
  /** Which layer each setting came from, e.g. `agents.implementer: project`. */
  origins: z.record(z.string(), z.enum(SETTINGS_LAYER_NAMES)),
});
export type ResolvedWorkflowSettings = z.output<typeof ResolvedWorkflowSettingsSchema>;

export class SettingsError extends HarnessError {
  constructor(message: string) {
    super('INVALID_SETTINGS', message);
  }
}

/** Merges the layers for one workflow. Later layers win; `defaults` < the workflow's own block. */
export function resolveWorkflowSettings(
  kind: WorkflowKind,
  layers: readonly SettingsLayer[],
): ResolvedWorkflowSettings {
  const roles = ROLES_OF[kind];
  const origins: Record<string, SettingsLayerName> = {};
  const agents: Partial<Record<WorkflowRole, string>> = {};
  const models: Partial<Record<WorkflowRole, string>> = {};
  const efforts: Partial<Record<WorkflowRole, ReasoningEffort>> = {};
  const timeouts: Partial<Record<WorkflowRole | 'validation', number>> = {};
  for (const role of roles) {
    agents[role] = DEFAULT_AGENTS[role];
    origins[`agents.${role}`] = 'default';
    timeouts[role] = DEFAULT_TIMEOUTS[role];
    origins[`timeouts.${role}`] = 'default';
  }
  timeouts.validation = DEFAULT_TIMEOUTS.validation;
  origins['timeouts.validation'] = 'default';
  let maxCorrections = DEFAULT_MAX_CORRECTIONS[kind];
  origins['maxCorrections'] = 'default';
  let maxRevisions = DEFAULT_ARCHITECT_REVISIONS;
  origins['maxRevisions'] = 'default';
  let run = kind !== 'quick';
  origins['validation.run'] = 'default';
  let only: string[] | null = null;
  let failFast: boolean | null = null;

  for (const layer of layers) {
    for (const block of [layer.settings?.defaults, layer.settings?.[kind]]) {
      if (!block) continue;
      for (const role of roles) {
        const agent = block.agents?.[role];
        if (agent !== undefined) {
          agents[role] = agent;
          origins[`agents.${role}`] = layer.name;
        }
        const model = block.models?.[role];
        if (model !== undefined) {
          models[role] = model;
          origins[`models.${role}`] = layer.name;
        }
        const effort = block.efforts?.[role];
        if (effort !== undefined) {
          efforts[role] = effort;
          origins[`efforts.${role}`] = layer.name;
        }
        const timeout = block.timeouts?.[role];
        if (timeout !== undefined) {
          timeouts[role] = timeout;
          origins[`timeouts.${role}`] = layer.name;
        }
      }
      if (block.timeouts?.validation !== undefined) {
        timeouts.validation = block.timeouts.validation;
        origins['timeouts.validation'] = layer.name;
      }
      if (block.maxCorrections !== undefined) {
        maxCorrections = block.maxCorrections;
        origins['maxCorrections'] = layer.name;
      }
      if (block.maxRevisions !== undefined) {
        maxRevisions = block.maxRevisions;
        origins['maxRevisions'] = layer.name;
      }
      if (block.validation?.run !== undefined) {
        run = block.validation.run;
        origins['validation.run'] = layer.name;
      }
      if (block.validation?.only !== undefined) {
        only = [...block.validation.only];
        origins['validation.only'] = layer.name;
      }
      if (block.validation?.failFast !== undefined) {
        failFast = block.validation.failFast;
        origins['validation.failFast'] = layer.name;
      }
    }
  }
  if (!run && (kind === 'fix' || kind === 'feature')) {
    throw new SettingsError(
      `Validation is required for "${kind}" (set by ${origins['validation.run'] ?? '?'} settings); only "quick" can run without it`,
    );
  }
  return {
    kind,
    agents,
    models,
    efforts,
    timeouts,
    maxCorrections,
    maxRevisions,
    validation: { run, only, failFast },
    origins,
  };
}

/** Recursively merges plain JSON objects; arrays and scalars of `over` replace those of `base`. */
export function mergeJson(base: unknown, over: unknown): unknown {
  if (!isPlainObject(base) || !isPlainObject(over)) return over === undefined ? base : over;
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) result[key] = mergeJson(base[key], value);
  return result;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** `HARNESS_HOME`, else `~/.orch.id`: data and the global config live here. */
export function defaultHarnessHome(env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['HARNESS_HOME'];
  if (fromEnv !== undefined && fromEnv !== '') return path.resolve(fromEnv);
  const home = os.homedir();
  const current = path.join(home, '.orch.id');
  // Saved runs can contain absolute worktree paths. Keep existing data in
  // place until the checkout and data directories can be migrated together.
  const legacy = path.join(home, '.codexclaude-harness');
  return !existsSync(current) && existsSync(legacy) ? legacy : current;
}

/** Parses `20m`, `90s`, `1h30m`, `500ms` or plain milliseconds. */
export function parseDuration(text: string): number {
  const trimmed = text.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const re = /(\d+(?:\.\d+)?)(ms|s|m|h)/gy;
  let total = 0;
  let matched = 0;
  for (let m = re.exec(trimmed); m; m = re.exec(trimmed)) {
    const value = Number(m[1]);
    const unit = m[2];
    total += value * (unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : 3_600_000);
    matched = re.lastIndex;
  }
  if (matched === 0 || matched !== trimmed.length) {
    throw new SettingsError(`Invalid duration "${text}" (use e.g. 90s, 20m, 1h30m)`);
  }
  return Math.round(total);
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${String(ms)}ms`;
  const s = Math.round(ms / 1000);
  if (s < 60) return `${String(s)}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 === 0 ? `${String(m)}m` : `${String(m)}m${String(s % 60)}s`;
  const h = Math.floor(m / 60);
  return m % 60 === 0 ? `${String(h)}h` : `${String(h)}h${String(m % 60)}m`;
}
