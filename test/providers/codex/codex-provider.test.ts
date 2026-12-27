import { existsSync, readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import type { AgentExecutionEvent } from '../../../src/core/agent/events.js';
import { executeAgent } from '../../../src/core/agent/execute.js';
import { CodexProvider } from '../../../src/providers/codex/codex-provider.js';
import { FakeProcessRunner, fixture, type FakeHandler } from '../../helpers/fake-process-runner.js';

const cwd = process.cwd();
const THREAD = '22222222-2222-4222-8222-222222222222';

function setup(handler: FakeHandler, options: { skipGitRepoCheck?: boolean } = {}) {
  const runner = new FakeProcessRunner(handler);
  return { runner, provider: new CodexProvider({ processRunner: runner, ...options }) };
}

const run = (
  provider: CodexProvider,
  input: Partial<Parameters<typeof executeAgent>[1]> = {},
  events?: AgentExecutionEvent[],
) =>
  executeAgent(
    provider,
    { prompt: 'Read a.txt', workingDirectory: cwd, ...input },
    events ? { onEvent: (e) => events.push(e) } : {},
  );

const schemaPathOf = (args: readonly string[]) => args[args.indexOf('--output-schema') + 1]!;

describe('CodexProvider.run', () => {
  it('runs codex exec in the working directory with the prompt on stdin', async () => {
    const { runner, provider } = setup(() => ({ stdout: fixture('codex/resume.jsonl') }));
    const response = await run(provider);
    expect(runner.last).toMatchObject({ command: 'codex', cwd, input: 'Read a.txt' });
    expect(runner.last.args.at(-1)).toBe('-');
    expect(response).toMatchObject({ status: 'succeeded', output: 'hello', sessionId: THREAD });
  });

  it('writes the JSON schema to a private temp file and removes it afterwards', async () => {
    let seenSchema: unknown;
    let schemaPath = '';
    const { provider } = setup((req) => ({
      stdout: fixture('codex/success-structured.jsonl'),
      stderr: fixture('codex/success-stderr.txt'),
      during: () => {
        schemaPath = schemaPathOf(req.args);
        seenSchema = JSON.parse(readFileSync(schemaPath, 'utf8'));
      },
    }));
    const response = await run(provider, { outputSchema: z.object({ answer: z.string() }) });

    expect(seenSchema).toMatchObject({ type: 'object', required: ['answer'] });
    expect(existsSync(schemaPath)).toBe(false);
    expect(response).toMatchObject({
      status: 'succeeded',
      output: '{"answer":"hello"}',
      structuredOutput: { answer: 'hello' },
      usage: { inputTokens: 61925, outputTokens: 248, cacheReadInputTokens: 49323 },
    });
  });

  it('removes the schema file even when the run fails', async () => {
    let schemaPath = '';
    const { provider } = setup((req) => {
      schemaPath = schemaPathOf(req.args);
      return { spawnError: true };
    });
    await run(provider, { outputSchema: z.object({ a: z.string() }) });
    expect(existsSync(schemaPath)).toBe(false);
  });

  it('fails with INVALID_OUTPUT when the final answer is not JSON', async () => {
    const { provider } = setup(() => ({ stdout: fixture('codex/resume.jsonl') }));
    const response = await run(provider, { outputSchema: z.object({ a: z.string() }) });
    expect(response.error).toMatchObject({ code: 'INVALID_OUTPUT' });
  });

  it('emits session, text, tool-call, diagnostic and usage events', async () => {
    const events: AgentExecutionEvent[] = [];
    const { provider } = setup(() => ({
      stdout: fixture('codex/success-structured.jsonl'),
      stderr: fixture('codex/success-stderr.txt'),
    }));
    await run(provider, {}, events);
    const types = events.map((e) => e.type);
    expect(types[0]).toBe('started');
    expect(types[1]).toBe('session');
    expect(events.filter((e) => e.type === 'tool-call')).toHaveLength(2);
    expect(events).toContainEqual(
      expect.objectContaining({
        type: 'tool-call',
        toolName: 'command_execution',
        input: { command: "/bin/zsh -lc 'cat a.txt'" },
      }),
    );
    const levels = events.flatMap((e) => (e.type === 'diagnostic' ? [e.level] : []));
    expect(levels).toEqual(['warn', 'warn']);
    expect(types).toContain('usage');
    expect(types.at(-1)).toBe('completed');
  });

  it('reports repeated approval failures as one actionable warning', async () => {
    const events: AgentExecutionEvent[] = [];
    const rejection = [
      'ERROR codex_app_server::bespoke_event_handling: client approval request failed',
      String.raw`ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(\"approval request failed\")" }`,
    ].join('\n');
    const { provider } = setup(() => ({
      stdout: fixture('codex/success-structured.jsonl'),
      stderr: [rejection, rejection, 'WARN other diagnostic'].join('\n'),
    }));
    await run(provider, {}, events);
    expect(events.flatMap((event) => (event.type === 'diagnostic' ? [event.message] : []))).toEqual(
      [
        'Codex blocked a command that needed approval. Run browser or local server checks as approved project validation commands.',
        'WARN other diagnostic',
      ],
    );
  });

  it('sums usage over turns and falls back to the last agent message', async () => {
    const events: AgentExecutionEvent[] = [];
    const { provider } = setup(() => ({ stdout: fixture('codex/two-turns.jsonl') }));
    const response = await run(provider, {}, events);
    expect(response).toMatchObject({
      output: 'last message without phase',
      usage: { inputTokens: 150, outputTokens: 15, cacheReadInputTokens: 40 },
    });
    expect(events).toContainEqual(
      expect.objectContaining({ type: 'tool-call', toolName: 'file_change' }),
    );
  });

  it('resumes with resume <id> and keeps the thread id', async () => {
    const { runner, provider } = setup(() => ({ stdout: fixture('codex/resume.jsonl') }));
    const response = await run(provider, { sessionId: THREAD, mode: 'write' });
    expect(runner.last.args).toEqual(
      expect.arrayContaining(['--sandbox', 'workspace-write', 'resume', THREAD]),
    );
    expect(runner.last.args.indexOf('--sandbox')).toBeLessThan(runner.last.args.indexOf('resume'));
    expect(response.sessionId).toBe(THREAD);
  });

  describe('failures', () => {
    it.each([
      ['codex/invalid-model.jsonl', 'MODEL_UNAVAILABLE', false],
      ['codex/usage-limit.jsonl', 'RATE_LIMITED', true],
      ['codex/unauthorized.jsonl', 'AUTHENTICATION_FAILED', false],
    ])('%s → %s', async (file, code, retryable) => {
      const { provider } = setup(() => ({ stdout: fixture(file), exitCode: 1 }));
      const response = await run(provider);
      expect(response).toMatchObject({ status: 'failed', exitCode: 1, error: { code, retryable } });
    });

    it('unwraps JSON-encoded API errors into readable messages', async () => {
      const body = JSON.stringify({
        type: 'error',
        error: { message: 'Invalid schema for response_format x', code: 'invalid_json_schema' },
        status: 400,
      });
      const { provider } = setup(() => ({
        stdout: [
          JSON.stringify({ type: 'thread.started', thread_id: THREAD }),
          JSON.stringify({ type: 'error', message: body }),
          JSON.stringify({ type: 'turn.failed', error: { message: body } }),
        ].join('\n'),
        exitCode: 1,
      }));
      expect((await run(provider)).error).toMatchObject({
        code: 'INVALID_REQUEST',
        message: 'Invalid schema for response_format x (invalid_json_schema, HTTP 400)',
      });
    });

    it('maps an unknown thread to SESSION_UNAVAILABLE', async () => {
      const { provider } = setup(() => ({
        stderr:
          'Error: thread/resume: thread/resume failed: no rollout found for thread id 0000 (code -32600)\n',
        exitCode: 1,
      }));
      expect((await run(provider, { sessionId: '0000' })).error?.code).toBe('SESSION_UNAVAILABLE');
    });

    it('explains the git repository / trusted directory requirement', async () => {
      const { provider } = setup(() => ({
        stderr: 'Not inside a trusted directory and --skip-git-repo-check was not specified.\n',
        exitCode: 1,
      }));
      const response = await run(provider);
      expect(response.error).toMatchObject({
        code: 'PROVIDER_FAILURE',
        details: { reason: 'untrusted-directory' },
      });
      expect(response.error?.message).toContain('skipGitRepoCheck');
    });

    it('passes --skip-git-repo-check only when configured', async () => {
      const off = setup(() => ({ stdout: fixture('codex/resume.jsonl') }));
      await run(off.provider);
      expect(off.runner.last.args).not.toContain('--skip-git-repo-check');
      const on = setup(() => ({ stdout: fixture('codex/resume.jsonl') }), {
        skipGitRepoCheck: true,
      });
      await run(on.provider);
      expect(on.runner.last.args).toContain('--skip-git-repo-check');
    });

    it('treats a turn.failed as failure even with exit code 0', async () => {
      const { provider } = setup(() => ({ stdout: fixture('codex/usage-limit.jsonl') }));
      expect((await run(provider)).status).toBe('failed');
    });

    it('reports INVALID_RESPONSE when exit 0 produced no events', async () => {
      const { provider } = setup(() => ({ stdout: 'not json at all\n' }));
      expect((await run(provider)).error).toMatchObject({
        code: 'INVALID_RESPONSE',
        message: 'Codex exited without emitting any turn events',
      });
    });

    it('reports a missing CLI as PROVIDER_UNAVAILABLE', async () => {
      const { provider } = setup(() => ({ spawnError: true }));
      expect((await run(provider)).error?.code).toBe('PROVIDER_UNAVAILABLE');
    });
  });

  it('reports timeouts and cancellation', async () => {
    const { provider } = setup(() => ({ delayMs: 5_000 }));
    expect((await run(provider, { timeoutMs: 20 })).status).toBe('timed-out');
    const controller = new AbortController();
    const pending = run(provider, { signal: controller.signal });
    controller.abort();
    expect((await pending).status).toBe('canceled');
  });
});

describe('CodexProvider.checkHealth', () => {
  const EXEC_HELP =
    '  -s, --sandbox <SANDBOX_MODE>\n  -C, --cd <DIR>\n      --json\n  -m, --model <MODEL>\n  -c, --config <key=value>\n      --output-schema <FILE>\n      --skip-git-repo-check\n';
  const RESUME_HELP =
    '      --json\n  -m, --model <MODEL>\n  -c, --config <key=value>\n      --output-schema <FILE>\n      --skip-git-repo-check\n';

  function healthRunner(
    login: { stdout?: string; stderr?: string; exitCode?: number },
    execHelp = EXEC_HELP,
  ) {
    return new FakeProcessRunner((req) => {
      const args = req.args.join(' ');
      if (args === '--version') return { stdout: 'codex-cli 0.177.4\n' };
      if (args === 'exec --help') return { stdout: execHelp };
      if (args === 'exec resume --help') return { stdout: RESUME_HELP };
      if (args === 'login status') return login;
      throw new Error(`unexpected: ${args}`);
    });
  }

  it('reports a ChatGPT login', async () => {
    const health = await new CodexProvider({
      processRunner: healthRunner({ stdout: 'Logged in using ChatGPT\n' }),
    }).checkHealth();
    expect(health).toEqual({
      providerId: 'codex',
      installed: true,
      version: '0.177.4',
      authenticated: true,
      authMethod: 'chatgpt',
      available: true,
      problems: [],
    });
  });

  it('reports an API key login without echoing the key', async () => {
    const health = await new CodexProvider({
      processRunner: healthRunner({ stderr: 'Logged in using an API key - sk-proj-***ABCD\n' }),
    }).checkHealth();
    expect(health.authMethod).toBe('api-key');
    expect(JSON.stringify(health)).not.toContain('ABCD');
  });

  it('reports a signed-out CLI', async () => {
    const health = await new CodexProvider({
      processRunner: healthRunner({ stdout: 'Not logged in\n', exitCode: 1 }),
    }).checkHealth();
    expect(health).toMatchObject({ authenticated: false, available: false });
    expect(health.problems).toContain('Not logged in. Run "codex login".');
  });

  it('reports missing exec flags', async () => {
    const health = await new CodexProvider({
      processRunner: healthRunner({ stdout: 'Logged in using ChatGPT' }, '  --json\n'),
    }).checkHealth();
    expect(health.available).toBe(false);
    expect(health.problems[0]).toMatch(/"codex exec" lacks required flags \(--sandbox, --cd/);
  });

  it('reports a missing executable', async () => {
    const health = await new CodexProvider({
      processRunner: new FakeProcessRunner(() => ({ spawnError: true })),
    }).checkHealth();
    expect(health).toMatchObject({ installed: false, available: false, authenticated: undefined });
  });
});
