import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { loadDashboardAssets } from '../../src/dashboard/http.js';

it('keeps the running dashboard bundle available after a rebuild replaces it', async () => {
  const frontend = await mkdtemp(path.join(os.tmpdir(), 'harness-dashboard-'));
  try {
    const assets = path.join(frontend, 'assets');
    const index = path.join(frontend, 'index.html');
    const initial = '<script src="/assets/index-first.js"></script>';
    const rebuilt = '<script src="/assets/index-next.js"></script>';
    const firstScript = path.join(assets, 'index-first.js');
    await mkdir(assets);
    await writeFile(index, initial);
    await writeFile(firstScript, '/* original bundle */');
    const runningBundle = await loadDashboardAssets(frontend);

    await rm(firstScript);
    await writeFile(index, rebuilt);
    await writeFile(path.join(assets, 'index-next.js'), '/* rebuilt bundle */');
    const nextBundle = await loadDashboardAssets(frontend);

    expect(runningBundle.get('/')?.toString()).toBe(initial);
    expect(runningBundle.get('/assets/index-first.js')?.toString()).toBe('/* original bundle */');
    expect(runningBundle.has('/assets/index-next.js')).toBe(false);
    expect(nextBundle.get('/')?.toString()).toBe(rebuilt);
    expect(nextBundle.get('/assets/index-next.js')?.toString()).toBe('/* rebuilt bundle */');
  } finally {
    await rm(frontend, { recursive: true, force: true });
  }
});
