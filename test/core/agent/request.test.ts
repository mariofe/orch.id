import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRequestSchema } from '../../../src/core/agent/request.js';

const cwd = process.cwd();
const parse = (input: Record<string, unknown>) =>
  AgentRequestSchema.safeParse({ prompt: 'do it', workingDirectory: cwd, ...input });

describe('AgentRequestSchema', () => {
  it('accepts a minimal request and defaults to read-only', () => {
    const result = parse({});
    expect(result.success).toBe(true);
    expect(result.data?.mode).toBe('read-only');
  });

  it('accepts every optional field', () => {
    const controller = new AbortController();
    const result = parse({
      model: 'sonnet',
      sessionId: 's-1',
      mode: 'write',
      outputSchema: z.object({ ok: z.boolean() }),
      timeoutMs: 1_000,
      signal: controller.signal,
    });
    expect(result.success).toBe(true);
    expect(result.data?.signal).toBe(controller.signal);
  });

  it.each([
    ['empty prompt', { prompt: '' }],
    ['whitespace-only prompt', { prompt: '  \n ' }],
    ['relative working directory', { workingDirectory: 'relative/dir' }],
    ['empty model', { model: '' }],
    ['empty session id', { sessionId: '' }],
    ['unknown mode', { mode: 'workspace-write' }],
    ['non-positive timeout', { timeoutMs: 0 }],
    ['fractional timeout', { timeoutMs: 1.5 }],
    ['non-zod output schema', { outputSchema: { type: 'object' } }],
    ['non-signal signal', { signal: { aborted: false } }],
    ['unknown key', { cwd: '/tmp' }],
  ])('rejects %s', (_name, input) => {
    expect(parse(input).success).toBe(false);
  });

  it('does not trim or alter the prompt', () => {
    expect(parse({ prompt: '  keep spacing  ' }).data?.prompt).toBe('  keep spacing  ');
  });
});
