import type { Review } from './schemas.js';

/**
 * Which result a development task (feature, fix, quick) ended with, in one sentence,
 * so a review of the first round isn't mistaken for the verdict on the final code.
 * Built from validated task data, never by an agent.
 */
export interface DevelopmentOutcomeInput {
  readonly status: string;
  readonly branch: string | null;
  /** Null when no validation ran. */
  readonly validationPassed: boolean | null;
  /** Null when the workflow has no review (fix, quick) or it hasn't run. */
  readonly review: Pick<Review, 'verdict' | 'findings' | 'criteria'> | null;
  /** Correction rounds used. */
  readonly corrections: number;
}

export interface DevelopmentOutcome {
  /** `final`: there is a result to use; `none`: there isn't (yet). */
  readonly kind: 'final' | 'none';
  /** True when something needs the person's attention before merging. */
  readonly attention: boolean;
  readonly headline: string;
}

export function developmentOutcome(input: DevelopmentOutcomeInput): DevelopmentOutcome {
  const where = input.branch ? ` on ${input.branch}` : '';
  if (input.status === 'failed' || input.status === 'canceled') {
    return {
      kind: 'none',
      attention: true,
      headline: `No final solution: the task ${input.status === 'failed' ? 'failed' : 'was canceled'}.${input.branch ? ` The last attempt stays on ${input.branch} for inspection; it is not a validated result.` : ''}`,
    };
  }
  if (input.status !== 'succeeded' && input.status !== 'awaiting-approval') {
    return {
      kind: 'none',
      attention: false,
      headline: 'No final solution yet: the task is still running.',
    };
  }
  const corrected = input.corrections > 0;
  const parts = [
    `Final solution: the ${corrected ? 'corrected implementation (after the correction round)' : 'implementation'}${where}.`,
  ];
  if (input.validationPassed === true) parts.push('Validation passed on it.');
  if (input.validationPassed === null) parts.push('No validation ran on it.');
  let attention = input.validationPassed !== true;
  const approved = input.review === null ? null : reviewApproved(input.review);
  if (approved === true) parts.push('The reviewer approved it.');
  if (approved === false) {
    if (corrected) {
      parts.push(
        'The review of the first round asked for changes, which went into the correction round. That round passed validation but was not reviewed again, so check in the diff that the findings were addressed.',
      );
    } else {
      attention = true;
      parts.push(
        'The reviewer asked for changes that were not applied; read the review findings before merging.',
      );
    }
  }
  if (input.status === 'awaiting-approval') {
    attention = true;
    parts.push('It is waiting for your approval.');
  }
  return { kind: 'final', attention, headline: parts.join(' ') };
}

/**
 * The workflow's reading of a review (`decideReview`): approved only with an approve
 * verdict, no blocker or major finding and every assessed criterion met.
 */
export function reviewApproved(review: Pick<Review, 'verdict' | 'findings' | 'criteria'>): boolean {
  return (
    review.verdict === 'approve' &&
    !review.findings.some((f) => f.severity === 'blocker' || f.severity === 'major') &&
    review.criteria.every((c) => c.status === 'met')
  );
}

/** The last line of a review: what the verdict means for the changes. */
export function reviewConclusion(r: Pick<Review, 'verdict' | 'findings' | 'criteria'>): string {
  const blocking = r.findings.filter((f) => f.severity === 'blocker' || f.severity === 'major');
  const unmet = r.criteria.filter((c) => c.status !== 'met').length;
  if (reviewApproved(r))
    return 'Conclusion: the changes are fine as they are. No blocker or major findings.';
  const reasons = [
    ...(blocking.length > 0
      ? [`${String(blocking.length)} blocker/major finding${blocking.length === 1 ? '' : 's'}`]
      : []),
    ...(unmet > 0 ? [`${String(unmet)} criteri${unmet === 1 ? 'on' : 'a'} not met`] : []),
  ];
  return `Conclusion: changes needed before merging${reasons.length > 0 ? ` (${reasons.join(', ')})` : ''}. Fix what the findings above describe.`;
}
