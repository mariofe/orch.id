import type { ValidationRunReport } from '../../validation/runner.js';
import type { ChangeSnapshot, CorrectionRequest, ImplementationPlan, Review } from './schemas.js';

/** One-paragraph summary of the findings that started a correction round. */
export function summarizeFindings(
  source: 'validation' | 'review',
  data: { report?: ValidationRunReport; review?: Review },
): string {
  const parts: string[] = [];
  // Both kinds of findings are summarized when both are given (a correction can address both).
  if (data.report) {
    for (const result of data.report.results.filter((r) => !r.passed)) {
      const first = result.diagnostics[0];
      parts.push(
        `${result.id} (${result.kind}) ${result.status}${result.exitCode === undefined ? '' : `, exit ${String(result.exitCode)}`}${
          first
            ? `: ${first.file ?? ''}${first.line === undefined ? '' : `:${String(first.line)}`} ${first.message}`
            : ''
        }`,
      );
    }
  }
  if (data.review) {
    for (const f of data.review.findings
      .filter((x) => x.severity === 'blocker' || x.severity === 'major')
      .slice(0, 3)) {
      parts.push(
        `[${f.severity}] ${f.file}${f.line === null ? '' : `:${String(f.line)}`} ${f.description}`,
      );
    }
    const unmet = data.review.criteria
      .filter((c) => c.status !== 'met')
      .map((c) => `${c.id} ${c.status}`);
    if (unmet.length > 0) parts.push(`criteria: ${unmet.join(', ')}`);
  }
  const text = `${source === 'validation' ? 'validation failed' : 'review requested changes'}: ${parts.join('; ') || 'no details'}`;
  return text.length > 600 ? `${text.slice(0, 597)}…` : text;
}

/**
 * What a fresh session needs to continue the work. Built deterministically
 * from validated workflow data. It deliberately has no requirements or
 * acceptance-criteria fields: those are always supplied separately (as
 * required context items), so compaction can never lose or rewrite them.
 */
export interface CompactionSummary {
  readonly decisions: readonly string[];
  readonly implementationState: readonly string[];
  readonly unresolvedIssues: readonly string[];
  readonly fileReferences: readonly string[];
  readonly failedApproaches: readonly string[];
}

export function buildCompactionSummary(data: {
  readonly plan?: ImplementationPlan;
  readonly validation?: ValidationRunReport;
  readonly review?: Review;
  readonly snapshot?: ChangeSnapshot;
  readonly correction?: CorrectionRequest;
  readonly correctionsUsed: number;
}): CompactionSummary {
  const { plan, validation, review, snapshot, correction } = data;
  const decisions: string[] = [];
  if (plan) {
    decisions.push(`Approach: ${plan.approach}`);
    plan.steps.forEach((s, i) => decisions.push(`Planned step ${String(i + 1)}: ${s}`));
    for (const r of plan.risks)
      decisions.push(`Risk (${r.severity}): ${r.description}; mitigation: ${r.mitigation}`);
  }

  const implementationState: string[] = [];
  if (snapshot) {
    implementationState.push(
      `Last reviewed commit ${snapshot.commit.slice(0, 12)} (round ${String(snapshot.round)}): ${String(snapshot.summary.filesChanged)} files changed, +${String(snapshot.summary.additions)}/-${String(snapshot.summary.deletions)}`,
    );
  }
  if (validation) {
    implementationState.push(
      `Latest validation ${validation.passed ? 'passed' : 'failed'}: ${validation.results.map((r) => `${r.id} ${r.status}`).join(', ')}`,
    );
  }
  if (review) implementationState.push(`Latest review: ${review.verdict}`);
  implementationState.push(
    `Corrections used: ${String(data.correctionsUsed)}${correction ? ` of ${String(correction.maxAttempts)}` : ''}`,
  );

  const unresolvedIssues: string[] = [];
  if (correction)
    unresolvedIssues.push(
      `Current (${correction.source}): ${correction.rounds.at(-1)?.summary ?? correction.source}`,
    );
  if (validation && !validation.passed) {
    for (const r of validation.results.filter((x) => !x.passed)) {
      for (const d of r.diagnostics.slice(0, 5)) {
        unresolvedIssues.push(
          `${r.id}: ${d.file ?? '?'}${d.line === undefined ? '' : `:${String(d.line)}`} ${d.message}`,
        );
      }
    }
  } else if (review?.verdict === 'request-changes') {
    for (const f of review.findings.filter(
      (x) => x.severity === 'blocker' || x.severity === 'major',
    )) {
      unresolvedIssues.push(
        `[${f.severity}/${f.category}] ${f.file}${f.line === null ? '' : `:${String(f.line)}`}: ${f.description}`,
      );
    }
    for (const c of review.criteria.filter((x) => x.status !== 'met'))
      unresolvedIssues.push(`${c.id} ${c.status}: ${c.evidence}`);
  }

  const files = new Set<string>();
  for (const a of plan?.affectedAreas ?? []) files.add(a.path);
  for (const f of snapshot?.files ?? []) files.add(f.path);
  for (const r of validation?.results ?? [])
    for (const d of r.diagnostics) if (d.file) files.add(d.file);
  for (const f of review?.findings ?? []) if (f.file) files.add(f.file);

  // Every round but the current one is an approach that was tried and failed.
  const failedApproaches = (correction?.rounds.slice(0, -1) ?? []).map(
    (r) => `Round ${String(r.attempt)} (code after ${r.after}): ${r.summary}`,
  );
  return {
    decisions,
    implementationState,
    unresolvedIssues: unresolvedIssues.slice(0, 30),
    fileReferences: [...files].slice(0, 40),
    failedApproaches,
  };
}

export function renderCompactionSummary(summary: CompactionSummary): string {
  const section = (title: string, lines: readonly string[]) =>
    lines.length === 0 ? [] : [`${title}:`, ...lines.map((l) => `- ${l}`)];
  return [
    'Summary of the work so far (the earlier conversation is not available; the requirements and acceptance criteria are given separately and take precedence).',
    ...section('Decisions already made', summary.decisions),
    ...section('Current implementation state', summary.implementationState),
    ...section('Unresolved issues', summary.unresolvedIssues),
    ...section('Relevant files', summary.fileReferences),
    ...section('Approaches that already failed (do not repeat them)', summary.failedApproaches),
  ].join('\n');
}
