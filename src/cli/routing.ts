import type { Command } from 'commander';

import { formatDuration, SettingsError, type WorkflowKind } from '../config/settings.js';
import type { Container } from '../container.js';
import { RunBudgetSchema, type RunBudget } from '../orchestration/budget.js';
import { isTaskCategory, TASK_CATEGORIES } from '../routing/categories.js';
import { explainRoute, formatBudget } from '../routing/explain.js';
import { RoutingError, type RoutingDecision } from '../routing/router.js';
import type { ProjectCheck } from '../workflows/tasks.js';
import { loadProjectConfig } from '../validation/project-config.js';
import { detectRepository } from '../workspace/repository.js';
import {
  duration,
  executionSettings,
  integer,
  printJson,
  usage,
  type CommandContext,
  type ExecutionFlags,
} from './shared.js';

export interface RoutingFlags extends ExecutionFlags {
  readonly dryRun?: boolean;
  /** `--no-fallback` sets false. */
  readonly fallback?: boolean;
  /** `--no-check` sets false. */
  readonly check?: boolean;
  readonly maxAttempts?: number;
  readonly maxDuration?: string;
  readonly maxTokens?: number;
  readonly maxCost?: string;
  readonly category?: string;
  readonly classify?: boolean;
  readonly readOnly?: boolean;
}

/** Budget, fallback and dry-run options, shared by every workflow command. */
export function addRoutingOptions(command: Command): Command {
  return command
    .option(
      '--max-attempts <n>',
      'budget: agent attempts for the whole task',
      integer('--max-attempts'),
    )
    .option('--max-duration <duration>', 'budget: active time for the whole task, e.g. 45m')
    .option(
      '--max-tokens <n>',
      'budget: tokens, where providers report them',
      integer('--max-tokens'),
    )
    .option('--max-cost <usd>', 'budget: cost in USD, where providers report it')
    .option('--no-fallback', 'use only the preferred provider per role (no fallbacks)')
    .option('--no-check', 'skip provider health checks while routing')
    .option('--dry-run', 'show the routing decision and stop; nothing runs');
}

export function budgetFromFlags(flags: RoutingFlags): RunBudget | undefined {
  const candidate: Record<string, number> = {};
  if (flags.maxAttempts !== undefined) candidate['maxAgentAttempts'] = flags.maxAttempts;
  if (flags.maxDuration !== undefined) {
    candidate['maxDurationMs'] = duration(flags.maxDuration, '--max-duration');
  }
  if (flags.maxTokens !== undefined) candidate['maxTokens'] = flags.maxTokens;
  if (flags.maxCost !== undefined) {
    const cost = Number(flags.maxCost.replace(/^\$/, ''));
    if (!Number.isFinite(cost) || cost <= 0) {
      throw usage(`--max-cost expects an amount in USD, e.g. 2.50, got "${flags.maxCost}"`);
    }
    candidate['maxCostUsd'] = cost;
  }
  if (Object.keys(candidate).length === 0) return undefined;
  const parsed = RunBudgetSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw usage(
      `Invalid budget ${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid value'}`,
    );
  }
  return parsed.data;
}

/**
 * Routes a request: global config < category profile < project
 * `.harness/config.json` (working tree) < flags, plus availability and budget.
 */
