import { mkdtemp, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { codexModelsCachePath, readCodexModelOptions } from '../../src/providers/codex/models.js';

describe('Codex model options', () => {
  it('lists visible models from the Codex cache by priority', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-models-'));
    const file = path.join(dir, 'models_cache.json');
    await writeFile(
      file,
      JSON.stringify({
        fetched_at: 'x',
        models: [
          { slug: 'b', display_name: 'B', description: 'Second', visibility: 'list', priority: 2 },
          { slug: 'hidden', visibility: 'hide', priority: 0 },
          {
            slug: 'a',
            display_name: 'A',
            description: 'First',
            visibility: 'list',
            priority: 1,
            extra: {},
          },
          { slug: 'c' },
        ],
      }),
    );
    expect(await readCodexModelOptions(file)).toEqual([
      { value: 'a', label: 'A', description: 'First' },
      { value: 'b', label: 'B', description: 'Second' },
      { value: 'c', label: 'c', description: '' },
    ]);
  });

  it('gives an empty list for a missing or broken cache', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'codex-models-'));
    expect(await readCodexModelOptions(path.join(dir, 'none.json'))).toEqual([]);
    await writeFile(path.join(dir, 'bad.json'), '{ nope');
    expect(await readCodexModelOptions(path.join(dir, 'bad.json'))).toEqual([]);
    await writeFile(path.join(dir, 'odd.json'), '{"models": 3}');
    expect(await readCodexModelOptions(path.join(dir, 'odd.json'))).toEqual([]);
  });

  it('follows CODEX_HOME', () => {
    expect(codexModelsCachePath({ CODEX_HOME: '/x' })).toBe(path.join('/x', 'models_cache.json'));
  });
});
