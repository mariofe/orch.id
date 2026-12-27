import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseConfig } from '../../src/config/config.js';
import { WORKFLOW_KINDS, WORKFLOW_ROLES } from '../../src/config/settings.js';
import { createContainer } from '../../src/container.js';
import { revealCommand } from '../../src/dashboard/model-config.js';
import { DashboardService } from '../../src/dashboard/service.js';
import { ClaudeCodeProvider } from '../../src/providers/claude-code/claude-code-provider.js';
import { CodexProvider } from '../../src/providers/codex/codex-provider.js';
import { FakeProcessRunner } from '../helpers/fake-process-runner.js';
import { agents, cli, useHarnessHomes } from '../cli/harness.js';

const home = useHarnessHomes();
const readJson = async (file: string) =>
  JSON.parse(await readFile(file, 'utf8')) as { providers: Record<string, object> };

describe('dashboard model settings', () => {
  it('saves phase defaults and applies them to routing immediately', async () => {
    const harnessHome = home();
    const file = path.join(harnessHome, 'config.json');
    const config = {
      workflows: {
        feature: { maxCorrections: 0, models: { planner: 'haiku' } },
      },
    };
    await mkdir(harnessHome, { recursive: true });
    await writeFile(file, JSON.stringify(config));
    const container = cli(harnessHome, harnessHome, agents({}).providers, { config }).container;
    const dashboard = new DashboardService(container);
    const saved = await dashboard.setPhaseDefault(
      'feature',
      'implementer',
      'claude-code',
      'sonnet',
    );
    expect(saved.restartNeeded).toBe(false);
    expect(saved.phaseDefaults.feature).toEqual({
      agents: { implementer: 'claude-code' },
      models: { planner: 'haiku', implementer: 'sonnet' },
      efforts: {},
    });
    expect(await readJson(file)).toEqual({
      workflows: {
        feature: {
          maxCorrections: 0,
          agents: { implementer: 'claude-code' },
          models: { planner: 'haiku', implementer: 'sonnet' },
        },
      },
    });
    const route = () =>
      container.router.route({
        text: 'Implement a feature',
        repository: harnessHome,
        workflows: ['feature'],
        checkAvailability: false,
        classify: false,
      });
    expect((await route()).roles.find(({ role }) => role === 'implementer')).toMatchObject({
      preferred: 'claude-code',
      model: 'sonnet',
    });
    await expect(dashboard.setPhaseDefault('quick', 'planner', null, null)).rejects.toThrow(
      'not a phase',
    );
    await dashboard.setPhaseDefault('feature', 'implementer', null, null);
    expect(await readJson(file)).toEqual(config);
    expect((await route()).roles.find(({ role }) => role === 'implementer')?.preferred).toBe(
      'codex',
    );
  });

  it('switches every phase at once, including existing workflow-specific agent choices', async () => {
    const harnessHome = home();
    const file = path.join(harnessHome, 'config.json');
    const config = {
      providers: { codex: { model: 'gpt-test' } },
      workflows: {
        feature: {
          agents: { implementer: 'claude-code' },
          models: { implementer: 'sonnet' },
          efforts: { implementer: 'high' as const },
          maxCorrections: 0,
        },
      },
    };
    await mkdir(harnessHome, { recursive: true });
    await writeFile(file, JSON.stringify(config));
    const container = cli(harnessHome, harnessHome, agents({}).providers, { config }).container;
    const dashboard = new DashboardService(container);
    const saved = await dashboard.setAllPhaseAgents('codex');

    expect(saved.restartNeeded).toBe(false);
    expect(await readJson(file)).toEqual({
      providers: config.providers,
      workflows: {
        defaults: { agents: Object.fromEntries(WORKFLOW_ROLES.map((role) => [role, 'codex'])) },
        feature: { agents: { implementer: 'codex' }, maxCorrections: 0 },
      },
    });
    for (const kind of WORKFLOW_KINDS) {
      const routing = await container.router.route({
        text: 'Update the project',
        repository: harnessHome,
        workflows: [kind],
        checkAvailability: false,
        classify: false,
      });
      expect(routing.roles.length).toBeGreaterThan(0);
      expect(routing.roles.every(({ preferred }) => preferred === 'codex')).toBe(true);
    }
    await expect(dashboard.setAllPhaseAgents('unknown')).rejects.toThrow('Unknown agent');
  });

  it('warns when there is no config file, so every agent runs on its CLI default', async () => {
    const harnessHome = home();
    const dashboard = new DashboardService(
      cli(harnessHome, harnessHome, agents({}).providers).container,
    );
    const settings = await dashboard.modelSettings();
    expect(settings).toMatchObject({ exists: false, error: null, restartNeeded: false });
    expect(settings.providers.map((p) => [p.id, p.model])).toEqual([
      ['claude-code', null],
      ['codex', null],
    ]);
    // Claude Code's names are built in; Codex has no cache in this test home.
    expect(settings.providers[0]?.options.map((o) => o.value)).toEqual(
      expect.arrayContaining(['sonnet', 'opus', 'haiku', 'claude-sonnet-5-5']),
    );
    expect(settings.providers[1]?.options).toEqual([]);
    expect(settings.warnings).toEqual([
      expect.stringMatching(
        /^No config file at .*config\.json: every agent runs on its CLI's default model/,
      ),
    ]);
    await dashboard.stop();
  });

  it('shows the configured models, and says when the running dashboard is behind the file', async () => {
    const harnessHome = home();
    const config = {
      providers: { 'claude-code': { model: 'sonnet' }, codex: { model: 'gpt-6.2-sol' } },
    };
    const file = path.join(harnessHome, 'config.json');
    await mkdir(harnessHome, { recursive: true });
    await writeFile(file, JSON.stringify(config));
    const container = cli(harnessHome, harnessHome, agents({}).providers, { config }).container;
    const dashboard = new DashboardService(container);
    const settings = await dashboard.modelSettings();
    expect(settings).toMatchObject({ exists: true, restartNeeded: false, warnings: [] });
    expect(settings.providers.map((p) => p.model)).toEqual(['sonnet', 'gpt-6.2-sol']);

    // Edited after the dashboard started: shown at once, with a restart hint.
    await writeFile(
      file,
      JSON.stringify({
        providers: { 'claude-code': { model: 'haiku' } },
        workflows: { feature: { models: { reviewer: 'opus' } } },
      }),
    );
    const edited = await dashboard.modelSettings();
    expect(edited.restartNeeded).toBe(true);
    expect(edited.providers.map((p) => p.model)).toEqual(['haiku', null]);
    expect(edited.roleModels).toEqual([{ scope: 'feature', role: 'reviewer', model: 'opus' }]);
    expect(edited.warnings).toEqual([expect.stringMatching(/has no model set/)]);

    await writeFile(file, '{ not json');
    expect((await dashboard.modelSettings()).error).toMatch(/config/i);
    await dashboard.stop();
  });

  it('saves a model to the config file, keeping the rest, and uses it at once', async () => {
    const harnessHome = home();
    const file = path.join(harnessHome, 'config.json');
    await mkdir(harnessHome, { recursive: true });
    const written = {
      logLevel: 'warn' as const,
      providers: { codex: { timeoutMs: 60000, model: 'old' }, 'claude-code': { model: 'opus' } },
    };
    await writeFile(file, JSON.stringify(written));
    const container = cli(harnessHome, harnessHome, agents({}).providers, {
      config: written,
    }).container;
    const dashboard = new DashboardService(container);

    const settings = await dashboard.setProviderModel('codex', ' gpt-6.2-sol ');
    expect(await readJson(file)).toEqual({
      logLevel: 'warn',
      providers: {
        codex: { timeoutMs: 60000, model: 'gpt-6.2-sol' },
        'claude-code': { model: 'opus' },
      },
    });
    expect(Object.keys((await readJson(file)).providers['codex'] ?? {})).toEqual([
      'timeoutMs',
      'model',
    ]);
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    // Applied to this process: no restart needed, and routing sees it.
    expect(settings).toMatchObject({ restartNeeded: false, warnings: [] });
    expect(settings.providers.map((p) => p.model)).toEqual(['opus', 'gpt-6.2-sol']);
    expect(container.config.providers.codex.model).toBe('gpt-6.2-sol');

    // Empty removes it: the CLI default again.
    const cleared = await dashboard.setProviderModel('claude-code', '');
    expect((await readJson(file)).providers).toEqual({
      codex: { timeoutMs: 60000, model: 'gpt-6.2-sol' },
    });
    expect(cleared.providers.map((p) => p.model)).toEqual([null, 'gpt-6.2-sol']);
    expect(container.config.providers['claude-code'].model).toBeUndefined();
    await dashboard.stop();
  });

  it('creates the file when there is none, and refuses bad names and broken files', async () => {
    const harnessHome = home();
    const file = path.join(harnessHome, 'config.json');
    const dashboard = new DashboardService(
      cli(harnessHome, harnessHome, agents({}).providers).container,
    );
    await dashboard.setProviderModel('claude-code', 'sonnet');
    expect(await readJson(file)).toEqual({
      providers: { 'claude-code': { model: 'sonnet' } },
    });
    await expect(dashboard.setProviderModel('claude-code', '--dangerously')).rejects.toMatchObject({
      status: 400,
    });
    await expect(dashboard.setProviderModel('nope', 'x')).rejects.toMatchObject({ status: 404 });
    await writeFile(file, '{ "providers": ');
    await expect(dashboard.setProviderModel('codex', 'x')).rejects.toMatchObject({
      status: 409,
      message: expect.stringMatching(/not valid JSON/),
    });
    expect(await readFile(file, 'utf8')).toBe('{ "providers": ');
    await dashboard.stop();
  });

  it('hands the new model to the real adapters', () => {
    const container = createContainer(parseConfig({ providers: { codex: { model: 'a' } } }), {
      harnessHome: home(),
      processRunner: new FakeProcessRunner(() => ({})),
    });
    container.setProviderModel('codex', 'b');
    container.setProviderModel('claude-code', 'haiku');
    const codex = container.agents.get('codex');
    const claude = container.agents.get('claude-code');
    expect(codex instanceof CodexProvider && codex.defaultModel).toBe('b');
    expect(claude instanceof ClaudeCodeProvider && claude.defaultModel).toBe('haiku');
    container.setProviderModel('codex', null);
    expect(codex instanceof CodexProvider && codex.defaultModel).toBeUndefined();
  });

  it('reveals the file with fixed commands and the path as an argument', () => {
    expect(revealCommand('darwin', '/h/config.json', true)).toEqual({
      command: 'open',
      args: ['-R', '/h/config.json'],
    });
    expect(revealCommand('darwin', '/h/config.json', false)).toEqual({
      command: 'open',
      args: ['/h'],
    });
    expect(revealCommand('linux', '/h/config.json', true)).toEqual({
      command: 'xdg-open',
      args: ['/h'],
    });
    expect(revealCommand('win32', 'C:\\h\\config.json', true).command).toBe('explorer.exe');
  });
});
