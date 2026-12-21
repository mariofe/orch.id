import { describe, expect, it } from 'vitest';

import { commitMessage } from '../../../src/workflows/feature/commit-message.js';
import type { CorrectionRequest } from '../../../src/workflows/feature/schemas.js';
import { PLAN } from './fixtures.js';

const file = (path: string, status = 'modified') => ({ path, status, additions: 3, deletions: 1 });

describe('commitMessage', () => {
  it('describes the implementation: title, plan summary, the agent’s account and the files', () => {
    const message = commitMessage({
      taskId: 'greet',
      title: 'Greet by name',
      requirements: 'ignored when there is a title',
      round: 1,
      plan: PLAN,
      report: '## Changes\n\nUpdated greet() to use the name.\n\n\n\nAdded a test.',
      files: [file('src/greet.mjs'), file('test/greet.test.mjs', 'untracked')],
    });
    expect(message).toBe(
      [
        'Greet by name',
        PLAN.summary,
        '## Changes\n\nUpdated greet() to use the name.\n\nAdded a test.',
        'M src/greet.mjs (+3/-1)\nA test/greet.test.mjs (+3/-1)',
        'Task: greet',
      ].join('\n\n'),
    );
  });

  it('says what a correction fixed', () => {
    const correction: CorrectionRequest = {
      attempt: 1,
      maxAttempts: 1,
      source: 'review',
      feedback: '',
      rounds: [
        {
          attempt: 1,
          after: 'implementation',
          source: 'review',
          summary: 'review requested changes: [major] src/greet.mjs:1 Empty names',
        },
      ],
    };
    const message = commitMessage({
      taskId: 't',
      requirements: 'Greet users by name. Use the given name everywhere.',
      round: 2,
      correction,
      report: 'Fell back to "world" for empty names.',
      files: [file('src/greet.mjs')],
    });
    const [subject, ...rest] = message.split('\n\n');
    expect(subject).toBe('Fix review findings: Greet users by name');
    expect(rest[0]).toBe(
      'Addresses: review requested changes: [major] src/greet.mjs:1 Empty names',
    );
    expect(rest[1]).toBe('Fell back to "world" for empty names.');
  });

  it('keeps the subject short, and redacts and cleans the agent’s report', () => {
    const message = commitMessage({
      taskId: 't',
      requirements: `${'Very long request '.repeat(10)}\nsecond line`,
      round: 1,
      report: 'Set OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789 in .env\u0007 and done',
      files: Array.from({ length: 35 }, (_, i) => file(`f${String(i)}.ts`)),
    });
    const [subject] = message.split('\n');
    expect(subject?.length).toBeLessThanOrEqual(72);
    expect(subject?.endsWith('…')).toBe(true);
    expect(message).not.toContain('sk-abcdefghijklmnop');
    expect(message).not.toContain('\u0007');
    expect(message).toContain('… and 5 more');
  });

  it('falls back to a generic subject for an empty request', () => {
    expect(commitMessage({ taskId: 't', requirements: '   ', round: 1, files: [] })).toBe(
      'Task changes\n\nTask: t',
    );
  });
});
