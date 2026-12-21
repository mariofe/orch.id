import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { DashboardService } from '../../src/dashboard/service.js';
import { agents, cli, useHarnessHomes } from '../cli/harness.js';

const home = useHarnessHomes();

describe('dashboard model settings', () => {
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
});
