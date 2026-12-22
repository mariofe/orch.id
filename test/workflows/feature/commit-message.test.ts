import { describe, expect, it } from 'vitest';

import { commitMessage } from '../../../src/workflows/feature/commit-message.js';

describe('commitMessage', () => {
  it('uses the task title as a single-line subject', () => {
    expect(
      commitMessage({
        title: 'Greet by name\nMore detail',
        requirements: 'Use the customer name in greetings.',
      }),
    ).toBe('Greet by name More detail');
  });

  it('uses the first sentence when the task has no title', () => {
    expect(commitMessage({ requirements: 'Greet users by name. Add tests too.' })).toBe(
      'Greet users by name',
    );
  });

  it('uses short subjects for corrections', () => {
    expect(commitMessage({ requirements: 'Greet users', correctionSource: 'review' })).toBe(
      'Fix review findings',
    );
    expect(commitMessage({ requirements: 'Greet users', correctionSource: 'validation' })).toBe(
      'Fix failing checks',
    );
  });

  it('caps the subject at 50 characters and redacts secrets', () => {
    const message = commitMessage({
      requirements: `Set OPENAI_API_KEY=sk-abcdefghijklmnopqrstuvwxyz0123456789 \${'Long request '.repeat(8)}`,
    });
    expect(message.length).toBeLessThanOrEqual(50);
    expect(message.endsWith('…')).toBe(true);
    expect(message).not.toContain('sk-abcdefghijklmnop');
  });

  it('falls back to a generic subject for an empty request', () => {
    expect(commitMessage({ requirements: '   ' })).toBe('Task changes');
  });
});
