import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { FileWorkflowRunStore, InMemoryWorkflowRunStore } from '../src/persistence/run-store.js';
import { describe, expect, it } from 'vitest';

import { parseConfig } from '../src/config/config.js';
import { createContainer } from '../src/container.js';
import { executeAgent } from '../src/core/agent/execute.js';
import { FakeProcessRunner, fixture } from './helpers/fake-process-runner.js';

describe('createContainer', () => {
  it('registers both CLI adapters, wired to config and the injected runner', async () => {
    const runner = new FakeProcessRunner(() => ({ stdout: fixture('codex/resume.jsonl') }));
    const config = parseConfig({
      logLevel: 'error',
      providers: {
        codex: {
          executable: '/bin/codex-x',
          model: 'gpt-x',
          timeoutMs: 1234,
          skipGitRepoCheck: true,
        },
        'claude-code': { allowedTools: ['Bash(npm test)'] },
      },
    });
    const { agents } = createContainer(config, { processRunner: runner });
    expect(agents.ids()).toEqual(['claude-code', 'codex']);
    expect(agents.get('codex').defaultTimeoutMs).toBe(1234);

    const response = await executeAgent(agents.get('codex'), {
      prompt: 'x',
      workingDirectory: process.cwd(),
    });
    expect(response.status).toBe('succeeded');
    expect(runner.last.command).toBe('/bin/codex-x');
    expect(runner.last.args).toEqual(
      expect.arrayContaining(['--model', 'gpt-x', '--skip-git-repo-check']),
    );
  });

  it('provides a workflow engine using the config default provider and a shared store', async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), 'harness-home-'));
    try {
      const { workflows, runStore, tasks } = createContainer(parseConfig({ logLevel: 'error' }), {
        processRunner: new FakeProcessRunner(() => ({})),
        harnessHome: home,
      });
      expect(workflows.store).toBe(runStore);
      expect(runStore).toBeInstanceOf(FileWorkflowRunStore);
      expect(await runStore.list()).toEqual([]);
      expect(await tasks.list()).toEqual([]);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });

  it('keeps state in memory when configured', () => {
    const { runStore } = createContainer(
      parseConfig({ logLevel: 'error', persistence: { backend: 'memory' } }),
      { processRunner: new FakeProcessRunner(() => ({})) },
    );
    expect(runStore).toBeInstanceOf(InMemoryWorkflowRunStore);
  });
});
