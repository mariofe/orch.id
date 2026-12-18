import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig, loadConfigWithSources, parseConfig } from '../../src/config/config.js';
import { ConfigError } from '../../src/core/errors.js';

const enoent = () => Object.assign(new Error('missing'), { code: 'ENOENT' });

describe('parseConfig', () => {
  it('applies defaults, including nested provider defaults', () => {
    const config = parseConfig({});
    expect(config.defaultProvider).toBe('claude-code');
    expect(config.providers.codex.timeoutMs).toBe(600_000);
    expect(config.providers['claude-code'].executable).toBeUndefined();
  });

  it('defaults provider-specific options safely', () => {
    const config = parseConfig({});
    expect(config.providers['claude-code'].allowedTools).toEqual([]);
    expect(config.providers.codex.skipGitRepoCheck).toBe(false);
    expect(config.providers.codex.model).toBeUndefined();
  });

  it('rejects options that belong to another provider', () => {
    expect(() => parseConfig({ providers: { codex: { allowedTools: ['Edit'] } } })).toThrow(
      ConfigError,
    );
  });

  it('rejects unknown keys', () => {
    expect(() => parseConfig({ unexpected: true })).toThrow(ConfigError);
  });
});

describe('loadConfig', () => {
  const files =
    (contents: Record<string, unknown>) =>
    (p: string): Promise<string> => {
      const value = contents[p];
      return value === undefined
        ? Promise.reject(enoent())
        : Promise.resolve(typeof value === 'string' ? value : JSON.stringify(value));
    };

  it('uses defaults when there is no global config', async () => {
    const loaded = await loadConfigWithSources({ home: '/home/h', readTextFile: files({}) });
    expect(loaded.files).toEqual([]);
    expect(loaded.globalPath).toBe(path.join('/home/h', 'config.json'));
    expect(loaded.config.defaultProvider).toBe('claude-code');
  });

  it('never loads harness.config.json from the working directory on its own', async () => {
    const requested: string[] = [];
    await loadConfig({
      cwd: '/repo',
      home: '/home/h',
      readTextFile: (p) => {
        requested.push(p);
        return Promise.reject(enoent());
      },
    });
    expect(requested).toEqual([path.join('/home/h', 'config.json')]);
  });

  it('layers --config over the global file, field by field', async () => {
    const loaded = await loadConfigWithSources({
      home: '/home/h',
      cwd: '/work',
      configPath: 'team.json',
      readTextFile: files({
        [path.join('/home/h', 'config.json')]: {
          providers: { codex: { executable: 'codex2', timeoutMs: 1000 } },
          workflows: { fix: { maxCorrections: 1, agents: { implementer: 'claude-code' } } },
        },
        [path.resolve('/work', 'team.json')]: {
          providers: { codex: { timeoutMs: 2000 } },
          workflows: { fix: { maxCorrections: 5 } },
        },
      }),
    });
    expect(loaded.files).toHaveLength(2);
    expect(loaded.config.providers.codex).toMatchObject({ executable: 'codex2', timeoutMs: 2000 });
    expect(loaded.config.workflows.fix).toEqual({
      maxCorrections: 5,
      agents: { implementer: 'claude-code' },
    });
  });

  it('fails when an explicit config path is missing', async () => {
    await expect(
      loadConfig({
        configPath: 'nope.json',
        home: '/h',
        readTextFile: () => Promise.reject(enoent()),
      }),
    ).rejects.toThrow(ConfigError);
  });

  it('reports invalid JSON and invalid fields with the file name', async () => {
    await expect(
      loadConfig({ home: '/h', readTextFile: () => Promise.resolve('{') }),
    ).rejects.toThrow(/config\.json is not valid JSON/);
    await expect(
      loadConfig({
        home: '/h',
        readTextFile: () =>
          Promise.resolve(JSON.stringify({ workflows: { fix: { maxCorrections: 99 } } })),
      }),
    ).rejects.toThrow(/global config .*config\.json/);
  });

  it('rejects model names that could be read as CLI flags', () => {
    expect(() => parseConfig({ providers: { codex: { model: '--dangerously-bypass' } } })).toThrow(
      ConfigError,
    );
  });
});
