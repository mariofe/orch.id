import { formatValidationFeedback } from '../../validation/workflow.js';
import type { ValidationRunReport } from '../../validation/runner.js';
import type { ImplementationPlan, Review } from './schemas.js';
import { BLOCKING_SEVERITIES } from './schemas.js';

export function formatPlan(plan: ImplementationPlan): string {
  return [
    `Summary: ${plan.summary}`,
    `Approach: ${plan.approach}`,
    'Acceptance criteria:',
    ...plan.acceptanceCriteria.map(
      (c) => `- ${c.id}: ${c.description} (verify: ${c.verification})`,
    ),
    'Affected areas:',
    ...plan.affectedAreas.map((a) => `- ${a.path} [${a.change}] ${a.reason}`),
    'Risks:',
    ...(plan.risks.length === 0
      ? ['- none identified']
      : plan.risks.map((r) => `- (${r.severity}) ${r.description}; mitigation: ${r.mitigation}`)),
    'Steps:',
    ...plan.steps.map((s, i) => `${String(i + 1)}. ${s}`),
  ].join('\n');
}

export function formatReviewFeedback(review: Review): string {
  const blocking = review.findings.filter((f) => BLOCKING_SEVERITIES.has(f.severity));
  const optional = review.findings.filter((f) => !BLOCKING_SEVERITIES.has(f.severity));
  const unmet = review.criteria.filter((c) => c.status !== 'met');
  const finding = (f: Review['findings'][number]) => {
    const where = f.file === '' ? '' : ` ${f.file}${f.line === null ? '' : `:${String(f.line)}`}`;
    return `- [${f.severity}/${f.category}]${where}: ${f.description}${f.suggestion === '' ? '' : `\n  Suggested fix: ${f.suggestion}`}`;
  };
  return [
    `Independent review requested changes. ${review.summary}`,
    ...(unmet.length > 0
      ? [
          'Acceptance criteria not met:',
          ...unmet.map((c) => `- ${c.id} (${c.status}): ${c.evidence}`),
        ]
      : []),
    ...(blocking.length > 0 ? ['Must fix:', ...blocking.map(finding)] : []),
    ...(optional.length > 0 ? ['Optional:', ...optional.map(finding)] : []),
  ].join('\n');
}

export function formatValidationForCorrection(report: ValidationRunReport): string {
  return formatValidationFeedback(report);
}
