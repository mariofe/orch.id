import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { COMMAND_PRESETS, parseCommandRules } from '../../src/config/command-rules.js';
import { parseConfig } from '../../src/config/config.js';
import { createContainer } from '../../src/container.js';
import { DashboardService } from '../../src/dashboard/service.js';
import { buildClaudeArgs } from '../../src/providers/claude-code/args.js';
import { ClaudeCodeProvider } from '../../src/providers/claude-code/claude-code-provider.js';
import { FakeProcessRunner } from '../helpers/fake-process-runner.js';
import { agents, cli, useHarnessHomes } from '../cli/harness.js';

const home = useHarnessHomes();
const readJson = async (file: string) => JSON.parse(await readFile(file, 'utf8')) as unknown;

describe('commands agents may run', () => {
  it('accepts concrete Bash rules and refuses broad or unsafe ones', () => {
    expect(
      parseCommandRules([' Bash(npm test) ', 'Bash(npm test)', '', 'Bash(make test)']),
    ).toEqual(['Bash(npm test)', 'Bash(make test)']);
    for (const rule of [
      'Bash(*)',
      'Bash( * )',
      'Bash',
      'Edit',
      'Bash(sudo npm test)',
      'Bash(claude --dangerously-skip-permissions)',
      'Bash(a(b))',
    ])
      expect(() => parseCommandRules([rule]), rule).toThrow();
    expect(() => parseCommandRules('Bash(npm test)')).toThrow();
    for (const preset of COMMAND_PRESETS)
      expect(parseCommandRules(preset.rules)).toEqual(preset.rules);
    // Git options can write files or run programs, so the Git preset has no wildcards.
    const git = COMMAND_PRESETS.find((preset) => preset.id === 'git-read');
    expect(git?.rules.some((rule) => rule.includes('*'))).toBe(false);
  });

  it('saves the rules, applies them at once, and passes them in write mode only', async () => {
    const harnessHome = home();
    const file = path.join(harnessHome, 'config.json');
    await mkdir(harnessHome, { recursive: true });
    await writeFile(file, JSON.stringify({ providers: { 'claude-code': { model: 'opus' } } }));
    const container = cli(harnessHome, harnessHome, agents({}).providers, {
      config: { providers: { 'claude-code': { model: 'opus' } } },
    }).container;
    const dashboard = new DashboardService(container);

    const before = await dashboard.modelSettings();
    expect(before.commands.rules).toEqual([]);
    expect(before.commands.presets.map((p) => p.id)).toContain('npm-run');

    const settings = await dashboard.setAllowedCommands(['Bash(npm test)', 'Bash(npm run *)']);
    expect(await readJson(file)).toEqual({
      providers: {
        'claude-code': { model: 'opus', allowedTools: ['Bash(npm test)', 'Bash(npm run *)'] },
      },
    });
    expect(settings.commands.rules).toEqual(['Bash(npm test)', 'Bash(npm run *)']);
    expect(settings.restartNeeded).toBe(false);
    expect(container.config.providers['claude-code'].allowedTools).toEqual([
      'Bash(npm test)',
      'Bash(npm run *)',
    ]);

    await expect(dashboard.setAllowedCommands(['Bash(*)'])).rejects.toMatchObject({ status: 400 });
    await dashboard.setAllowedCommands([]);
    expect(await readJson(file)).toEqual({ providers: { 'claude-code': { model: 'opus' } } });

    const real = createContainer(parseConfig({}), {
      harnessHome: home(),
      processRunner: new FakeProcessRunner(() => ({})),
    });
    real.setClaudeAllowedTools(['Bash(npm test)']);
    const claude = real.agents.get('claude-code');
    expect(claude instanceof ClaudeCodeProvider && claude.allowedTools).toEqual(['Bash(npm test)']);

    const request = { prompt: 'x', workingDirectory: harnessHome } as const;
    const write = buildClaudeArgs(
      { ...request, mode: 'write' },
      { allowedTools: ['Bash(npm test)'] },
    );
    expect(write).toEqual(expect.arrayContaining(['--allowedTools', 'Bash(npm test)']));
    const read = buildClaudeArgs(
      { ...request, mode: 'read-only' },
      { allowedTools: ['Bash(npm test)'] },
    );
    expect(read).not.toContain('--allowedTools');
  });
});
