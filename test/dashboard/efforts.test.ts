import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseConfig } from '../../src/config/config.js';
import { RECOMMENDED_EFFORTS } from '../../src/config/efforts.js';
import {
  resolveWorkflowSettings,
  ResolvedWorkflowSettingsSchema,
} from '../../src/config/settings.js';
import { createContainer } from '../../src/container.js';
import { DashboardService } from '../../src/dashboard/service.js';
import { ClaudeCodeProvider } from '../../src/providers/claude-code/claude-code-provider.js';
import { CodexProvider } from '../../src/providers/codex/codex-provider.js';
import { readCodexModelOptions } from '../../src/providers/codex/models.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { FakeProcessRunner } from '../helpers/fake-process-runner.js';
import { agents, cli, useHarnessHomes } from '../cli/harness.js';

const home = useHarnessHomes();
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as unknown;

describe('reasoning effort settings', () => {
  it('layers efforts per role like models, and reads settings stored without them', () => {
    const resolved = resolveWorkflowSettings('feature', [
      {
        name: 'config',
        settings: { defaults: { efforts: { implementer: 'low', reviewer: 'high' } } },
      },
      { name: 'execution', settings: { feature: { efforts: { implementer: 'xhigh' } } } },
    ]);
    expect(resolved.efforts).toEqual({ implementer: 'xhigh', reviewer: 'high' });
    expect(resolved.origins['efforts.implementer']).toBe('execution');
    const { efforts: _efforts, ...old } = resolved;
    expect(ResolvedWorkflowSettingsSchema.parse(old).efforts).toEqual({});
    expect(() =>
      parseConfig({ workflows: { defaults: { efforts: { implementer: 'ultra' } } } }),
    ).toThrow();
    expect(() => parseConfig({ providers: { 'claude-code': { effort: 'minimal' } } })).toThrow();
    expect(
      parseConfig({ providers: { codex: { effort: 'minimal' } } }).providers.codex.effort,
    ).toBe('minimal');
  });

  it('saves a provider default effort and a phase effort, and hands them to the adapters', async () => {
    const harnessHome = home();
    const file = path.join(harnessHome, 'config.json');
    await mkdir(harnessHome, { recursive: true });
    await writeFile(file, JSON.stringify({ providers: { codex: { model: 'gpt-x' } } }));
    const container = cli(harnessHome, harnessHome, agents({}).providers, {
      config: { providers: { codex: { model: 'gpt-x' } } },
    }).container;
    const dashboard = new DashboardService(container);

    const settings = await dashboard.setProviderEffort('codex', 'high');
    expect(await readJson(file)).toEqual({
      providers: { codex: { model: 'gpt-x', effort: 'high' } },
    });
    expect(settings.providers.find((p) => p.id === 'codex')).toMatchObject({ effort: 'high' });
    expect(settings.restartNeeded).toBe(false);
    expect(container.config.providers.codex.effort).toBe('high');
    expect(settings.effortGuide.recommended).toEqual(RECOMMENDED_EFFORTS);
    expect(settings.effortGuide.levels.map((l) => l.value)).toEqual([
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ]);

    await dashboard.setPhaseDefault('feature', 'reviewer', null, null, 'xhigh');
    expect(await readJson(file)).toMatchObject({
      workflows: { feature: { efforts: { reviewer: 'xhigh' } } },
    });
    expect(container.config.workflows.feature?.efforts).toEqual({ reviewer: 'xhigh' });

    await expect(dashboard.setProviderEffort('codex', 'ultra')).rejects.toMatchObject({
      status: 400,
    });
    await dashboard.setProviderEffort('codex', null);
    expect(await readJson(file)).toMatchObject({ providers: { codex: { model: 'gpt-x' } } });
    await dashboard.stop();

    const real = createContainer(parseConfig({ providers: { codex: { effort: 'low' } } }), {
      harnessHome: home(),
      processRunner: new FakeProcessRunner(() => ({})),
    });
    const codex = real.agents.get('codex');
    expect(codex instanceof CodexProvider && codex.defaultEffort).toBe('low');
    real.setProviderEffort('claude-code', 'max');
    const claude = real.agents.get('claude-code');
    expect(claude instanceof ClaudeCodeProvider && claude.defaultEffort).toBe('max');
  });

  it('refuses an effort the agent cannot take', async () => {
    const harnessHome = home();
    const limited = new MockAgentProvider({
      id: 'claude-code',
      capabilities: { reasoningEfforts: ['low', 'high'] },
    });
    const dashboard = new DashboardService(
      cli(harnessHome, harnessHome, [limited, new MockAgentProvider({ id: 'codex' })]).container,
    );
    await expect(dashboard.setProviderEffort('claude-code', 'max')).rejects.toMatchObject({
      status: 400,
      message: expect.stringMatching(/accepts these reasoning efforts: low, high/),
    });
    // The phase's inherited agent decides: the planner defaults to claude-code.
    await expect(
      dashboard.setPhaseDefault('feature', 'planner', null, null, 'medium'),
    ).rejects.toMatchObject({ status: 400 });
    await dashboard.stop();
  });

  it("lists each Codex model's efforts, without ultra or persistent", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-models-'));
    const file = path.join(dir, 'models_cache.json');
    await writeFile(
      file,
      JSON.stringify({
        models: [
          {
            slug: 'm',
            default_reasoning_level: 'low',
            supported_reasoning_levels: [
              { effort: 'low', description: 'x' },
              { effort: 'high' },
              { effort: 'ultra' },
              { effort: 'persistent' },
            ],
          },
          { slug: 'plain' },
        ],
      }),
    );
    expect(await readCodexModelOptions(file)).toEqual([
      { value: 'm', label: 'm', description: '', efforts: ['low', 'high'], defaultEffort: 'low' },
      { value: 'plain', label: 'plain', description: '' },
    ]);
  });
});
