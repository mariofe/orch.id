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
    const { workflows, runStore } = createContainer(parseConfig({ logLevel: 'error' }), {
      processRunner: new FakeProcessRunner(() => ({})),
    });
    expect(workflows.store).toBe(runStore);
    expect(await runStore.list()).toEqual([]);
  });
});
