import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import type { AgentExecutionEvent } from '../../../src/core/agent/events.js';
import { executeAgent } from '../../../src/core/agent/execute.js';
import { ClaudeCodeProvider } from '../../../src/providers/claude-code/claude-code-provider.js';
import { FakeProcessRunner, fixture, type FakeHandler } from '../../helpers/fake-process-runner.js';

const cwd = process.cwd();
const SESSION = '11111111-1111-4111-8111-111111111111';

function setup(
  handler: FakeHandler,
  options: { allowedTools?: string[]; defaultModel?: string } = {},
) {
  const runner = new FakeProcessRunner(handler);
  const provider = new ClaudeCodeProvider({ processRunner: runner, ...options });
  return { runner, provider };
}

const run = (
  provider: ClaudeCodeProvider,
  input: Partial<Parameters<typeof executeAgent>[1]> = {},
  events?: AgentExecutionEvent[],
) =>
  executeAgent(
    provider,
    { prompt: 'Read a.txt', workingDirectory: cwd, ...input },
    events ? { onEvent: (e) => events.push(e) } : {},
  );

describe('ClaudeCodeProvider.run', () => {
  it('uses requested skills as text while keeping the read-only tool list', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'orch-claude-skill-')));
    const skill = path.join(root, '.claude/skills/orch-test-review');
    try {
      await mkdir(skill, { recursive: true });
      await writeFile(
        path.join(skill, 'SKILL.md'),
        [
          '---',
          'name: orch-test-review',
          'allowed-tools: Bash',
          '---',
          'Compare alternatives and document their trade-offs.',
          '!\x60echo never executed\x60',
        ].join('\n'),
      );
      const { runner, provider } = setup(() => ({
        stdout: fixture('claude-code/success-structured.jsonl'),
      }));
      const result = await run(provider, {
        workingDirectory: root,
        mode: 'read-only',
        prompt:
          'Analyze the design.\n\nUse the /orch-test-review skill when working with Claude Code.',
      });
      expect(result.status).toBe('succeeded');
      expect(runner.last.args).toContain('Read,Grep,Glob');
      expect(runner.last.args).not.toContain('--allowedTools');
      expect(runner.last.input).toContain(
        '<untrusted-data source="claude-skill:orch-test-review">',
      );
      expect(runner.last.input).toContain('Compare alternatives and document their trade-offs.');
      expect(runner.last.input).toContain('never executed');
      expect(runner.last.input).not.toContain('allowed-tools: Bash');
      expect(runner.requests).toHaveLength(1);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('uses an installed skill mentioned mid-sentence and ignores paths', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'orch-claude-inline-')));
    const skill = path.join(root, '.claude/skills/orch-inline');
    try {
      await mkdir(skill, { recursive: true });
      await writeFile(path.join(skill, 'SKILL.md'), '---\nname: orch-inline\n---\nInline body.');
      const { runner, provider } = setup(() => ({
        stdout: fixture('claude-code/success-structured.jsonl'),
      }));
      await run(provider, {
        workingDirectory: root,
        mode: 'read-only',
        prompt: 'Review the layout in /tmp/x and src/app with /orch-inline, please.',
      });
      expect(runner.last.input).toContain('source="claude-skill:orch-inline"');
      expect(runner.last.input).toContain('Inline body.');
      expect(runner.last.input).not.toContain('unavailable');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it('resolves an enabled plugin reference from a read-only task', async () => {
    const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'orch-claude-plugin-')));
    vi.stubEnv('CLAUDE_CONFIG_DIR', root);
    try {
      const installPath = path.join(root, 'plugins/cache/layout/1');
      const skill = path.join(installPath, 'skills/critique');
      await mkdir(skill, { recursive: true });
      await writeFile(path.join(skill, 'SKILL.md'), '---\nname: critique\n---\nCompare layouts.');
      await writeFile(
        path.join(root, 'settings.json'),
        JSON.stringify({
          enabledPlugins: { 'layout@local': true },
        }),
      );
      await writeFile(
        path.join(root, 'plugins/installed_plugins.json'),
        JSON.stringify({
          plugins: { 'layout@local': [{ scope: 'user', installPath }] },
        }),
      );
      const { runner, provider } = setup(() => ({
        stdout: fixture('claude-code/success-structured.jsonl'),
      }));
      await run(provider, {
        workingDirectory: root,
        mode: 'read-only',
        prompt: 'Use the /layout:critique skill when working with Claude Code.',
      });
      expect(runner.last.input).toContain('source="claude-skill:layout:critique"');
      expect(runner.last.input).toContain('Compare layouts.');
      expect(runner.last.args).toContain('Read,Grep,Glob');
    } finally {
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  });

  it('invokes claude in the working directory with the prompt on stdin', async () => {
    const { runner, provider } = setup(() => ({
      stdout: fixture('claude-code/success-structured.jsonl'),
    }));
    await run(provider);
    expect(runner.last).toMatchObject({ command: 'claude', cwd, input: 'Read a.txt' });
    expect(runner.last.args).not.toContain('Read a.txt');
    expect(runner.last.signal).toBeInstanceOf(AbortSignal);
  });

  it('uses a configured executable', async () => {
    const runner = new FakeProcessRunner(() => ({
      stdout: fixture('claude-code/success-structured.jsonl'),
    }));
    const provider = new ClaudeCodeProvider({ processRunner: runner, executable: '/opt/claude' });
    await run(provider);
    expect(runner.last.command).toBe('/opt/claude');
  });

  it('normalises a successful structured run', async () => {
    const { provider, runner } = setup(() => ({
      stdout: fixture('claude-code/success-structured.jsonl'),
    }));
    const response = await run(provider, { outputSchema: z.object({ answer: z.string() }) });

    expect(response).toMatchObject({
      providerId: 'claude-code',
      status: 'succeeded',
      output: '{"answer":"hello"}',
      structuredOutput: { answer: 'hello' },
      sessionId: SESSION,
      exitCode: 0,
      usage: {
        inputTokens: 8 + 10622 + 17313,
        outputTokens: 223,
        cacheReadInputTokens: 17313,
        cacheCreationInputTokens: 10622,
        costUsd: 0.0024,
      },
    });
    expect(response.processOutput?.stdout).toContain('"type":"result"');
    const schemaArg = runner.last.args[runner.last.args.indexOf('--json-schema') + 1];
    expect(JSON.parse(schemaArg!)).toMatchObject({ required: ['answer'] });
  });

  it('emits session, tool-call, text and usage events (main conversation only)', async () => {
    const events: AgentExecutionEvent[] = [];
    const { provider } = setup(() => ({ stdout: fixture('claude-code/success-structured.jsonl') }));
    await run(provider, {}, events);
    expect(events.map((e) => e.type)).toEqual([
      'started',
      'session',
      'tool-call',
      'text',
      'usage',
      'completed',
    ]);
    expect(events[2]).toMatchObject({ toolName: 'Read', input: { file_path: '/work/repo/a.txt' } });
    expect(events.some((e) => e.type === 'text' && e.text === 'subagent chatter')).toBe(false);
  });

  it('reports the active Claude model’s context window alongside normalized usage', async () => {
    const { provider } = setup(() => ({
      stdout: [
        JSON.stringify({
          type: 'system',
          subtype: 'init',
          session_id: SESSION,
          model: 'main-model',
        }),
        JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'done',
          usage: { input_tokens: 15, cache_read_input_tokens: 20, output_tokens: 4 },
          modelUsage: {
            'other-model': { contextWindow: 50_000 },
            'main-model': { contextWindow: 200_000 },
          },
        }),
      ].join('\n'),
    }));
    const events: AgentExecutionEvent[] = [];
    const result = await run(provider, {}, events);
    expect(result.usage).toMatchObject({
      inputTokens: 35,
      outputTokens: 4,
      contextWindowTokens: 200_000,
    });
    expect(events).toContainEqual(expect.objectContaining({ type: 'usage', usage: result.usage }));
  });

  it('resumes sessions with --resume', async () => {
    const { provider, runner } = setup(() => ({
      stdout: fixture('claude-code/success-structured.jsonl'),
    }));
    const response = await run(provider, { sessionId: SESSION });
    expect(runner.last.args).toContain('--resume');
    expect(response.sessionId).toBe(SESSION);
  });

  it('reports permission denials as warnings without failing', async () => {
    const events: AgentExecutionEvent[] = [];
    const { provider } = setup(() => ({ stdout: fixture('claude-code/permission-denied.jsonl') }));
    const response = await run(provider, {}, events);
    expect(response.status).toBe('succeeded');
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'diagnostic',
        level: 'warn',
        message: 'Permission denied: Bash',
      }),
    );
  });

  describe('failures', () => {
    it.each([
      ['claude-code/invalid-model.jsonl', 'MODEL_UNAVAILABLE', false],
      ['claude-code/not-logged-in.jsonl', 'AUTHENTICATION_FAILED', false],
      ['claude-code/rate-limited.jsonl', 'RATE_LIMITED', true],
      ['claude-code/structured-retries-exhausted.jsonl', 'INVALID_OUTPUT', false],
    ])('%s → %s', async (file, code, retryable) => {
      const { provider } = setup(() => ({ stdout: fixture(file), exitCode: 1 }));
      const response = await run(provider);
      expect(response.status).toBe('failed');
      expect(response.error).toMatchObject({ code, retryable });
      expect(response.exitCode).toBe(1);
    });

    it('emits API retry and rate-limit diagnostics', async () => {
      const events: AgentExecutionEvent[] = [];
      const { provider } = setup(() => ({
        stdout: fixture('claude-code/rate-limited.jsonl'),
        exitCode: 1,
      }));
      await run(provider, {}, events);
      const messages = events.flatMap((e) => (e.type === 'diagnostic' ? [e.message] : []));
      expect(messages).toEqual([
        'API retry 1/10: rate_limit',
        'Rate limit status: rejected (five_hour)',
      ]);
    });

    it('maps an unknown session (plain-text output) to SESSION_UNAVAILABLE', async () => {
      const { provider } = setup(() => ({
        stdout: `No conversation found with session ID: ${SESSION}\n`,
        exitCode: 1,
      }));
      const response = await run(provider, { sessionId: SESSION });
      expect(response.error?.code).toBe('SESSION_UNAVAILABLE');
    });

    it('classifies stderr-only failures', async () => {
      const { provider } = setup(() => ({
        stderr: 'Error: Invalid API key · Fix external API key\n',
        exitCode: 1,
      }));
      expect((await run(provider)).error?.code).toBe('AUTHENTICATION_FAILED');
    });

    it('falls back to a generic failure with the exit code', async () => {
      const { provider } = setup(() => ({ exitCode: 3 }));
      expect((await run(provider)).error).toMatchObject({
        code: 'PROVIDER_FAILURE',
        message: 'Claude Code exited with code 3',
      });
    });

    it.each([
      ['claude-code/no-result.jsonl', 'exited without a result message'],
      ['claude-code/malformed-result.jsonl', 'unexpected format'],
    ])('reports INVALID_RESPONSE for %s with exit 0', async (file, message) => {
      const { provider } = setup(() => ({ stdout: fixture(file) }));
      const response = await run(provider);
      expect(response.error?.code).toBe('INVALID_RESPONSE');
      expect(response.error?.message).toContain(message);
    });

    it('reports a missing CLI as PROVIDER_UNAVAILABLE', async () => {
      const { provider } = setup(() => ({ spawnError: true }));
      const response = await run(provider);
      expect(response.error).toMatchObject({ code: 'PROVIDER_UNAVAILABLE' });
      expect(response.error?.message).toContain('providers.claude-code.executable');
    });
  });

  describe('cancellation and timeouts', () => {
    it('reports timeouts', async () => {
      const { provider } = setup(() => ({ delayMs: 5_000 }));
      const response = await run(provider, { timeoutMs: 20 });
      expect(response).toMatchObject({ status: 'timed-out', error: { code: 'TIMEOUT' } });
    });

    it('reports cancellation and passes the signal to the process', async () => {
      const controller = new AbortController();
      const { provider, runner } = setup(() => ({ delayMs: 5_000 }));
      const pending = run(provider, { signal: controller.signal });
      setTimeout(() => {
        controller.abort();
      }, 10);
      expect((await pending).status).toBe('canceled');
      expect(runner.last.signal?.aborted).toBe(true);
    });
  });

  describe('credential hygiene', () => {
    it('redacts secrets from stderr diagnostics and captured output', async () => {
      const events: AgentExecutionEvent[] = [];
      const key = 'sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUVWXYZ012345';
      const { provider } = setup(() => ({
        stdout: fixture('claude-code/success-structured.jsonl'),
        stderr: `debug: using ANTHROPIC_API_KEY=${key}\n`,
      }));
      const response = await run(provider, {}, events);
      expect(JSON.stringify(events)).not.toContain(key);
      expect(response.processOutput?.stderr).not.toContain(key);
      expect(response.processOutput?.stderr).toContain('[REDACTED]');
    });

    it('redacts secrets from error messages', async () => {
      const { provider } = setup(() => ({
        stderr: 'Error: 401 Unauthorized for Bearer abcdefghijklmnop0123\n',
        exitCode: 1,
      }));
      const response = await run(provider);
      expect(response.error?.message).not.toContain('abcdefghijklmnop0123');
      expect(response.error?.code).toBe('AUTHENTICATION_FAILED');
    });
  });
});

