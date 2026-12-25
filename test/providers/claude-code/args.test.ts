import { describe, expect, it } from 'vitest';

import type { AgentRequest } from '../../../src/core/agent/request.js';
import { buildClaudeArgs } from '../../../src/providers/claude-code/args.js';
import { FORBIDDEN_FLAGS } from '../../../src/providers/shared/safety.js';

const request = (overrides: Partial<AgentRequest> = {}): AgentRequest => ({
  prompt: 'secret prompt text',
  workingDirectory: '/work/repo',
  mode: 'read-only',
  ...overrides,
});

const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

describe('buildClaudeArgs', () => {
  it('runs non-interactively with streaming JSON and no human approvals', () => {
    const args = buildClaudeArgs(request(), { allowedTools: [] });
    expect(args.slice(0, 4)).toEqual(['--print', '--output-format', 'stream-json', '--verbose']);
    expect(valueOf(args, '--permission-prompts')).toBe('none');
    expect(args).toContain('--strict-mcp-config');
    expect(args).toContain('--no-chrome');
  });

  it('never puts the prompt on the command line', () => {
    const args = buildClaudeArgs(request(), { allowedTools: [] });
    expect(args.join(' ')).not.toContain('secret prompt text');
  });

  it('restricts read-only runs to Read/Grep/Glob in dontAsk mode and ignores allowedTools', () => {
    const args = buildClaudeArgs(request(), { allowedTools: ['Bash(npm test)'] });
    expect(valueOf(args, '--permission-mode')).toBe('dontAsk');
    expect(valueOf(args, '--tools')).toBe('Read,Grep,Glob');
    expect(args).not.toContain('--allowedTools');
  });

  it('uses acceptEdits for write runs and adds configured rules', () => {
    const args = buildClaudeArgs(request({ mode: 'write' }), {
      allowedTools: ['Bash(npm test)', 'Bash(git diff *)'],
    });
    expect(valueOf(args, '--permission-mode')).toBe('acceptEdits');
    expect(args).not.toContain('--tools');
    expect(args.filter((a) => a === '--allowedTools')).toHaveLength(2);
    expect(args).toContain('Bash(git diff *)');
  });

  it('passes model (request over default), resume and JSON schema', () => {
    const schema = { type: 'object', properties: { a: { type: 'string' } } };
    const args = buildClaudeArgs(request({ model: 'opus', sessionId: 'sess-1' }), {
      allowedTools: [],
      defaultModel: 'haiku',
      outputJsonSchema: schema,
    });
    expect(valueOf(args, '--model')).toBe('opus');
    expect(valueOf(args, '--resume')).toBe('sess-1');
    expect(JSON.parse(valueOf(args, '--json-schema')!)).toEqual(schema);
  });

  it('falls back to the default model and omits optional flags', () => {
    const args = buildClaudeArgs(request(), { allowedTools: [], defaultModel: 'haiku' });
    expect(valueOf(args, '--model')).toBe('haiku');
    expect(args).not.toContain('--resume');
    expect(args).not.toContain('--json-schema');
  });

  it("passes the reasoning effort, the request's over the default", () => {
    expect(
      valueOf(
        buildClaudeArgs(request({ effort: 'xhigh' }), { allowedTools: [], defaultEffort: 'low' }),
        '--effort',
      ),
    ).toBe('xhigh');
    expect(
      valueOf(buildClaudeArgs(request(), { allowedTools: [], defaultEffort: 'low' }), '--effort'),
    ).toBe('low');
    expect(buildClaudeArgs(request(), { allowedTools: [] })).not.toContain('--effort');
  });

  it.each(['read-only', 'write'] as const)('never emits bypass flags (%s)', (mode) => {
    const args = buildClaudeArgs(request({ mode, sessionId: 's', model: 'm' }), {
      allowedTools: ['Edit'],
      outputJsonSchema: {},
    });
    for (const flag of FORBIDDEN_FLAGS) expect(args).not.toContain(flag);
  });
});
