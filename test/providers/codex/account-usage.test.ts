import { describe, expect, it } from 'vitest';

import { readCodexUsageLimits } from '../../../src/providers/codex/account-usage.js';
import { FakeProcessRunner } from '../../helpers/fake-process-runner.js';

describe('Codex account usage', () => {
  it('reads and normalizes the current quota windows from the initialized app server', async () => {
    const runner = new FakeProcessRunner(() => ({
      stdout: [
        JSON.stringify({ id: 1, result: { platformFamily: 'unix' } }),
        JSON.stringify({
          id: 2,
          result: {
            rateLimits: {
              limitId: 'codex',
              primary: { usedPercent: 78, windowDurationMins: 300, resetsAt: 1797618848 },
              secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1797968907 },
              credits: { accountInfo: 'ignored' },
            },
          },
        }),
      ].join('\n'),
    }));

    expect(await readCodexUsageLimits(runner, 'codex')).toEqual([
      { bucket: 'codex', remainingPercent: 22, windowMinutes: 300, resetsAt: 1797618848 },
      { bucket: 'codex', remainingPercent: 65, windowMinutes: 10080, resetsAt: 1797968907 },
    ]);
    expect(runner.last.args).toEqual(['app-server', '--listen', 'stdio://']);
  });

  it('leaves quotas unavailable when the account endpoint returns an error', async () => {
    const runner = new FakeProcessRunner(() => ({
      stdout: [
        JSON.stringify({ id: 1, result: {} }),
        JSON.stringify({ id: 2, error: { code: -32601, message: 'Method not found' } }),
      ].join('\n'),
    }));
    expect(await readCodexUsageLimits(runner, 'codex')).toEqual([]);
  });
});
