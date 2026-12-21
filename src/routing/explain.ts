import { formatDuration, type WorkflowKind } from '../config/settings.js';
import { BUDGET_FIELDS, type BudgetField, type RunBudget } from '../orchestration/budget.js';
import type { CandidateCheck } from './availability.js';
import { TASK_CATEGORIES } from './categories.js';
import type { RoutingDecision } from './router.js';

const WORKFLOW_SHAPE: Readonly<Record<WorkflowKind, string>> = {
  quick: 'implement → commit; writes in a task worktree',
  fix: 'implement → validate → correct (bounded); writes in a task worktree',
  feature:
    'plan → implement → validate → review → one correction if needed → your approval; writes in a task worktree',
  review: 'read-only review of existing changes',
  architect: 'proposal → independent critique; optional revisions; read-only',
};

const BUDGET_LABELS: Readonly<Record<BudgetField, string>> = {
  maxAgentAttempts: 'agent attempts',
  maxDurationMs: 'active time',
  maxTokens: 'tokens',
  maxCostUsd: 'cost',
};

export function formatBudgetValue(field: BudgetField, value: number): string {
  switch (field) {
    case 'maxDurationMs':
      return formatDuration(value);
    case 'maxCostUsd':
      return `$${value.toFixed(2)}`;
    case 'maxAgentAttempts':
    case 'maxTokens':
      return String(value);
  }
}

export function formatBudget(
  budget: RunBudget,
  origins: Partial<Record<BudgetField, string>> = {},
): string {
  return BUDGET_FIELDS.map((field) => {
    const value = budget[field];
    if (value === undefined) return `${BUDGET_LABELS[field]} unlimited`;
    const origin = origins[field];
    return `${BUDGET_LABELS[field]} ≤ ${formatBudgetValue(field, value)}${origin === undefined ? '' : ` [${origin}]`}`;
  }).join(' · ');
}

function candidateLine(c: CandidateCheck): string {
  return `${c.providerId}${c.model === null ? '' : ` (${c.model})`} ${c.status}${c.reason === undefined || c.status === 'available' ? '' : `: ${c.reason}`}`;
}

/** A human-readable account of every routing decision and why it was made. */
export function explainRoute(decision: RoutingDecision): string {
  const lines: string[] = [];
  const words = decision.rules.words;
  const preview = decision.text.length > 100 ? `${decision.text.slice(0, 97)}…` : decision.text;
  lines.push(
    `Request    "${preview.replace(/\s+/g, ' ')}" (${String(words)} word${words === 1 ? '' : 's'})`,
  );
  lines.push(
    `Category   ${decision.category}  (${decision.categorySource}: ${decision.categoryReason})`,
  );

  const scored = TASK_CATEGORIES.filter((c) => (decision.rules.scores[c] ?? 0) > 0);
  if (scored.length > 0) {
    lines.push('Rule scores');
    for (const category of scored) {
      const matches = decision.rules.matches
        .filter((m) => m.category === category)
        .map(
          (m) =>
            `${m.ruleId}${m.source === 'builtin' ? '' : ` [${m.source}]`}: ${m.matched.join(', ')}`,
        );
      lines.push(
        `  ${category.padEnd(16)} ${String(decision.rules.scores[category]).padStart(4)}  ${matches.join('; ')}`,
      );
    }
  } else {
    lines.push('Rule scores  none matched');
  }
  if (decision.allowedCategories.length < TASK_CATEGORIES.length) {
    lines.push(`Allowed    ${decision.allowedCategories.join(', ')}`);
  }
  const c = decision.classifier;
  if (
    !c &&
    decision.rules.ambiguous &&
    decision.categorySource !== 'explicit' &&
    decision.categorySource !== 'command'
  ) {
    lines.push(
      'Classifier not used: off (--classify or routing.classifier.enabled asks an agent about unclear requests)',
    );
  }
  if (c) {
    lines.push(
      `Classifier ${c.status}: ${c.providerId}${c.model === null ? '' : ` (${c.model})`}${c.category === undefined ? '' : ` said ${c.category} (confidence ${String(c.confidence)})`}${c.reason === undefined ? '' : ` — ${c.reason}`}`,
    );
    if (c.usage) {
      lines.push(
        `           used ${String(c.usage.inputTokens + c.usage.outputTokens)} tokens${c.usage.costUsd === undefined ? '' : `, $${c.usage.costUsd.toFixed(4)}`}`,
      );
    }
  }
  lines.push(`Workflow   ${decision.workflow}  (${WORKFLOW_SHAPE[decision.workflow]})`);

  lines.push(`Roles${decision.availabilityChecked ? '' : '  (availability checks skipped)'}`);
  for (const r of decision.roles) {
    const chosen =
      r.selected === null
        ? 'NONE AVAILABLE'
        : `${r.selected} (${r.model ?? (r.defaultModel === null ? 'CLI default model' : `${r.defaultModel}, configured default`)})`;
    const timeout = decision.settings.timeouts[r.role];
    const modelFrom = decision.settings.origins[`models.${r.role}`];
    const model =
      r.model !== null && modelFrom !== undefined ? ` · model ${r.model} [${modelFrom}]` : '';
    lines.push(
      `  ${r.role.padEnd(12)} ${chosen}${timeout === undefined ? '' : `, ${formatDuration(timeout)}`}   preferred ${r.preferred} [${r.preferredFrom}]${model}`,
    );
    for (const candidate of r.candidates)
      lines.push(`               - ${candidateLine(candidate)}`);
    if (r.fallbacksFrom !== null) lines.push(`               fallbacks from ${r.fallbacksFrom}`);
    if (r.fallbacksDisabled !== null)
      lines.push(`               no fallbacks: ${r.fallbacksDisabled}`);
    if (r.modelNote !== null) lines.push(`               ${r.modelNote}`);
    if (r.chain.length > 1) {
      lines.push(
        `               switches ${r.chain.map((x) => (x.model === null ? x.providerId : `${x.providerId} (${x.model})`)).join(' → ')} on ${decision.fallbackOn.join(', ')} (rate limits and used-up credits count as RATE_LIMITED)`,
      );
    }
  }

  const s = decision.settings;
  const limits: string[] = [];
  if (
    decision.workflow === 'quick' ||
    decision.workflow === 'fix' ||
    decision.workflow === 'feature'
  ) {
    limits.push(
      `corrections ≤ ${String(s.maxCorrections)} [${s.origins['maxCorrections'] ?? 'default'}]`,
    );
    limits.push(
      s.validation.run
        ? `validation${s.validation.only ? ` (only ${s.validation.only.join(', ')})` : ''}${decision.workflow === 'quick' ? '' : ' required'}`
        : 'no validation',
    );
  }
  if (decision.workflow === 'architect') {
    limits.push(
      `revisions ≤ ${String(s.maxRevisions)} [${s.origins['maxRevisions'] ?? 'default'}]`,
    );
  }
  if (limits.length > 0) lines.push(`Limits     ${limits.join(' · ')}`);
  lines.push(`Budget     ${formatBudget(decision.budget.effective, decision.budget.origins)}`);
  for (const note of decision.budget.notes) lines.push(`           ${note}`);
  if (
    decision.budget.effective.maxTokens !== undefined ||
    decision.budget.effective.maxCostUsd !== undefined
  ) {
    lines.push('           tokens and cost count only where a provider reports them');
  }
  for (const problem of decision.problems) lines.push(`PROBLEM    ${problem}`);
  return `${lines.join('\n')}\n`;
}
