import { describe, expect, it } from 'vitest';

import { AgentRegistry } from '../../../src/core/agent/registry.js';
import { HarnessError } from '../../../src/core/errors.js';
import { MockAgentProvider } from '../../../src/providers/mock/mock-provider.js';

const mock = (id: string) => new MockAgentProvider({ id });

describe('AgentRegistry', () => {
  it('registers providers from the constructor and at runtime', () => {
    const registry = new AgentRegistry([mock('a')]);
    registry.register(mock('b')).register(mock('c'));
    expect(registry.ids()).toEqual(['a', 'b', 'c']);
    expect(registry.list().map((p) => p.id)).toEqual(['a', 'b', 'c']);
  });

  it('retrieves providers by id', () => {
    const b = mock('b');
    const registry = new AgentRegistry([mock('a'), b]);
    expect(registry.get('b')).toBe(b);
    expect(registry.find('b')).toBe(b);
    expect(registry.has('b')).toBe(true);
  });

  it('find returns undefined and get throws for unknown ids', () => {
    const registry = new AgentRegistry([mock('a')]);
    expect(registry.find('x')).toBeUndefined();
    expect(registry.has('x')).toBe(false);
    expect(() => registry.get('x')).toThrow(
      expect.objectContaining({
        code: 'PROVIDER_NOT_FOUND',
        message: expect.stringContaining('a'),
      }),
    );
  });

  it('rejects duplicates unless replace is set', () => {
    const registry = new AgentRegistry([mock('a')]);
    expect(() => registry.register(mock('a'))).toThrow(
      expect.objectContaining({ code: 'PROVIDER_DUPLICATE' }),
    );
    const replacement = mock('a');
    registry.register(replacement, { replace: true });
    expect(registry.get('a')).toBe(replacement);
    expect(registry.ids()).toEqual(['a']);
  });

  it('unregisters providers', () => {
    const registry = new AgentRegistry([mock('a')]);
    expect(registry.unregister('a')).toBe(true);
    expect(registry.unregister('a')).toBe(false);
    expect(registry.list()).toEqual([]);
  });

  it.each(['', 'Upper', '1abc', 'has space', 'under_score'])('rejects invalid id %j', (id) => {
    expect(() => new AgentRegistry([mock(id)])).toThrow(HarnessError);
  });

  it('returns snapshots, not live views', () => {
    const registry = new AgentRegistry([mock('a')]);
    const before = registry.list();
    registry.register(mock('b'));
    expect(before).toHaveLength(1);
  });
});