export async function routeTask(
  container: Container,
  options: {
    readonly directory: string;
    readonly text: string;
    readonly workflows: readonly WorkflowKind[];
    readonly flags: RoutingFlags;
    readonly signal?: AbortSignal;
  },
): Promise<{ root: string; decision: RoutingDecision }> {
  const { flags } = options;
  const { root } = await detectRepository(container.git, options.directory);
  const project = await loadProjectConfig({ directory: root });
  if (flags.category !== undefined && !isTaskCategory(flags.category)) {
    throw usage(
      `--category: "${flags.category}" is not a category (${TASK_CATEGORIES.join(', ')})`,
    );
  }
  const budget = budgetFromFlags(flags);
  let decision: RoutingDecision;
  try {
    decision = await container.router.route({
      text: options.text,
      repository: root,
      workflows: options.workflows,
      ...(flags.category !== undefined &&
        isTaskCategory(flags.category) && { category: flags.category }),
      ...(flags.classify !== undefined && { classify: flags.classify }),
      project: {
        ...(project?.config.workflows && { workflows: project.config.workflows }),
        ...(project?.config.routing && { routing: project.config.routing }),
      },
      execution: (kind) => executionSettings(kind, flags),
      ...(budget && { budget }),
      fallback: flags.fallback !== false,
      ...(flags.check === false && { checkAvailability: false }),
      ...(options.signal && { signal: options.signal }),
    });
  } catch (error) {
    if (error instanceof SettingsError) throw usage(error.message);
    if (error instanceof RoutingError && error.code === 'ROUTING_INVALID')
      throw usage(error.message);
    throw error;
  }
  // A preferred provider that does not exist is a configuration mistake, not an outage.
  const known = container.agents.ids().filter((id) => !id.startsWith('fallback-'));
  for (const role of decision.roles) {
    if (role.candidates[0]?.status === 'unregistered') {
      throw usage(
        `Unknown provider "${role.preferred}" for ${role.role} (from ${role.preferredFrom} settings). Available: ${known.join(', ')}`,
      );
    }
  }
  return { root, decision };
}

/** The model a role runs with, including the provider's configured default. */
function modelLabel(r: RoutingDecision['roles'][number]): string {
  if (r.selected === null) return '';
  if (r.model !== null) return ` (${r.model})`;
  return r.defaultModel === null
    ? ' (CLI default model)'
    : ` (${r.defaultModel}, configured default)`;
}

/** Compact route summary printed (on stderr) before a task runs. */
export function describeRoute(decision: RoutingDecision): string[] {
  const lines = [
    `category    ${decision.category} (${decision.categorySource}) → ${decision.workflow}`,
  ];
  for (const r of decision.roles) {
    const timeout = decision.settings.timeouts[r.role];
    const origin = r.preferredFrom;
    const fallback =
      r.chain.length > 1
        ? `  (falls back to ${r.chain
            .slice(1)
            .map((c) => c.providerId)
            .join(', ')})`
        : '';
    const instead =
      r.selected !== null && r.selected !== r.preferred ? `  (instead of ${r.preferred})` : '';
    lines.push(
      `${r.role.padEnd(12)}${r.selected ?? 'none available'}${modelLabel(r)}${timeout === undefined ? '' : `, ${formatDuration(timeout)}`}${origin === 'default' ? '' : `  [${origin}]`}${instead}${fallback}`,
    );
  }
  if (Object.keys(decision.budget.effective).length > 0) {
    lines.push(`budget      ${formatBudget(decision.budget.effective, decision.budget.origins)}`);
  }
  return lines;
}

/** `--dry-run` / `harness route`: the full decision, on stdout. Nothing runs. */
export function printDryRun(
  ctx: CommandContext,
  decision: RoutingDecision,
  options: { json: boolean; root: string; project?: ProjectCheck | undefined },
): void {
  const validation = options.project?.validation ?? null;
  const usesValidation =
    decision.workflow !== 'review' &&
    decision.workflow !== 'architect' &&
    decision.settings.validation.run;
  if (options.json) {
    printJson(ctx.io, {
      dryRun: true,
      repository: options.root,
      ...decision,
      validation: usesValidation ? validation : null,
    });
    return;
  }
  const lines = [explainRoute(decision).trimEnd()];
  if (usesValidation) {
    if (validation) {
      const selected = decision.settings.validation.only;
      const commands = validation.commands.filter(
        (c) => selected === null || selected.includes(c.id),
      );
      lines.push(
        `Validation ${commands.map((c) => c.id).join(', ') || 'none selected'} from ${validation.source} (${validation.trusted ? 'trusted' : 'not trusted yet: you will be asked'})`,
      );
    } else {
      lines.push(
        decision.workflow === 'quick'
          ? 'Validation none configured'
          : 'Validation NONE CONFIGURED: this workflow needs .harness/config.json validation commands (harness init)',
      );
    }
  }
  lines.push('', 'Dry run: nothing was executed.');
  ctx.io.out(`${lines.join('\n')}\n`);
}
