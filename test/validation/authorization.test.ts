import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  authorizeValidation,
  FileValidationTrustStore,
  fingerprintCommands,
  InMemoryValidationTrustStore,
  ValidationPlan,
} from '../../src/validation/authorization.js';

const tmp: string[] = [];
afterAll(async () => {
  await Promise.all(tmp.map((d) => rm(d, { recursive: true, force: true })));
});

const commands = [{ id: 'test', kind: 'unit-test' as const, run: ['npm', 'test'] }];
const repositoryRoot = '/repos/demo';

describe('ValidationPlan', () => {
  it('creates code plans directly and freezes them', () => {
    const plan = ValidationPlan.fromCode(commands, { failFast: true });
    expect(plan).toMatchObject({ source: 'code', authorization: 'code', failFast: true });
    expect(Object.isFrozen(plan.commands[0])).toBe(true);
    expect(plan.commands[0]?.run).toHaveLength(2);
    const run: unknown[] = plan.commands[0]?.run ?? [];
    expect(() => {
      run.push('--evil');
    }).toThrow();
  });

  it('cannot be constructed without the module-private token', () => {
    expect(
      () =>
        new ValidationPlan(Symbol('validation-plan'), {
          commands: [],
          source: 'code',
          failFast: false,
          authorization: 'code',
        }),
    ).toThrow();
  });
});

describe('authorizeValidation', () => {
  it('refuses repository commands without approval', async () => {
    const result = await authorizeValidation({
      repositoryRoot,
      commands,
      source: 'project-config',
    });
    expect(result).toMatchObject({ authorized: false, reason: 'not-approved' });
  });

  it.each([
    ['false', () => false],
    ['a truthy non-boolean', () => 'yes' as unknown as boolean],
    [
      'a throwing approver',
      () => {
        throw new Error('no UI');
      },
    ],
  ])('treats %s as refusal', async (_name, approve) => {
    const result = await authorizeValidation({
      repositoryRoot,
      commands,
      source: 'suggested',
      approve,
    });
    expect(result.authorized).toBe(false);
  });

  it('shows the exact commands, remembers approval and reuses it until commands change', async () => {
    const trustStore = new InMemoryValidationTrustStore();
    const approve = vi.fn(() => true);
    const first = await authorizeValidation({
      repositoryRoot,
      commands,
      source: 'project-config',
      origin: 'abc:.harness/config.json',
      trustStore,
      approve,
    });
    expect(first).toMatchObject({
      authorized: true,
      plan: { authorization: 'approved', source: 'project-config' },
    });
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({
        repositoryRoot,
        origin: 'abc:.harness/config.json',
        commands: [expect.objectContaining({ display: 'npm test' })],
      }),
    );

    const again = await authorizeValidation({
      repositoryRoot,
      commands,
      source: 'project-config',
      trustStore,
    });
    expect(again).toMatchObject({ authorized: true, plan: { authorization: 'trust-store' } });

    const changed = await authorizeValidation({
      repositoryRoot,
      commands: [{ ...commands[0]!, run: ['npm', 'test', '--', '--evil'] }],
      source: 'project-config',
      trustStore,
    });
    expect(changed.authorized).toBe(false);
    const otherRepo = await authorizeValidation({
      repositoryRoot: '/repos/other',
      commands,
      source: 'project-config',
      trustStore,
    });
    expect(otherRepo.authorized).toBe(false);
  });

  it('does not remember when remember is false, and refuses empty command lists', async () => {
    const trustStore = new InMemoryValidationTrustStore();
    await authorizeValidation({
      repositoryRoot,
      commands,
      source: 'suggested',
      trustStore,
      approve: () => true,
      remember: false,
    });
    expect(await trustStore.list()).toEqual([]);
    expect(
      await authorizeValidation({
        repositoryRoot,
        commands: [],
        source: 'suggested',
        approve: () => true,
      }),
    ).toMatchObject({
      authorized: false,
      reason: 'no-commands',
    });
  });

  it('fingerprints are stable regardless of env key order', () => {
    const a = fingerprintCommands([
      { id: 'a', kind: 'custom', run: ['x'], env: { A: '1', B: '2' } },
    ]);
    const b = fingerprintCommands([
      { id: 'a', kind: 'custom', run: ['x'], env: { B: '2', A: '1' } },
    ]);
    expect(a).toBe(b);
    expect(a).toMatch(/^sha256:[0-9a-f]{64}$/);
  });
});

describe('FileValidationTrustStore', () => {
  it('persists approvals with private permissions and can revoke them', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-trust-'));
    tmp.push(dir);
    const file = path.join(dir, 'nested', 'trusted.json');
    const store = new FileValidationTrustStore(file, () => new Date('2026-12-17T00:00:00Z'));
    await store.trust({ fingerprint: 'sha256:1', repositoryRoot, commands: ['npm test'] });

    const reopened = new FileValidationTrustStore(file);
    expect(await reopened.isTrusted('sha256:1')).toBe(true);
    expect(JSON.parse(await readFile(file, 'utf8'))).toMatchObject({
      version: 1,
      trusted: [{ fingerprint: 'sha256:1', approvedAt: '2026-12-17T00:00:00.000Z' }],
    });
    if (process.platform !== 'win32') expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await reopened.revoke('sha256:1')).toBe(true);
    expect(await reopened.revoke('sha256:1')).toBe(false);
    expect(await store.isTrusted('sha256:1')).toBe(false);
  });
});

describe('ValidationPlan.select', () => {
  const commands = [
    { id: 'lint', kind: 'lint' as const, run: ['npm', 'run', 'lint'] },
    { id: 'unit', kind: 'unit-test' as const, run: ['npm', 'test'] },
  ];

  it('narrows a plan without changing its authorization', async () => {
    const trustStore = new InMemoryValidationTrustStore();
    const result = await authorizeValidation({
      repositoryRoot: '/repo',
      commands,
      source: 'project-config',
      trustStore,
      approve: () => true,
    });
    if (!result.authorized) throw new Error('not authorized');
    const narrowed = result.plan.select({ only: ['unit'], failFast: true });
    expect(narrowed.commands.map((c) => c.id)).toEqual(['unit']);
    expect(narrowed.failFast).toBe(true);
    expect(narrowed.authorization).toBe('approved');
    expect(narrowed.source).toBe('project-config');
    expect(Object.isFrozen(narrowed.commands)).toBe(true);
    expect(result.plan.select({}).commands).toHaveLength(2);
  });

  it('rejects unknown ids and empty selections', () => {
    const plan = ValidationPlan.fromCode(commands);
    expect(() => plan.select({ only: ['e2e'] })).toThrow(
      expect.objectContaining({
        code: 'UNKNOWN_VALIDATION_COMMAND',
        message: expect.stringMatching(/e2e.*Configured: lint, unit/),
      }),
    );
    expect(() => plan.select({ only: [] })).toThrow(/at least one/);
  });
});
