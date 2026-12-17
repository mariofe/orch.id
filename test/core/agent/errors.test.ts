import { describe, expect, it } from 'vitest';

import { AgentErrorInfoSchema, AgentExecutionError } from '../../../src/core/agent/errors.js';
import { HarnessError } from '../../../src/core/errors.js';

describe('AgentExecutionError', () => {
  it('is a HarnessError carrying a stable code', () => {
    const error = new AgentExecutionError('PROVIDER_FAILURE', 'boom');
    expect(error).toBeInstanceOf(HarnessError);
    expect(error.code).toBe('PROVIDER_FAILURE');
    expect(error.name).toBe('AgentExecutionError');
  });

  it('defaults retryable per code and allows overriding it', () => {
    expect(new AgentExecutionError('TIMEOUT', 't').retryable).toBe(true);
    expect(new AgentExecutionError('INVALID_REQUEST', 'r').retryable).toBe(false);
    expect(new AgentExecutionError('PROVIDER_FAILURE', 'p', { retryable: true }).retryable).toBe(
      true,
    );
  });

  it('serialises to schema-valid info', () => {
    const info = new AgentExecutionError('INVALID_OUTPUT', 'bad', {
      details: { field: 'x' },
    }).toInfo();
    expect(info).toEqual({
      code: 'INVALID_OUTPUT',
      message: 'bad',
      retryable: false,
      details: { field: 'x' },
    });
    expect(AgentErrorInfoSchema.parse(info)).toEqual(info);
  });

  it('omits details when there are none', () => {
    expect(new AgentExecutionError('CANCELED', 'c').toInfo()).not.toHaveProperty('details');
  });

  describe('from', () => {
    it('returns AgentExecutionErrors unchanged', () => {
      const original = new AgentExecutionError('TIMEOUT', 't');
      expect(AgentExecutionError.from(original)).toBe(original);
    });

    it('wraps other errors, keeping the cause', () => {
      const cause = new Error('crash');
      const wrapped = AgentExecutionError.from(cause);
      expect(wrapped.code).toBe('PROVIDER_FAILURE');
      expect(wrapped.message).toBe('crash');
      expect(wrapped.cause).toBe(cause);
    });

    it('wraps non-error values with a chosen code', () => {
      const wrapped = AgentExecutionError.from('nope', 'PROVIDER_UNAVAILABLE');
      expect(wrapped).toMatchObject({ code: 'PROVIDER_UNAVAILABLE', message: 'nope' });
    });
  });

  it('rejects info with an unknown code', () => {
    expect(
      AgentErrorInfoSchema.safeParse({ code: 'NOPE', message: '', retryable: false }).success,
    ).toBe(false);
  });
});
