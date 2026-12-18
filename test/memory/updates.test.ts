import { describe, expect, it } from 'vitest';

import { ContextSanitizer } from '../../src/context/sanitize.js';
import { emptyMemory, MemoryError, type ProjectMemory } from '../../src/memory/model.js';
import { applyOperations, type MemoryOperationInput } from '../../src/memory/updates.js';

const now = new Date('2026-12-18T10:00:00Z');
const head = 'a'.repeat(40);
const opts = {
  now,
  head,
  source: { kind: 'user' as const },
  sanitizer: new ContextSanitizer({ DEPLOY_TOKEN: 'tok-very-secret-value' }),
};
const apply = (ops: MemoryOperationInput[], memory: ProjectMemory = emptyMemory()) =>
  applyOperations(memory, ops, opts);
const problemsOf = (ops: MemoryOperationInput[], memory?: ProjectMemory) => {
  try {
    apply(ops, memory);
  } catch (error) {
    expect(error).toBeInstanceOf(MemoryError);
    return (error as MemoryError).problems;
  }
  throw new Error('expected the update to be rejected');
};

describe('applyOperations', () => {
  it('adds entries with sequential ids, evidence and the verifying commit', () => {
    const { memory, touched } = apply([
      {
        op: 'add-entry',
        section: 'stack',
        text: 'TypeScript  on\nNode 22',
        paths: ['package.json'],
      },
      { op: 'add-entry', section: 'stack', text: 'Vitest for tests' },
      {
        op: 'add-entry',
        section: 'conventions',
        text: 'Relative imports use .js extensions',
        paths: ['tsconfig.json'],
      },
    ]);
    expect(memory.entries.stack).toEqual([
      {
        id: 'stack-1',
        text: 'TypeScript on Node 22',
        paths: ['package.json'],
        verifiedAt: head,
        recordedAt: now.toISOString(),
      },
      { id: 'stack-2', text: 'Vitest for tests', paths: [], recordedAt: now.toISOString() },
    ]);
    expect([...touched].sort()).toEqual(['.harness/conventions.md', '.harness/project.md']);
  });

  it('updates, removes, marks stale and confirms entries', () => {
    const base = apply([
      {
        op: 'add-entry',
        section: 'constraints',
        text: 'Core imports nothing from providers',
        paths: ['src/core'],
      },
    ]).memory;
    const stale = apply(
      [
        {
          op: 'mark-stale',
          target: { kind: 'entry', section: 'constraints', id: 'constraint-1' },
          reason: 'src/core changed',
        },
      ],
      base,
    ).memory;
    expect(stale.entries.constraints[0]?.stale).toEqual({
      reason: 'src/core changed',
      detectedAt: now.toISOString(),
    });
    const confirmed = apply(
      [{ op: 'confirm', target: { kind: 'entry', section: 'constraints', id: 'constraint-1' } }],
      stale,
    ).memory;
    expect(confirmed.entries.constraints[0]?.stale).toBeUndefined();
    const updated = apply(
      [
        {
          op: 'update-entry',
          section: 'constraints',
          id: 'constraint-1',
          text: 'Core depends only on Zod',
        },
      ],
      stale,
    ).memory;
    expect(updated.entries.constraints[0]).toMatchObject({
      text: 'Core depends only on Zod',
      verifiedAt: head,
    });
    expect(updated.entries.constraints[0]?.stale).toBeUndefined();
    expect(
      apply(
        [{ op: 'remove-entry', section: 'constraints', id: 'constraint-1', reason: 'obsolete' }],
        base,
      ).memory.entries.constraints,
    ).toEqual([]);
  });

  it('records decisions with timestamp, rationale, source and status, and supersedes them explicitly', () => {
    const first = apply([
      {
        op: 'add-decision',
        title: 'Use execa',
        decision: 'Spawn processes through execa.',
        rationale: 'Argument arrays, no shell.',
        status: 'accepted',
        paths: ['src/infrastructure/process'],
      },
      {
        op: 'add-decision',
        title: 'Use node:child_process',
        decision: 'Drop execa.',
        rationale: 'Fewer dependencies.',
      },
    ]).memory;
    expect(first.decisions[0]).toEqual({
      id: 'ADR-1',
      title: 'Use execa',
      decision: 'Spawn processes through execa.',
      rationale: 'Argument arrays, no shell.',
      status: 'accepted',
      source: { kind: 'user' },
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      paths: ['src/infrastructure/process'],
      verifiedAt: head,
    });
    expect(first.decisions[1]?.status).toBe('proposed');
    const superseded = apply(
      [
        { op: 'set-decision-status', id: 'ADR-2', status: 'accepted', reason: 'Team agreed' },
        {
          op: 'set-decision-status',
          id: 'ADR-1',
          status: 'superseded',
          reason: 'Replaced',
          supersededBy: 'ADR-2',
        },
      ],
      first,
    ).memory;
    expect(superseded.decisions[0]).toMatchObject({
      status: 'superseded',
      supersededBy: 'ADR-2',
      statusReason: 'Replaced',
    });
    expect(
      problemsOf(
        [{ op: 'set-decision-status', id: 'ADR-1', status: 'superseded', reason: 'x' }],
        first,
      ),
    ).toEqual(['operation 1: a superseded decision needs supersededBy']);
    expect(
      problemsOf(
        [
          {
            op: 'set-decision-status',
            id: 'ADR-1',
            status: 'superseded',
            reason: 'x',
            supersededBy: 'ADR-9',
          },
        ],
        first,
      )[0],
    ).toMatch(/not another existing decision/);
  });

  it('never stores secrets, code, transcripts or sensitive files, and applies nothing partially', () => {
    const problems = problemsOf([
      { op: 'add-entry', section: 'stack', text: 'Fine entry' },
      { op: 'add-entry', section: 'stack', text: 'Deploy with token tok-very-secret-value' },
      { op: 'add-entry', section: 'stack', text: 'API key is AKIAABCDEFGHIJKLMNOP' },
      { op: 'add-entry', section: 'conventions', text: 'Like this: ```const a = 1```' },
      {
        op: 'add-decision',
        title: 'T',
        decision: 'import x from "y";\nconst a = 1;\nexport default a;',
        rationale: 'r',
      },
      {
        op: 'record-task',
        task: {
          taskId: 't1',
          title: 'T',
          outcome: 'completed',
          summary: 'User: do it\nAssistant: done',
          files: [],
          completedAt: now.toISOString(),
        },
      },
      { op: 'add-entry', section: 'stack', text: 'Config', paths: ['.env.production'] },
      { op: 'add-entry', section: 'stack', text: 'Outside', paths: ['../other/repo'] },
    ]);
    expect(problems).toEqual([
      'operation 2: contains what looks like a secret or credential',
      'operation 3: contains what looks like a secret or credential',
      'operation 4: contains a code block; describe the code instead of copying it',
      'operation 5: looks like copied code; describe the code instead',
      'operation 6: looks like a conversation transcript; store a short summary instead',
      'operation 7: ".env.production" is a sensitive file',
      expect.stringMatching(/^operation 8: .*repository-relative path/),
    ]);
  });

  it('rejects unknown ids, duplicates, overwriting task records and an existing config', () => {
    const base = apply([
      { op: 'add-entry', section: 'stack', text: 'Node 22' },
      {
        op: 'record-task',
        task: {
          taskId: 'greet',
          title: 'Greet',
          outcome: 'completed',
          summary: 'Added greet().',
          files: ['src/greet.ts'],
          completedAt: now.toISOString(),
        },
      },
    ]).memory;
    expect(base.tasks[0]).toMatchObject({ version: 1, taskId: 'greet', source: { kind: 'user' } });
    expect(
      problemsOf(
        [
          { op: 'add-entry', section: 'stack', text: 'node 22.' },
          { op: 'remove-entry', section: 'stack', id: 'stack-9', reason: 'x' },
          {
            op: 'record-task',
            task: {
              taskId: 'greet',
              title: 'Again',
              outcome: 'completed',
              summary: 'x',
              files: [],
              completedAt: now.toISOString(),
            },
          },
          {
            op: 'create-config',
            validation: { commands: [{ id: 'unit', kind: 'unit-test', run: ['npm', 'test'] }] },
          },
        ],
        { ...base, hasConfig: true },
      ),
    ).toEqual([
      'operation 1: the same entry already exists under Technology stack',
      'operation 2: no entry "stack-9" under Technology stack',
      'operation 3: task "greet" is already recorded (records are never overwritten)',
      'operation 4: .harness/config.json already exists; it is not overwritten',
    ]);
  });

  it('creates a validation config only when there is none', () => {
    const { config, touched } = apply([
      {
        op: 'create-config',
        validation: { commands: [{ id: 'unit', kind: 'unit-test', run: ['npm', 'test'] }] },
      },
    ]);
    expect([...touched]).toEqual(['.harness/config.json']);
    expect(JSON.parse(config ?? '')).toMatchObject({
      validation: { commands: [{ id: 'unit', run: ['npm', 'test'] }], failFast: false },
    });
  });
});
