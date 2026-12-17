import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { defineWorkflow } from '../../src/workflows/define.js';
import { stepsFor } from '../../src/workflows/steps.js';
import { END, type WorkflowStep } from '../../src/workflows/workflow.js';

const Input = z.object({ n: z.number() });
const step = stepsFor(Input);
const tool = (id: string, extra: Partial<Parameters<typeof step.tool>[0]> = {}) =>
  step.tool({ id, output: z.null(), run: () => null, ...extra });

const define = (steps: WorkflowStep<{ n: number }>[], extra: object = {}) =>
  defineWorkflow({
    id: 'wf',
    input: Input,
    output: z.unknown(),
    steps,
    result: () => null,
    ...extra,
  });

describe('stepsFor', () => {
  it('builds steps with kinds, defaults and output contracts', () => {
    const plain = step.agent({ id: 'a', prompt: () => 'x' });
    expect(plain).toMatchObject({ kind: 'agent', mode: 'read-only', structured: false });
    expect(plain.outputSchema.parse('text')).toBe('text');

    const structured = step.agent({
      id: 'b',
      mode: 'write',
      output: z.object({ ok: z.boolean() }),
      prompt: () => 'x',
    });
    expect(structured).toMatchObject({ mode: 'write', structured: true });

    expect(step.validation({ id: 'v', validate: () => ({ passed: true }) }).kind).toBe(
      'validation',
    );
    const approval = step.approval({ id: 'p', request: () => ({ title: 't', summary: 's' }) });
    expect(approval.outputSchema.safeParse({ approved: 'yes' }).success).toBe(false);
  });
});

describe('defineWorkflow', () => {
  it('returns a frozen definition with defaults', () => {
    const wf = define([tool('a'), tool('b')]);
    expect(wf).toMatchObject({ id: 'wf', start: 'a', maxStepExecutions: 100 });
    expect(Object.isFrozen(wf)).toBe(true);
    expect(Object.isFrozen(wf.steps)).toBe(true);
  });

  it('accepts END and known step ids as targets', () => {
    expect(() =>
      define([
        tool('a', {
          next: [
            { to: 'b', when: () => true },
            { to: END, when: () => false },
          ],
        }),
        tool('b', { next: END, onFailure: 'a' }),
      ]),
    ).not.toThrow();
  });

  it.each([
    ['no steps', [], {}, 'at least one step'],
    ['bad workflow id', [tool('a')], { id: 'Bad Id' }, 'workflow id'],
    ['bad step id', [tool('A_1')], {}, 'step id "A_1"'],
    ['duplicate ids', [tool('a'), tool('a')], {}, 'duplicate step id'],
    ['unknown next', [tool('a', { next: 'zzz' })], {}, 'unknown next target "zzz"'],
    [
      'unknown rule target',
      [tool('a', { next: [{ to: 'zzz', when: () => true }] })],
      {},
      'unknown rule target',
    ],
    ['unknown onFailure', [tool('a', { onFailure: 'zzz' })], {}, 'unknown onFailure'],
    ['onFailure END is not a step', [tool('a', { onFailure: END })], {}, 'unknown onFailure'],
    ['unbounded self-loop', [tool('a', { onFailure: 'a' })], {}, 'requires maxVisits'],
    ['too many attempts', [tool('a', { retry: { maxAttempts: 11 } })], {}, 'maxAttempts'],
    ['zero attempts', [tool('a', { retry: { maxAttempts: 0 } })], {}, 'maxAttempts'],
    ['negative delay', [tool('a', { retry: { maxAttempts: 2, delayMs: -1 } })], {}, 'delayMs'],
    ['bad timeout', [tool('a', { timeoutMs: 0 })], {}, 'timeoutMs'],
    ['bad maxVisits', [tool('a', { maxVisits: 1.5 })], {}, 'maxVisits'],
    ['unknown start', [tool('a')], { start: 'zzz' }, 'unknown start step'],
    ['too many executions', [tool('a')], { maxStepExecutions: 5000 }, 'maxStepExecutions'],
    [
      'sessionFrom a non-agent step',
      [tool('a'), step.agent({ id: 'b', sessionFrom: 'a', prompt: () => 'x' })],
      {},
      'not an agent step',
    ],
  ])('rejects %s', (_name, steps, extra, message) => {
    expect(() => define(steps as WorkflowStep<{ n: number }>[], extra)).toThrow(
      expect.objectContaining({
        code: 'INVALID_DEFINITION',
        message: expect.stringContaining(message),
      }),
    );
  });

  it('reports all problems at once', () => {
    try {
      define([tool('a', { next: 'x' }), tool('a', { onFailure: 'y' })]);
      expect.unreachable();
    } catch (error) {
      expect((error as { details: { problems: string[] } }).details.problems).toHaveLength(3);
    }
  });
});
