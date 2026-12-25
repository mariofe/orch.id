import { describe, expect, it } from 'vitest';

import { formatArchitectureMarkdown } from '../../src/workflows/architect/format.js';
import { architectOutcome } from '../../src/workflows/architect/outcome.js';
import {
  ArchitectureProposalSchema,
  type ArchitectResult,
} from '../../src/workflows/architect/schemas.js';
import { SHORTENED_MARKER } from '../../src/workflows/feature/schemas.js';
import { developmentOutcome, reviewConclusion } from '../../src/workflows/feature/outcome.js';
import type { Review } from '../../src/workflows/feature/schemas.js';
import { PROPOSAL, REVISE, REVISED, SOUND } from '../cli/harness.js';

const base = { baseCommit: 'abc1234' };

describe('ArchitectureProposalSchema', () => {
  it('shortens a decision over its limit instead of rejecting the proposal', () => {
    const [decision] = PROPOSAL.decisions;
    const proposal = ArchitectureProposalSchema.parse({
      ...PROPOSAL,
      decisions: [{ ...decision, decision: 'd'.repeat(4504) }],
    });
    expect(proposal.decisions[0]?.decision).toHaveLength(2000);
    expect(proposal.decisions[0]?.decision.endsWith(SHORTENED_MARKER)).toBe(true);
  });
});

describe('architectOutcome', () => {
  it('names the accepted, revised proposal as the final solution', () => {
    const result: ArchitectResult = {
      ...base,
      proposal: REVISED,
      critique: SOUND,
      accepted: true,
      revisions: 1,
    };
    const outcome = architectOutcome(result);
    expect(outcome.status).toBe('accepted');
    expect(outcome.headline).toBe(
      'Final solution: "Greeting service v2", the proposal as revised once. The critic accepted it, so implement it as written.',
    );
    expect(outcome.requiredChanges).toEqual([]);
    expect(outcome.implementationPrompt).toContain('Implement "Greeting service v2".');
    expect(outcome.implementationPrompt).toContain('1. Add tests\n2. Refactor');
    expect(outcome.implementationPrompt).not.toContain('review concerns');
  });

  it('turns unaddressed blocker/major concerns into required changes and puts them in the prompt', () => {
    const result: ArchitectResult = {
      ...base,
      proposal: PROPOSAL,
      critique: {
        ...REVISE,
        concerns: [
          ...REVISE.concerns,
          { severity: 'minor', topic: 'Naming', description: 'greet is vague', suggestion: '' },
        ],
      },
      accepted: false,
      revisions: 0,
    };
    const outcome = architectOutcome(result);
    expect(outcome.status).toBe('accepted-with-changes');
    expect(outcome.headline).toMatch(
      /^Final solution: "Greeting service v1", the first proposal, with the 1 required change below\./,
    );
    expect(outcome.requiredChanges).toEqual(['Input: Validate']);
    expect(outcome.optionalChanges).toEqual(['Naming: greet is vague']);
    expect(outcome.implementationPrompt).toContain(
      'Also address these review concerns:\n- Input: Validate',
    );
    expect(outcome.implementationPrompt).toContain('Likely files: src/greet.mjs');
  });

  it('prints recommendations without decision IDs and folds the handoff prompt', () => {
    const markdown = formatArchitectureMarkdown({
      ...base,
      proposal: PROPOSAL,
      critique: REVISE,
      accepted: false,
      revisions: 0,
    });
    expect(markdown).toContain('## Recommendations\n\n### Module boundary');
    expect(markdown).not.toContain('DEC-1');
    expect(markdown).toContain('<summary>Why this choice</summary>');
    expect(markdown).toContain('<summary>Review findings</summary>');
    expect(markdown).toContain('<summary>Background and details</summary>');
    expect(markdown).toMatch(
      /<summary>Implementation prompt<\/summary>\n\n```text[\s\S]*```\n\n<\/details>\n$/,
    );
    expect(markdown).not.toContain('## Final solution');
  });
});

describe('developmentOutcome', () => {
  const review = (overrides: Partial<Review> = {}) =>
    ({ verdict: 'approve', findings: [], criteria: [], ...overrides }) as Review;
  const blocking = review({
    verdict: 'request-changes',
    findings: [
      {
        severity: 'major',
        category: 'correctness',
        file: 'a.ts',
        line: 1,
        description: 'Wrong',
        suggestion: '',
      },
    ] as Review['findings'],
  });

  it('says the corrected round is final when the first review asked for changes', () => {
    const outcome = developmentOutcome({
      status: 'succeeded',
      branch: 'feature/x-1234567',
      validationPassed: true,
      review: blocking,
      corrections: 1,
    });
    expect(outcome).toMatchObject({ kind: 'final', attention: false });
    expect(outcome.headline).toMatch(
      /^Final solution: the corrected implementation \(after the correction round\) on feature\/x-1234567\. Validation passed on it\. The review of the first round asked for changes/,
    );
  });

  it('flags unapplied review findings, pending approval and failures', () => {
    expect(
      developmentOutcome({
        status: 'awaiting-approval',
        branch: 'b',
        validationPassed: true,
        review: blocking,
        corrections: 0,
      }),
    ).toMatchObject({ kind: 'final', attention: true });
    expect(
      developmentOutcome({
        status: 'succeeded',
        branch: 'b',
        validationPassed: true,
        review: review(),
        corrections: 0,
      }).headline,
    ).toBe(
      'Final solution: the implementation on b. Validation passed on it. The reviewer approved it.',
    );
    expect(
      developmentOutcome({
        status: 'failed',
        branch: 'b',
        validationPassed: false,
        review: null,
        corrections: 1,
      }),
    ).toMatchObject({ kind: 'none', headline: expect.stringMatching(/^No final solution/) });
  });

  it('concludes a review in one line', () => {
    expect(reviewConclusion(review())).toMatch(/^Conclusion: the changes are fine/);
    expect(reviewConclusion(blocking)).toBe(
      'Conclusion: changes needed before merging (1 blocker/major finding). Fix what the findings above describe.',
    );
  });
});