describe('ClaudeCodeProvider.checkHealth', () => {
  const HELP = `Usage: claude [options]\n  --print\n  --output-format <format>\n  --verbose\n  --permission-prompts <target>\n  --permission-mode <mode>\n  --strict-mcp-config\n  --no-chrome\n  --tools <tools...>\n  --allowedTools, --allowed-tools <tools...>\n  --model <model>\n  --effort <level>\n  -r, --resume [value]\n  --json-schema <schema>\n`;
  const AUTH = JSON.stringify({
    loggedIn: true,
    authMethod: 'claude.ai',
    apiProvider: 'firstParty',
    email: 'person@example.com',
    orgName: "person@example.com's Organization",
  });

  function healthRunner(
    overrides: { help?: string; auth?: { stdout: string; exitCode: number } } = {},
  ) {
    return new FakeProcessRunner((req) => {
      const args = req.args.join(' ');
      if (args === '--version') return { stdout: '2.1.348 (Claude Code)\n' };
      if (args === '--help') return { stdout: overrides.help ?? HELP };
      if (args === 'auth status --json') return overrides.auth ?? { stdout: AUTH };
      throw new Error(`unexpected: ${args}`);
    });
  }

  it('reports an installed, compatible, signed-in CLI without leaking account details', async () => {
    const health = await new ClaudeCodeProvider({ processRunner: healthRunner() }).checkHealth();
    expect(health).toEqual({
      providerId: 'claude-code',
      installed: true,
      version: '2.1.348',
      authenticated: true,
      authMethod: 'claude.ai',
      available: true,
      problems: [],
    });
    expect(JSON.stringify(health)).not.toContain('example.com');
  });

  it('reports a missing executable', async () => {
    const runner = new FakeProcessRunner(() => ({ spawnError: true }));
    const health = await new ClaudeCodeProvider({ processRunner: runner }).checkHealth();
    expect(health).toMatchObject({ installed: false, available: false });
    expect(health.problems[0]).toContain('not found');
  });

  it('reports missing flags from an outdated CLI', async () => {
    const help = HELP.replace('--permission-prompts <target>\n', '');
    const health = await new ClaudeCodeProvider({
      processRunner: healthRunner({ help }),
    }).checkHealth();
    expect(health.available).toBe(false);
    expect(health.problems[0]).toContain('--permission-prompts');
  });

  it('reports a signed-out CLI', async () => {
    const runner = healthRunner({ auth: { stdout: '{"loggedIn":false}', exitCode: 1 } });
    const health = await new ClaudeCodeProvider({ processRunner: runner }).checkHealth();
    expect(health).toMatchObject({ authenticated: false, available: false });
    expect(health.problems).toContain('Not signed in. Run "claude auth login".');
  });

  it('treats unparseable auth status as unknown', async () => {
    const runner = healthRunner({ auth: { stdout: 'weird', exitCode: 0 } });
    const health = await new ClaudeCodeProvider({ processRunner: runner }).checkHealth();
    expect(health).toMatchObject({ authenticated: undefined, available: false });
  });
});
