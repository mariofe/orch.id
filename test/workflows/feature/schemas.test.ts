import { describe, expect, it } from 'vitest';

import { toPortableJsonSchema } from '../../../src/core/agent/execute.js';
import { z } from 'zod';

import { ImplementationPlanSchema, ReviewSchema } from '../../../src/workflows/feature/schemas.js';
import { decideReview } from '../../../src/workflows/feature/workflow.js';
import { APPROVE, major, met, PLAN, REQUEST_CHANGES } from './fixtures.js';
import type { ValidationRunReport } from '../../../src/validation/runner.js';

const passedReport = { passed: true } as ValidationRunReport;

describe('ImplementationPlanSchema', () => {
  it('accepts a complete plan', () => {
    expect(ImplementationPlanSchema.parse(PLAN)).toEqual(PLAN);
  });

  it.each([
    ['no acceptance criteria', { acceptanceCriteria: [] }],
    [
      'badly named criteria',
      { acceptanceCriteria: [{ ...PLAN.acceptanceCriteria[0]!, id: 'one' }] },
    ],
    [
      'duplicate criteria',
      { acceptanceCriteria: [PLAN.acceptanceCriteria[0]!, PLAN.acceptanceCriteria[0]!] },
    ],
    [
      'absolute affected paths',
      { affectedAreas: [{ path: '/etc/passwd', change: 'modify', reason: '' }] },
    ],
    [
      'escaping affected paths',
      { affectedAreas: [{ path: '../x', change: 'modify', reason: '' }] },
    ],
    ['blank summary', { summary: '   ' }],
    ['huge steps', { steps: ['x'.repeat(2000)] }],
    ['missing fields', { risks: undefined }],
  ])('rejects %s', (_name, patch) => {
    expect(ImplementationPlanSchema.safeParse({ ...PLAN, ...patch }).success).toBe(false);
  });
});

describe('ReviewSchema', () => {
  it('accepts consistent reviews', () => {
    expect(ReviewSchema.safeParse(APPROVE).success).toBe(true);
    expect(ReviewSchema.safeParse(REQUEST_CHANGES).success).toBe(true);
    expect(
      ReviewSchema.safeParse({
        ...APPROVE,
        findings: [{ ...major, severity: 'nit', line: null, file: '' }],
      }).success,
    ).toBe(true);
    expect(
      ReviewSchema.safeParse({
        ...REQUEST_CHANGES,
        findings: [],
        criteria: [{ ...met('AC-1'), status: 'not-met' }],
      }).success,
    ).toBe(true);
  });

  it.each([
    [
      'approve with a major finding',
      { ...APPROVE, findings: [major] },
      'with blocker/major findings',
    ],
    [
      'approve with an unmet criterion',
      { ...APPROVE, criteria: [{ ...met('AC-1'), status: 'not-met' }] },
      'criteria not met: AC-1',
    ],
    [
      'approve with an unclear criterion',
      { ...APPROVE, criteria: [{ ...met('AC-1'), status: 'unclear' }] },
      'criteria not met',
    ],
    [
      'request-changes with nothing to change',
      { ...REQUEST_CHANGES, findings: [] },
      'without blocker/major findings',
    ],
    [
      'request-changes with only nits',
      { ...REQUEST_CHANGES, findings: [{ ...major, severity: 'minor' }] },
      'without blocker/major',
    ],
    ['duplicate criteria', { ...APPROVE, criteria: [met('AC-1'), met('AC-1')] }, 'duplicate'],
  ])('rejects a contradictory review: %s', (_name, review, message) => {
    const result = ReviewSchema.safeParse(review);
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).toContain(message);
  });
});

describe('portable agent schemas', () => {
  /** Every object closed with all properties required; no regex or string-length keywords. */
  function assertPortable(node: unknown, where = '$'): void {
    if (Array.isArray(node)) {
      node.forEach((n, i) => {
        assertPortable(n, `${where}[${String(i)}]`);
      });
      return;
    }
    if (node === null || typeof node !== 'object') return;
    const record = node as Record<string, unknown>;
    for (const key of ['pattern', 'minLength', 'maxLength', 'format']) {
      expect(record[key], `${where}.${key}`).toBeUndefined();
    }
    if (record['type'] === 'object' && record['properties']) {
      expect(record['additionalProperties'], where).toBe(false);
      expect([...((record['required'] as string[] | undefined) ?? [])].sort()).toEqual(
        Object.keys(record['properties']).sort(),
      );
    }
    for (const [key, value] of Object.entries(record)) assertPortable(value, `${where}.${key}`);
  }

  it.each([
    ['plan', ImplementationPlanSchema],
    ['review', ReviewSchema],
  ])('%s schema works for Claude and Codex structured output', (_name, schema) => {
    assertPortable(toPortableJsonSchema(z.toJSONSchema(schema, { io: 'input' })));
  });
});

describe('decideReview', () => {
  it('approves only a complete, approving review with passing validation', () => {
    expect(decideReview(PLAN, APPROVE, passedReport)).toEqual({
      outcome: 'approved',
      problems: [],
      blockingFindings: 0,
      unmetCriteria: [],
    });
    expect(decideReview(PLAN, REQUEST_CHANGES, passedReport)).toMatchObject({
      outcome: 'changes-requested',
      blockingFindings: 1,
    });
    expect(decideReview(PLAN, APPROVE, { passed: false } as ValidationRunReport)).toMatchObject({
      outcome: 'changes-requested',
      problems: ['validation did not pass'],
    });
  });

  it('flags reviews that skip or invent acceptance criteria', () => {
    expect(
      decideReview(PLAN, { ...APPROVE, criteria: [met('AC-1'), met('AC-9')] }, passedReport),
    ).toMatchObject({
      outcome: 'review-invalid',
      problems: ['criterion AC-2 was not assessed', 'unknown criterion AC-9'],
    });
  });
});
