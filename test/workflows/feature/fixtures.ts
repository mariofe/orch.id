import type { ImplementationPlan, Review } from '../../../src/workflows/feature/schemas.js';

export const PLAN: ImplementationPlan = {
  summary: 'Greet users by name',
  approach: 'Change greet() to use the name',
  acceptanceCriteria: [
    {
      id: 'AC-1',
      description: "greet('Ada') returns 'Hello, Ada!'",
      verification: 'node check.mjs',
    },
    { id: 'AC-2', description: 'No console output in src', verification: 'lint check' },
  ],
  affectedAreas: [{ path: 'src/greet.mjs', change: 'modify', reason: 'greeting logic' }],
  risks: [
    { description: 'Callers relying on the old text', severity: 'low', mitigation: 'none needed' },
  ],
  steps: ['Update greet()'],
};

export const met = (id: string) => ({ id, status: 'met' as const, evidence: 'verified' });
export const major = {
  severity: 'major' as const,
  category: 'correctness' as const,
  file: 'src/greet.mjs',
  line: 1,
  description: 'Empty names produce "Hello, !"',
  suggestion: 'Fall back to "world"',
};
export const APPROVE: Review = {
  verdict: 'approve',
  summary: 'Looks good',
  criteria: [met('AC-1'), met('AC-2')],
  findings: [],
};
export const REQUEST_CHANGES: Review = {
  verdict: 'request-changes',
  summary: 'Edge case missing',
  criteria: [met('AC-1'), met('AC-2')],
  findings: [major],
};
