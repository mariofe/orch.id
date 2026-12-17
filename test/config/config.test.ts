import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { loadConfig, parseConfig } from '../../src/config/config.js';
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
  it('falls back to defaults when the default file is missing', async () => {
    const config = await loadConfig({ cwd: '/repo', readTextFile: () => Promise.reject(enoent()) });
    expect(config.stateDirectory).toBe('.harness');
  });

  it('fails when an explicit config path is missing', async () => {
    await expect(
      loadConfig({ configPath: 'nope.json', readTextFile: () => Promise.reject(enoent()) }),
    ).rejects.toThrow(ConfigError);
  });

  it('reads and validates the file', async () => {
    let requested = '';
    const config = await loadConfig({
      cwd: '/repo',
      readTextFile: (p) => {
        requested = p;
        return Promise.resolve(JSON.stringify({ providers: { codex: { executable: 'codex2' } } }));
      },
    });
    expect(requested).toBe(path.resolve('/repo', 'harness.config.json'));
    expect(config.providers.codex.executable).toBe('codex2');
  });

  it('reports invalid JSON as a ConfigError', async () => {
    await expect(loadConfig({ readTextFile: () => Promise.resolve('{') })).rejects.toThrow(
      ConfigError,
    );
  });
});
