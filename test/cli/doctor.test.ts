import { describe, expect, it } from 'vitest';

import { createProgram } from '../../src/cli/program.js';
import { parseConfig } from '../../src/config/config.js';
import { createContainer } from '../../src/container.js';
import type { ProcessRequest } from '../../src/infrastructure/process/process-runner.js';
import { FakeProcessRunner, type FakeProcess } from '../helpers/fake-process-runner.js';

const CLAUDE_HELP =
  '--print --output-format --verbose --permission-prompts --permission-mode --strict-mcp-config --no-chrome --tools --allowedTools --model --effort --resume --json-schema';
const CODEX_HELP = '--sandbox --cd --json --model --config --output-schema --skip-git-repo-check';

function cliResponder(codexLoggedIn: boolean) {
  return (req: ProcessRequest): FakeProcess => {
    const args = req.args.join(' ');
    if (req.command === 'claude') {
      if (args === '--version') return { stdout: '2.1.348 (Claude Code)' };
      if (args === '--help') return { stdout: CLAUDE_HELP };
      return {
        stdout: JSON.stringify({
          loggedIn: true,
          authMethod: 'claude.ai',
          email: 'me@example.com',
        }),
      };
    }
    if (args === '--version') return { stdout: 'codex-cli 0.177.4' };
    if (args.endsWith('--help')) return { stdout: CODEX_HELP };
    return codexLoggedIn
      ? { stdout: 'Logged in using ChatGPT' }
      : { stdout: 'Not logged in', exitCode: 1 };
  };
}

function setup(codexLoggedIn: boolean, config: Parameters<typeof parseConfig>[0] = {}) {
  const out: string[] = [];
  const runner = new FakeProcessRunner(cliResponder(codexLoggedIn));
  const program = createProgram({
    version: '0.0.0-test',
    io: { out: (t) => out.push(t), err: () => undefined },
    createContainer: () =>
      Promise.resolve(createContainer(parseConfig(config), { processRunner: runner })),
  }).exitOverride();
  return { program, out, runner };
}

describe('harness doctor', () => {
  it('reports both providers as available', async () => {
    const { program, out } = setup(true);
    await program.parseAsync(['doctor', '--no-project'], { from: 'user' });
    const text = out.join('');
    expect(text).toMatch(/OK {3}claude-code +v2\.1\.348 +auth: claude\.ai/);
    expect(text).toMatch(/OK {3}codex +v0\.177\.4 +auth: chatgpt/);
    expect(text).not.toContain('example.com');
  });

  it('shows each provider’s model and warns about a missing one', async () => {
    const { program, out } = setup(true, { providers: { 'claude-code': { model: 'sonnet' } } });
    await program.parseAsync(['doctor', '--no-project'], { from: 'user' });
    const text = out.join('');
    expect(text).toMatch(
      /Models {2}claude-code sonnet · codex \(CLI default\) {3}\[.*config\.json\]/,
    );
    expect(text).toMatch(/! codex has no model set .*set providers\.codex\.model/);
    expect(text).not.toMatch(/! claude-code has no model/);
  });

  it('fails and lists problems when a provider is unavailable', async () => {
    const { program, out } = setup(false);
    await expect(
      program.parseAsync(['doctor', '--no-project'], { from: 'user' }),
    ).rejects.toMatchObject({
      code: 'PROVIDERS_UNAVAILABLE',
    });
    expect(out.join('')).toContain('FAIL codex');
    expect(out.join('')).toContain('Run "codex login"');
  });

  it('supports --json and --provider, and never runs a prompt', async () => {
    const { program, out, runner } = setup(true);
    await program.parseAsync(['doctor', '--json', '--no-project', '--provider', 'claude-code'], {
      from: 'user',
    });
    const { providers: results } = JSON.parse(out.join('')) as {
      providers: { providerId: string; available: boolean }[];
    };
    expect(results).toEqual([
      expect.objectContaining({ providerId: 'claude-code', available: true }),
    ]);
    expect(runner.requests.every((r) => r.input === undefined)).toBe(true);
    expect(runner.requests.every((r) => r.command === 'claude')).toBe(true);
  });

  it('rejects unknown providers', async () => {
    const { program } = setup(true);
    await expect(
      program.parseAsync(['doctor', '--provider', 'nope'], { from: 'user' }),
    ).rejects.toMatchObject({ code: 'PROVIDER_NOT_FOUND' });
  });
});
