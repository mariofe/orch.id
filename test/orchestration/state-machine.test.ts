import { describe, expect, it } from 'vitest';

import {
  assertRunTransition,
  canTransition,
  isTerminal,
  RUN_TRANSITIONS,
  type WorkflowRunStatus,
} from '../../src/orchestration/state-machine.js';

const ALL = Object.keys(RUN_TRANSITIONS) as WorkflowRunStatus[];

describe('run state machine', () => {
  it.each([
    ['pending', 'running'],
    ['pending', 'canceled'],
    ['running', 'awaiting-approval'],
    ['awaiting-approval', 'running'],
    ['running', 'succeeded'],
    ['running', 'failed'],
    ['awaiting-approval', 'canceled'],
  ] as const)('allows %s → %s', (from, to) => {
    expect(canTransition(from, to)).toBe(true);
    expect(() => {
      assertRunTransition(from, to);
    }).not.toThrow();
  });

  it.each([
    ['pending', 'succeeded'],
    ['awaiting-approval', 'succeeded'],
    ['running', 'pending'],
    ['succeeded', 'running'],
    ['failed', 'running'],
    ['canceled', 'running'],
  ] as const)('forbids %s → %s', (from, to) => {
    expect(() => {
      assertRunTransition(from, to);
    }).toThrow(expect.objectContaining({ code: 'ILLEGAL_STATE_TRANSITION' }));
  });

  it('has exactly three terminal states, which allow no transitions', () => {
    expect(ALL.filter(isTerminal)).toEqual(['succeeded', 'failed', 'canceled']);
    for (const from of ALL.filter(isTerminal)) {
      for (const to of ALL) expect(canTransition(from, to)).toBe(false);
    }
  });
});
