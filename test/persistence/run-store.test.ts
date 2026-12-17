import { describe, expect, it } from 'vitest';

import {
  InMemoryWorkflowRunStore,
  type WorkflowRunState,
} from '../../src/persistence/run-store.js';

const state = (runId: string): WorkflowRunState => ({
  runId,
  workflowId: 'wf',
  status: 'running',
  input: { task: 't' },
  outputs: { plan: { steps: ['a'] } },
  visits: { plan: 1 },
  stepExecutions: 1,
  sessions: {},
  attempts: [],
  transitions: [],
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
});

describe('InMemoryWorkflowRunStore', () => {
  it('saves, overwrites, gets and lists runs', async () => {
    const store = new InMemoryWorkflowRunStore();
    await store.save(state('a'));
    await store.save(state('b'));
    await store.save({ ...state('a'), status: 'succeeded' });
    expect((await store.get('a'))?.status).toBe('succeeded');
    expect(await store.get('missing')).toBeUndefined();
    expect((await store.list()).map((s) => s.runId)).toEqual(['a', 'b']);
  });

  it('isolates stored state from callers (deep copies both ways)', async () => {
    const store = new InMemoryWorkflowRunStore();
    const original = state('a');
    await store.save(original);
    (original.outputs['plan'] as { steps: string[] }).steps.push('mutated');
    const read = await store.get('a');
    expect(read?.outputs['plan']).toEqual({ steps: ['a'] });
    (read?.outputs['plan'] as { steps: string[] }).steps.push('mutated');
    expect((await store.get('a'))?.outputs['plan']).toEqual({ steps: ['a'] });
  });
});
