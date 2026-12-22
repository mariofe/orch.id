import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  defaultHarnessHome,
  formatDuration,
  mergeJson,
  parseDuration,
  resolveWorkflowSettings,
  SettingsError,
  WorkflowsSettingsSchema,
} from '../../src/config/settings.js';
import { ProjectConfigSchema } from '../../src/validation/project-config.js';

it('uses the orch.id directory for fresh installs and preserves existing data', async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), 'orch-id-home-'));
  const homedir = vi.spyOn(os, 'homedir').mockReturnValue(home);
  try {
    const current = path.join(home, '.orch.id');
    const legacy = path.join(home, '.codexclaude-harness');
    expect(defaultHarnessHome({})).toBe(current);
    await mkdir(legacy);
    expect(defaultHarnessHome({})).toBe(legacy);
    await mkdir(current);
    expect(defaultHarnessHome({})).toBe(current);
    const override = path.join(home, 'override');
    expect(defaultHarnessHome({ HARNESS_HOME: override })).toBe(override);
  } finally {
    homedir.mockRestore();
    await rm(home, { recursive: true, force: true });
  }
});

describe('resolveWorkflowSettings', () => {
  it('starts from built-in defaults per workflow', () => {
    const fix = resolveWorkflowSettings('fix', []);
    expect(fix.agents).toEqual({ implementer: 'codex', corrector: 'codex' });
    expect(fix.maxCorrections).toBe(1);
    expect(fix.validation).toEqual({ run: true, only: null, failFast: null });
    const quick = resolveWorkflowSettings('quick', []);
    expect(quick.maxCorrections).toBe(0);
    expect(quick.validation.run).toBe(false);
    expect(resolveWorkflowSettings('architect', []).agents).toEqual({
      architect: 'claude-code',
      critic: 'codex',
    });
  });

  it('layers config < project < execution, and defaults < the workflow block within a layer', () => {
    const settings = resolveWorkflowSettings('feature', [
      {
        name: 'config',
        settings: {
          defaults: { models: { corrector: 'opus' }, timeouts: { implementer: 60_000 } },
          feature: { agents: { reviewer: 'codex' }, maxCorrections: 0 },
        },
      },
      {
        name: 'project',
        settings: {
          defaults: { maxCorrections: 0 }, // the project's own feature block is absent
          feature: { agents: { implementer: 'claude-code' } },
        },
      },
      {
        name: 'execution',
        settings: { feature: { maxCorrections: 1, models: { corrector: 'sonnet' } } },
      },
    ]);
    expect(settings.agents).toEqual({
      planner: 'claude-code',
      implementer: 'claude-code',
      reviewer: 'codex',
      corrector: 'codex',
    });
    expect(settings.models).toEqual({ corrector: 'sonnet' });
    expect(settings.timeouts.implementer).toBe(60_000);
    expect(settings.maxCorrections).toBe(1);
    expect(settings.origins).toMatchObject({
      'agents.implementer': 'project',
      'agents.reviewer': 'config',
      'agents.corrector': 'default',
      maxCorrections: 'execution',
      'models.corrector': 'execution',
    });
  });

  it('refuses to turn off required validation for fix and feature', () => {
    expect(() =>
      resolveWorkflowSettings('fix', [
        { name: 'project', settings: { fix: { validation: { run: false } } } },
      ]),
    ).toThrow(SettingsError);
    expect(
      resolveWorkflowSettings('quick', [
        { name: 'execution', settings: { quick: { validation: { run: true, only: ['unit'] } } } },
      ]).validation,
    ).toEqual({ run: true, only: ['unit'], failFast: null });
  });
});

describe('project settings', () => {
  it('accepts workflow settings in .harness/config.json', () => {
    const parsed = ProjectConfigSchema.parse({
      validation: { commands: [] },
      workflows: { fix: { maxCorrections: 0, agents: { implementer: 'claude-code' } } },
    });
    expect(parsed.workflows?.fix?.maxCorrections).toBe(0);
  });

  it('cannot carry executables, permissions or unsafe values', () => {
    for (const bad of [
      { providers: { codex: { executable: './evil' } } },
      { workflows: { fix: { executable: './evil' } } },
      { workflows: { fix: { agents: { implementer: '../evil' } } } },
      { workflows: { fix: { models: { implementer: '--dangerously-skip-permissions' } } } },
      { workflows: { fix: { timeouts: { implementer: 10 } } } },
      { workflows: { fix: { maxCorrections: 50 } } },
      { workflows: { deploy: {} } },
    ]) {
      expect(ProjectConfigSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(WorkflowsSettingsSchema.safeParse({ fix: { mode: 'write' } }).success).toBe(false);
  });
});

describe('helpers', () => {
  it('merges JSON objects deeply, replacing arrays and scalars', () => {
    expect(mergeJson({ a: { b: 1, c: [1, 2] }, d: 1 }, { a: { c: [3] }, e: 2 })).toEqual({
      a: { b: 1, c: [3] },
      d: 1,
      e: 2,
    });
  });

  it('parses and formats durations', () => {
    expect(parseDuration('90s')).toBe(90_000);
    expect(parseDuration('1h30m')).toBe(5_400_000);
    expect(parseDuration('250ms')).toBe(250);
    expect(parseDuration('1500')).toBe(1500);
    expect(() => parseDuration('soon')).toThrow(/Invalid duration/);
    expect(() => parseDuration('5m later')).toThrow(/Invalid duration/);
    expect(formatDuration(90_000)).toBe('1m30s');
    expect(formatDuration(3_600_000)).toBe('1h');
  });
});
