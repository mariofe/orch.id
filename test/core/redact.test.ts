import { describe, expect, it } from 'vitest';

import { redactSecrets } from '../../src/core/redact.js';

describe('redactSecrets', () => {
  it.each([
    ['sk-ant-api03-abcdefghijklmnopqrstuvwxyz', 'key sk-ant-api03-abcdefghijklmnopqrstuvwxyz used'],
    ['sk-proj-ABCDEFGHIJKLMNOPQRST', 'OPENAI key sk-proj-ABCDEFGHIJKLMNOPQRST'],
    ['abcdefghijklmnop.qrs', 'Authorization: Bearer abcdefghijklmnop.qrs'],
    [
      'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
      'jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
    ],
    ['ghp_abcdefghijklmnopqrstuvwxyz0123', 'token ghp_abcdefghijklmnopqrstuvwxyz0123'],
    ['hunter22', 'ANTHROPIC_API_KEY=hunter22'],
    ['s3cr3tvalue', '{"access_token": "s3cr3tvalue"}'],
    ['pa55word', 'password: pa55word'],
  ])('removes %s', (secret, text) => {
    const result = redactSecrets(text);
    expect(result).not.toContain(secret);
    expect(result).toContain('[REDACTED]');
  });

  it('keeps the variable name and bearer scheme for context', () => {
    expect(redactSecrets('CODEX_API_KEY=abcd1234')).toBe('CODEX_API_KEY=[REDACTED]');
    expect(redactSecrets('Bearer abcdefghijkl')).toBe('Bearer [REDACTED]');
  });

  it('leaves ordinary text alone', () => {
    const text = 'Read 3 files; tokens used: 120; session 1111-2222';
    expect(redactSecrets(text)).toBe(text);
  });
});
