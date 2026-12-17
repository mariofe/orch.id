import { describe, expect, it } from 'vitest';

import type { AgentRequest } from '../../../src/core/agent/request.js';
import { buildCodexArgs } from '../../../src/providers/codex/args.js';
import { FORBIDDEN_FLAGS } from '../../../src/providers/shared/safety.js';

const request = (overrides: Partial<AgentRequest> = {}): AgentRequest => ({
  prompt: 'secret prompt text',
  workingDirectory: '/work/repo',
  mode: 'read-only',
  ...overrides,
});

describe('buildCodexArgs', () => {
  it('builds a fresh read-only exec reading the prompt from stdin', () => {
    expect(buildCodexArgs(request(), { skipGitRepoCheck: false })).toEqual([
      'exec',
      '--sandbox',
      'read-only',
      '--cd',
      '/work/repo',
      '--json',
      '-',
    ]);
  });

  it('uses the workspace-write sandbox for write mode', () => {
    const args = buildCodexArgs(request({ mode: 'write' }), { skipGitRepoCheck: false });
    expect(args.slice(1, 3)).toEqual(['--sandbox', 'workspace-write']);
  });

  it('puts sandbox and cwd before "resume" and the session id last before stdin', () => {
    const args = buildCodexArgs(request({ sessionId: 'thread-1', model: 'gpt-x' }), {
      skipGitRepoCheck: true,
      outputSchemaPath: '/tmp/s.json',
    });
    expect(args).toEqual([
      'exec',
      '--sandbox',
      'read-only',
      '--cd',
      '/work/repo',
      'resume',
      '--json',
      '--model',
      'gpt-x',
      '--output-schema',
      '/tmp/s.json',
      '--skip-git-repo-check',
      'thread-1',
      '-',
    ]);
  });

  it('applies the default model only when the request has none', () => {
    expect(buildCodexArgs(request(), { skipGitRepoCheck: false, defaultModel: 'd' })).toContain(
      'd',
    );
    expect(
      buildCodexArgs(request({ model: 'r' }), { skipGitRepoCheck: false, defaultModel: 'd' }),
    ).not.toContain('d');
  });

  it.each(['read-only', 'write'] as const)('never emits bypass flags or -c (%s)', (mode) => {
    const args = buildCodexArgs(request({ mode, sessionId: 's' }), {
      skipGitRepoCheck: true,
      outputSchemaPath: '/x',
    });
    for (const flag of FORBIDDEN_FLAGS) expect(args).not.toContain(flag);
    expect(args).not.toContain('-c');
    expect(args).not.toContain('--config');
    expect(args.join(' ')).not.toContain('secret prompt text');
  });
});
