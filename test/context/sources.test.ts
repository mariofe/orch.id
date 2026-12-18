import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, describe, expect, it } from 'vitest';

import { FileProjectKnowledgeStore, knowledgeItems } from '../../src/context/knowledge.js';
import { RepositoryContextSource } from '../../src/context/repository.js';
import { isSensitivePath } from '../../src/context/sanitize.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo, git } = useGitSandbox();
const tmp: string[] = [];
afterAll(async () => {
  await Promise.all(tmp.map((d) => rm(d, { recursive: true, force: true })));
});

describe('RepositoryContextSource', () => {
  it('returns current state on demand: head, status, tree and convention pointers', async () => {
    const repo = await createRepo();
    await repo.write('AGENTS.md', '# rules');
    await repo.write('.env.production', 'API_KEY=x');
    await repo.write('certs/server.key', 'secret');
    await repo.commitAll('more');
    await repo.write('src/app.ts', 'changed\n');
    const source = new RepositoryContextSource(git, repo.root);

    const items = await source.load(['head', 'status', 'tree', 'conventions']);
    const byId = Object.fromEntries(items.map((i) => [i.id, i]));
    expect(byId['repo:head']?.content).toMatch(/Branch: main\nCommit: [0-9a-f]{40}/);
    expect(byId['repo:status']?.content).toBe('Modified (1):\n  src/app.ts');
    expect(byId['repo:tree']?.content).toContain('src/app.ts');
    expect(byId['repo:tree']?.content).not.toContain('.env.production');
    expect(byId['repo:tree']?.content).not.toContain('server.key');
    // Convention files are pointed to, not inlined (agents read them on demand).
    expect(byId['repo:conventions']?.content).toContain('AGENTS.md, README.md');
    expect(byId['repo:conventions']?.content).not.toContain('# rules');
    for (const i of items)
      expect(i).toMatchObject({
        category: 'repository',
        origin: 'repository',
        authority: 'current',
      });

    // Nothing is fetched that was not asked for.
    expect((await source.load(['head'])).map((i) => i.id)).toEqual(['repo:head']);
  });

  it('inlines requested files but never sensitive files or paths outside the root', async () => {
    const repo = await createRepo();
    await repo.write('.env', 'TOKEN=abc');
    const items = await new RepositoryContextSource(git, repo.root).files([
      'src/app.ts',
      '.env',
      '../outside.txt',
      'missing.ts',
    ]);
    expect(items.map((i) => i.id)).toEqual(['repo:file:src/app.ts']);
    expect(items[0]).toMatchObject({ subject: 'file:src/app.ts', truncatable: true });
  });

  it.each([
    '.env',
    'config/.env.local',
    'id_rsa',
    'keys/deploy.pem',
    '.npmrc',
    'home/.aws/credentials',
    'secrets.json',
    'gcp-service-account.json',
  ])('treats %s as sensitive', (file) => {
    expect(isSensitivePath(file)).toBe(true);
  });
  it.each(['src/env.ts', 'README.md', 'src/keyboard.ts', 'docs/secrets-management.md'])(
    'does not treat %s as sensitive',
    (file) => {
      expect(isSensitivePath(file)).toBe(false);
    },
  );
});

describe('FileProjectKnowledgeStore', () => {
  it('keeps notes per repository, outside it, as historical untrusted items', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'harness-knowledge-'));
    tmp.push(dir);
    const store = new FileProjectKnowledgeStore(dir, () => new Date('2026-01-01T00:00:00Z'));
    const entry = await store.add('/repos/a', {
      text: 'Integration tests need Docker.',
      author: 'user',
      subject: 'testing',
    });
    await store.add('/repos/b', { text: 'Other project', author: 'agent' });

    expect((await new FileProjectKnowledgeStore(dir).list('/repos/a')).map((e) => e.text)).toEqual([
      'Integration tests need Docker.',
    ]);
    expect(knowledgeItems(await store.list('/repos/a'))).toEqual([
      {
        id: `knowledge:${entry.id}`,
        category: 'project-knowledge',
        source: 'knowledge:user',
        origin: 'knowledge',
        authority: 'historical',
        observedAt: '2026-01-01T00:00:00.000Z',
        subject: 'testing',
        content: 'Integration tests need Docker.',
      },
    ]);
    expect(await store.remove('/repos/a', entry.id)).toBe(true);
    expect(await store.list('/repos/a')).toEqual([]);
    expect(await store.list('/repos/b')).toHaveLength(1);
  });
});
