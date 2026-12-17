import { describe, expect, it } from 'vitest';

import { parseConfig } from '../src/config/config.js';
import { executeAgent } from '../src/core/agent/execute.js';
import { createContainer } from '../src/container.js';

describe('createContainer', () => {
  it('registers the CLI provider stubs, which report NOT_IMPLEMENTED as a failure', async () => {
    const { agents } = createContainer(parseConfig({ logLevel: 'error' }));
    expect(agents.ids()).toEqual(['claude-code', 'codex']);

    const response = await executeAgent(agents.get('codex'), {
      prompt: 'x',
      workingDirectory: process.cwd(),
    });
    expect(response).toMatchObject({ status: 'failed', error: { code: 'PROVIDER_FAILURE' } });
    expect(response.error?.message).toMatch(/not implemented/);
  });
});
