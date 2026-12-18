import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CommanderError } from 'commander';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createProgram } from '../../src/cli/program.js';
import { CliExit, type CliIO } from '../../src/cli/shared.js';
import { parseConfig, type HarnessConfigInput } from '../../src/config/config.js';
import { createContainer, type Container } from '../../src/container.js';
import { HarnessError } from '../../src/core/errors.js';
import type { AgentRequest } from '../../src/core/agent/request.js';
import type { Logger } from '../../src/core/logger.js';
import { MockAgentProvider, type MockReply } from '../../src/providers/mock/mock-provider.js';
import type { ArchitectureProposal, Critique } from '../../src/workflows/architect/schemas.js';
import type { Review } from '../../src/workflows/feature/schemas.js';
import { useGitSandbox } from '../workspace/git-repo.js';
import { APPROVE, PLAN, REQUEST_CHANGES } from '../workflows/feature/fixtures.js';

const { createRepo } = useGitSandbox();

let homes = '';
beforeAll(async () => {
  homes = await mkdtemp(path.join(os.tmpdir(), 'harness-cli-'));
});
afterAll(async () => {
  await rm(homes, { recursive: true, force: true });
});

const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

const GOOD = 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n';
const BUGGY = 'export function greet(name) {\n  return `Hello ${name}`;\n}\n';
const TEST_SCRIPT = `
import { greet } from './src/greet.mjs';
const got = greet('Ada');
if (got !== 'Hello, Ada!') {
  console.error("AssertionError: expected 'Hello, Ada!' but got " + JSON.stringify(got));
  process.exit(1);
}
console.log('1 passed');
`;

type Edit = (dir: string) => Promise<void>;
const writeGreet =
  (content: string): Edit =>
  (dir) =>
    writeFile(path.join(dir, 'src', 'greet.mjs'), content);

const PROPOSAL: ArchitectureProposal = {
  title: 'Greeting service v1',
  summary: 'Extract greeting into a module.',
  context: 'src/greet.mjs holds the logic.',
  decisions: [
    {
      id: 'DEC-1',
      title: 'Module boundary',
      decision: 'Keep greet() in src/greet.mjs.',
      rationale: 'Small surface.',
      alternatives: ['A class'],
    },
  ],
  components: [{ name: 'greet', responsibility: 'Formats greetings', paths: ['src/greet.mjs'] }],
  risks: [],
  steps: ['Add tests', 'Refactor'],
  openQuestions: [],
};
const REVISED: ArchitectureProposal = {
  ...PROPOSAL,
  title: 'Greeting service v2',
  summary: 'Revised: adds input validation.',
};
const REVISE: Critique = {
  verdict: 'revise',
  summary: 'Missing input validation.',
  concerns: [
    { severity: 'major', topic: 'Input', description: 'Empty names', suggestion: 'Validate' },
  ],
};
const SOUND: Critique = { verdict: 'sound', summary: 'Fine now.', concerns: [] };

interface Script {
  implement?: Edit;
  corrections?: Edit[];
  reviews?: Review[];
  proposals?: ArchitectureProposal[];
  critiques?: Critique[];
  /** Simulated latency of the implementer (honours cancellation). */
  implementDelayMs?: number;
}

/** Mock providers registered under the real ids; they act by the role named in the prompt. */
function agents(script: Script) {
  const reviews = [...(script.reviews ?? [APPROVE])];
  const corrections = [...(script.corrections ?? [])];
  const proposals = [...(script.proposals ?? [PROPOSAL, REVISED])];
  const critiques = [...(script.critiques ?? [SOUND])];
  const calls: { provider: string; role: string; request: AgentRequest }[] = [];
  const handler =
    (provider: string) =>
    async (request: AgentRequest): Promise<MockReply> => {
      const role = /^Role: (\w+)\./m.exec(request.prompt)?.[1] ?? 'unknown';
      calls.push({ provider, role, request });
      switch (role) {
        case 'planner':
          return { structuredOutput: PLAN };
        case 'implementer':
          await (script.implement ?? writeGreet(GOOD))(request.workingDirectory);
          return {
            output: 'Done.',
            ...(script.implementDelayMs !== undefined && { delayMs: script.implementDelayMs }),
          };
        case 'corrector':
          await (corrections.shift() ?? (() => Promise.resolve()))(request.workingDirectory);
          return { output: 'Fixed.' };
        case 'reviewer':
          return { structuredOutput: reviews.shift() ?? APPROVE };
        case 'architect':
          return { structuredOutput: proposals.shift() ?? REVISED };
        case 'critic':
          return { structuredOutput: critiques.shift() ?? SOUND };
        default:
          return {
            error: {
              code: 'PROVIDER_FAILURE',
              message: `unexpected role ${role}`,
              retryable: false,
            },
          };
      }
    };
  return {
    providers: [
      new MockAgentProvider({ id: 'claude-code', replies: handler('claude-code') }),
      new MockAgentProvider({ id: 'codex', replies: handler('codex') }),
    ],
    calls,
    roles: () => calls.map((c) => `${c.role}:${c.provider}`),
  };
}

/** A repository with greet(), a test script and committed validation config. */
async function project(options: { validation?: boolean; workflows?: object } = {}) {
  const repo = await createRepo();
  await repo.write('src/greet.mjs', "export function greet() {\n  return 'hi';\n}\n");
  await repo.write('test.mjs', TEST_SCRIPT);
  await repo.write(
    '.harness/config.json',
    JSON.stringify({
      ...((options.validation ?? true) && {
        validation: {
          commands: [{ id: 'unit', kind: 'unit-test', run: [process.execPath, 'test.mjs'] }],
        },
      }),
      ...(options.workflows && { workflows: options.workflows }),
    }),
  );
  await repo.commitAll('project');
  return repo;
}

let homeCounter = 0;
/** One harness "installation": its own home (state, worktrees, trust). */
function harnessHome() {
  homeCounter += 1;
  const home = path.join(homes, `home-${String(homeCounter)}`);
  return home;
}

interface Cli {
  run: (args: string[]) => Promise<{ code: number; out: string; err: string }>;
  container: Container;
}

/** A CLI "process": its own container (engine, stores) over a shared home. */
function cli(
  home: string,
  cwd: string,
  providers: readonly MockAgentProvider[],
  options: {
    interactive?: boolean;
    answers?: boolean[];
    config?: HarnessConfigInput;
    signal?: AbortSignal;
  } = {},
): Cli {
  const container = createContainer(parseConfig(options.config ?? {}), {
    harnessHome: home,
    providers,
    logger: silent,
  });
  const answers = [...(options.answers ?? [])];
  return {
    container,
    run: async (args) => {
      const out: string[] = [];
      const err: string[] = [];
      const io: CliIO = {
        out: (t) => out.push(t),
        err: (t) => err.push(t),
        interactive: options.interactive ?? false,
        confirm: (question) => {
          err.push(`? ${question}\n`);
          return Promise.resolve(answers.shift() ?? false);
        },
      };
      const program = createProgram({
        version: '0.0.0-test',
        io,
        cwd,
        createContainer: () => Promise.resolve(container),
        ...(options.signal && { signal: options.signal }),
      }).exitOverride();
      let code = 0;
      try {
        await program.parseAsync(args, { from: 'user' });
      } catch (error) {
        if (error instanceof CliExit) code = error.exitCode;
        else if (error instanceof CommanderError) code = error.exitCode;
        else if (error instanceof HarnessError) {
          err.push(`error [${error.code}]: ${error.message}\n`);
          code = 1;
        } else throw error;
      }
      if (process.env['CLI_DEBUG'])
        process.stderr.write(
          `\n$ ${args.join(' ')} -> ${String(code)}\n--out--\n${out.join('')}--err--\n${err.join('')}\n`,
        );
      return { code, out: out.join(''), err: err.join('') };
    },
  };
}

const taskIdFrom = (text: string): string => {
  const match = /task ([a-z0-9][a-z0-9._-]+)/.exec(text);
  if (!match?.[1]) throw new Error(`no task id in:\n${text}`);
  return match[1];
};

describe('harness quick', () => {
  it('makes one change on a task branch and leaves the checkout alone', async () => {
    const repo = await project({ validation: false });
    const a = agents({ implement: writeGreet(GOOD) });
    const home = harnessHome();
    const { run } = cli(home, repo.root, a.providers);

    const result = await run(['quick', 'Greet people by name']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/✓ quick succeeded: task greet-people-by-name-/);
    expect(result.out).toMatch(/Validation {3}not run/);
    expect(result.err).toMatch(/implementer codex, 45m/);
    expect(a.roles()).toEqual(['implementer:codex']);
    expect(a.calls[0]?.request.mode).toBe('write');
    // The user's checkout is untouched.
    expect(await repo.read('src/greet.mjs')).toContain("'hi'");
    expect(await repo.sh(['status', '--porcelain'])).toBe('');

    const taskId = taskIdFrom(result.out);
    const diff = await run(['diff', taskId]);
    expect(diff.code).toBe(0);
    expect(diff.out).toMatch(/1 file\(s\), \+2\/-2, 1 commit\(s\) ahead/);
    expect(diff.out).toContain('+  return `Hello, ${name}!`;');
    const stat = await run(['diff', taskId.slice(0, 20), '--stat']);
    expect(stat.out).not.toContain('Hello, ${name}');

    const status = await run(['status']);
    expect(status.out).toMatch(/Completed\n {2}greet-people-by-name-\S+ +quick +succeeded/);
    const json = await run(['status', '--json']);
    expect(JSON.parse(json.out)).toEqual([
      expect.objectContaining({
        taskId,
        workflow: 'quick',
        status: 'succeeded',
        activity: 'finished',
      }),
    ]);
  });

  it('takes settings from the project and lets flags override them', async () => {
    const repo = await project({
      validation: false,
      workflows: {
        quick: { agents: { implementer: 'claude-code' }, timeouts: { implementer: 120000 } },
      },
    });
    const home = harnessHome();
    const viaProject = agents({});
    const first = await cli(home, repo.root, viaProject.providers).run(['quick', 'Task one']);
    expect(first.code).toBe(0);
    expect(viaProject.roles()).toEqual(['implementer:claude-code']);
    expect(first.err).toMatch(/implementer claude-code, 2m {2}\[project\]/);

    const viaFlag = agents({});
    const second = await cli(home, repo.root, viaFlag.providers).run([
      'quick',
      'Task two',
      '--provider',
      'codex',
      '--model',
      'gpt-x',
      '--timeout',
      '90s',
    ]);
    expect(second.code).toBe(0);
    expect(viaFlag.roles()).toEqual(['implementer:codex']);
    expect(viaFlag.calls[0]?.request.model).toBe('gpt-x');
    expect(second.err).toMatch(/implementer codex \(gpt-x\), 1m30s {2}\[execution\]/);
  });

  it('explains invalid options before anything runs', async () => {
    const repo = await project({ validation: false });
    const a = agents({});
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const badRole = await run(['quick', 'x', '--agent', 'reviewer=codex']);
    expect(badRole.code).toBe(1);
    expect(badRole.err).toMatch(
      /INVALID_OPTION.*"reviewer" is not a role of quick \(roles: implementer\)/,
    );
    const unknown = await run(['quick', 'x', '--provider', 'gemini']);
    expect(unknown.err).toMatch(
      /Unknown provider "gemini" for implementer \(from execution settings\). Available: claude-code, codex/,
    );
    const duration = await run(['quick', 'x', '--timeout', 'soon']);
    expect(duration.err).toMatch(/--timeout: Invalid duration "soon"/);
    const model = await run(['quick', 'x', '--model', '--yolo']);
    expect(model.code).not.toBe(0);
    expect(a.calls).toHaveLength(0);
  });
});

describe('harness fix', () => {
  it('validates, corrects within the budget and succeeds', async () => {
    const repo = await project();
    const a = agents({ implement: writeGreet(BUGGY), corrections: [writeGreet(GOOD)] });
    // Interactive: the user is asked once to trust the repository's validation commands.
    const { run } = cli(harnessHome(), repo.root, a.providers, {
      interactive: true,
      answers: [true],
    });
    const result = await run(['fix', 'greet() must return Hello, <name>!']);
    expect(result.code).toBe(0);
    expect(result.err).toMatch(/not trusted yet:\n {2}unit: .*test\.mjs/);
    expect(result.err).toMatch(/✗ validate \d+ms: failed: unit\n/);
    expect(result.err).toMatch(/✓ validate \d+ms: passed \(1 command\(s\)\)\n/);
    expect(result.out).toMatch(/✓ fix succeeded/);
    expect(result.out).toMatch(/Validation {3}passed \(unit\)/);
    expect(result.out).toMatch(/Corrections {2}1/);
    expect(a.roles()).toEqual(['implementer:codex', 'corrector:codex']);
  });

  it('fails with a useful message when the correction budget is used up', async () => {
    const repo = await project();
    const a = agents({ implement: writeGreet(BUGGY) });
    const { run } = cli(harnessHome(), repo.root, a.providers, {
      interactive: true,
      answers: [true],
    });
    const result = await run([
      'fix',
      'greet() must return Hello, <name>!',
      '--max-corrections',
      '0',
    ]);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(
      /✗ fix failed: task \S+\n {2}\[STEP_LIMIT_EXCEEDED\] at prepare-correction: Required validation failed/,
    );
    expect(result.err).toMatch(/Raise it with --max-corrections/);
    expect(result.err).toMatch(/The worktree is kept for inspection/);
    expect(a.roles()).toEqual(['implementer:codex']);
  });

  it('refuses untrusted validation commands without a terminal, and starts nothing', async () => {
    const repo = await project();
    const a = agents({});
    const home = harnessHome();
    const { run } = cli(home, repo.root, a.providers);
    const result = await run(['fix', 'anything']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/harness doctor --trust-validation/);
    expect(result.err).toMatch(/VALIDATION_NOT_AUTHORIZED/);
    expect(a.calls).toHaveLength(0);
    expect((await run(['status'])).out).toMatch(/No tasks yet/);

    // doctor shows the commands and, when asked, trusts them; then fix runs without a prompt.
    const doctor = await run(['doctor', '--trust-validation']);
    expect(doctor.out).toMatch(/Validation {3}trusted from HEAD:\.harness\/config\.json\n {4}unit/);
    expect((await run(['fix', 'greet by name'])).code).toBe(0);
  });

  it('requires validation: it cannot be turned off for fix', async () => {
    const repo = await project({ workflows: { fix: { validation: { run: false } } } });
    const { run } = cli(harnessHome(), repo.root, agents({}).providers);
    const result = await run(['fix', 'x']);
    expect(result.err).toMatch(/Validation is required for "fix"/);
  });
});

describe('harness feature, status, resume and cancel', () => {
  it('pauses for approval without a terminal and finishes on resume --approve', async () => {
    const repo = await project();
    const home = harnessHome();
    const first = agents({});
    // The user trusted the validation commands earlier (stored in the shared home).
    expect(
      (await cli(home, repo.root, first.providers).run(['doctor', '--trust-validation'])).code,
    ).toBe(0);
    const paused = await cli(home, repo.root, first.providers).run(['feature', 'Greet by name']);
    expect(paused.code).toBe(3);
    const taskId = taskIdFrom(paused.err);
    expect(paused.err).toMatch(/⏸ feature is waiting for your approval/);
    expect(paused.err).toContain(`harness resume ${taskId} --approve`);
    expect(first.roles()).toEqual([
      'planner:claude-code',
      'implementer:codex',
      'reviewer:claude-code',
    ]);

    const status = await cli(home, repo.root, first.providers).run(['status']);
    expect(status.out).toMatch(
      new RegExp(`Active\\n {2}${taskId} +feature +waiting for approval at final-approval`),
    );
    const detail = await cli(home, repo.root, first.providers).run(['status', taskId]);
    expect(detail.out).toMatch(
      /Completed {2}plan, implement, validate, snapshot, review, review-decision, final-check/,
    );

    // Another "process" resumes it; nothing that completed runs again.
    const second = agents({});
    const resumed = await cli(home, repo.root, second.providers).run([
      'resume',
      taskId,
      '--approve',
    ]);
    expect(resumed.code).toBe(0);
    expect(resumed.err).toMatch(/Approved with --approve/);
    expect(resumed.out).toMatch(/✓ feature succeeded/);
    expect(resumed.out).toMatch(/Approved by {2}cli:--approve/);
    expect(second.calls).toHaveLength(0);
  });

  it('asks at the terminal when there is one', async () => {
    const repo = await project();
    const a = agents({ reviews: [REQUEST_CHANGES, APPROVE] });
    const { run } = cli(harnessHome(), repo.root, a.providers, {
      interactive: true,
      answers: [true, false],
    });
    const result = await run(['feature', 'Greet by name']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/\? Approve\?/);
    expect(result.err).toMatch(/APPROVAL_REJECTED/);
    expect(a.roles()).toEqual([
      'planner:claude-code',
      'implementer:codex',
      'reviewer:claude-code',
      'corrector:codex',
      'reviewer:claude-code',
    ]);
  });

  it('cancels a paused task and keeps its worktree', async () => {
    const repo = await project();
    const home = harnessHome();
    const a = agents({});
    await cli(home, repo.root, a.providers).run(['doctor', '--trust-validation']);
    const paused = await cli(home, repo.root, a.providers).run(['feature', 'Greet by name']);
    const taskId = taskIdFrom(paused.err);
    const canceled = await cli(home, repo.root, a.providers).run(['cancel', taskId]);
    expect(canceled.code).toBe(0);
    expect(canceled.out).toMatch(/Canceled .*The worktree is kept: /s);
    const status = await cli(home, repo.root, a.providers).run(['status', '--json']);
    expect(JSON.parse(status.out)).toEqual([
      expect.objectContaining({ taskId, status: 'canceled' }),
    ]);
    const again = await cli(home, repo.root, a.providers).run(['cancel', taskId]);
    expect(again.out).toMatch(/already finished \(canceled\)/);
    const resume = await cli(home, repo.root, a.providers).run(['resume', taskId]);
    expect(resume.err).toMatch(/NOT_RESUMABLE.*already finished \(canceled\)/);
    expect((await cli(home, repo.root, a.providers).run(['diff', taskId])).code).toBe(0);
  });

  it('cancels a task running in another process', async () => {
    const repo = await project({ validation: false });
    const home = harnessHome();
    const slow = agents({ implementDelayMs: 30_000 });
    const runner = cli(home, repo.root, slow.providers);
    const running = runner.run(['quick', 'Slow change', '--task-id', 'slow-one']);
    // Wait until the other process holds the task.
    const other = cli(home, repo.root, agents({}).providers);
    for (let i = 0; i < 100 && slow.calls.length === 0; i += 1)
      await new Promise((r) => setTimeout(r, 50));
    const status = await other.run(['status']);
    expect(status.out).toMatch(/Active\n {2}slow-one +quick +running at implement/);

    const canceled = await other.run(['cancel', 'slow-one', '--wait', '10s']);
    expect(canceled.out).toMatch(/Canceled slow-one/);
    const result = await running;
    expect(result.code).toBe(130);
    expect(result.err).toMatch(/■ quick canceled: task slow-one/);
  }, 20_000);
});

describe('harness review', () => {
  it('reviews uncommitted changes read-only', async () => {
    const repo = await project({ validation: false });
    await repo.write('src/greet.mjs', BUGGY);
    await repo.write('notes.txt', 'new file\n');
    const a = agents({ reviews: [{ ...REQUEST_CHANGES, criteria: [] }] });
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const result = await run(['review', 'focus on edge cases', '--fail-on-findings']);
    expect(result.code).toBe(1);
    expect(result.out).toMatch(/Review of 2 file\(s\)/);
    expect(result.out).toMatch(/Verdict: changes requested/);
    expect(result.out).toMatch(/\[major\] src\/greet\.mjs:1 {2}correctness/);
    expect(a.roles()).toEqual(['reviewer:claude-code']);
    const request = a.calls[0]?.request;
    expect(request?.mode).toBe('read-only');
    expect(request?.workingDirectory).toBe(repo.root);
    expect(request?.prompt).toContain('focus on edge cases');
    expect(request?.prompt).toContain('-  return');
    expect(request?.prompt).toContain('notes.txt');
    expect(request?.sessionId).toBeUndefined();
    // Untouched.
    expect(await repo.read('src/greet.mjs')).toBe(BUGGY);
  });

  it('says so when there is nothing to review', async () => {
    const repo = await project({ validation: false });
    const a = agents({});
    const result = await cli(harnessHome(), repo.root, a.providers).run(['review']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/No changes against \w+ to review/);
    expect(a.calls).toHaveLength(0);
  });

  it("reviews a task's branch", async () => {
    const repo = await project({ validation: false });
    const home = harnessHome();
    const a = agents({});
    const quick = await cli(home, repo.root, a.providers).run(['quick', 'Greet by name']);
    const taskId = taskIdFrom(quick.out);
    const review = await cli(home, repo.root, a.providers).run([
      'review',
      '--task',
      taskId,
      '--json',
    ]);
    expect(review.code).toBe(0);
    const json = JSON.parse(review.out) as {
      output: { review: { verdict: string }; changes: { summary: { filesChanged: number } } };
    };
    expect(json.output.review.verdict).toBe('approve');
    expect(json.output.changes.summary.filesChanged).toBe(1);
    const reviewer = a.calls.find((c) => c.role === 'reviewer');
    expect(reviewer?.request.workingDirectory).not.toBe(repo.root);
    expect(
      (
        await cli(home, repo.root, a.providers).run([
          'diff',
          taskIdFrom(
            JSON.stringify({ x: `task ${(JSON.parse(review.out) as { taskId: string }).taskId}` }),
          ),
        ])
      ).err,
    ).toMatch(/NOT_A_WORKSPACE_TASK/);
  });
});

describe('harness architect', () => {
  it('proposes, has it critiqued independently, revises, and writes no code', async () => {
    const repo = await project({ validation: false });
    const a = agents({ critiques: [REVISE, SOUND] });
    const output = path.join(repo.dir, 'proposal.md');
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const result = await run(['architect', 'Design a greeting service', '-o', output]);
    expect(result.code).toBe(0);
    expect(a.roles()).toEqual([
      'architect:claude-code',
      'critic:codex',
      'architect:claude-code',
      'critic:codex',
    ]);
    expect(a.calls.every((c) => c.request.mode === 'read-only')).toBe(true);
    expect(a.calls.every((c) => c.request.sessionId === undefined)).toBe(true);
    // The critic sees the proposal, the revising architect sees the critique.
    expect(a.calls[1]?.request.prompt).toContain('Greeting service v1');
    expect(a.calls[2]?.request.prompt).toContain('Missing input validation.');
    // The second critique is independent of the first.
    expect(a.calls[3]?.request.prompt).not.toContain('Missing input validation.');
    expect(result.out).toMatch(/^# Greeting service v2/);
    expect(result.out).toMatch(/Status: accepted after 1 revision\(s\)/);
    expect(result.err).toMatch(/No application code was modified/);
    expect(await readFile(output, 'utf8')).toBe(result.out);
    expect(await repo.sh(['status', '--porcelain'])).toBe('');
  });

  it('reports remaining concerns when revisions run out', async () => {
    const repo = await project({ validation: false });
    const a = agents({ critiques: [REVISE] });
    const result = await cli(harnessHome(), repo.root, a.providers).run([
      'architect',
      'Design it',
      '--max-revisions',
      '0',
    ]);
    expect(result.code).toBe(0);
    expect(a.roles()).toEqual(['architect:claude-code', 'critic:codex']);
    expect(result.err).toMatch(/1 blocker\/major concern\(s\) remain after 0 revision/);
  });
});

describe('harness init and doctor', () => {
  it('proposes .harness/config.json from detected commands and writes it only when approved', async () => {
    const repo = await createRepo();
    await repo.write(
      'package.json',
      JSON.stringify({ name: 'demo', scripts: { test: 'node --test', lint: 'eslint .' } }),
    );
    await repo.write('package-lock.json', '{}');
    await repo.commitAll('pkg');
    const home = harnessHome();
    const refused = await cli(home, repo.root, agents({}).providers).run(['init', '--no-memory']);
    expect(refused.code).toBe(1);
    expect(refused.err).toMatch(/\.harness\/config\.json\n.*"validation"/s);
    expect(refused.err).toMatch(/Nothing was written/);
    expect(existsSync(path.join(repo.root, '.harness', 'config.json'))).toBe(false);

    const accepted = await cli(home, repo.root, agents({}).providers, {
      interactive: true,
      answers: [true],
    }).run(['init', '--no-memory']);
    expect(accepted.code).toBe(0);
    expect(accepted.out).toMatch(/Wrote \.harness\/config\.json/);
    const config = JSON.parse(await repo.read('.harness/config.json')) as {
      validation: { commands: { id: string }[] };
    };
    expect(config.validation.commands.map((c) => c.id)).toEqual(expect.arrayContaining(['lint']));
    const again = await cli(home, repo.root, agents({}).providers).run(['init', '--no-memory']);
    expect(again.out).toMatch(/already exists/);
  });

  it('reports the project configuration and fails on a broken one', async () => {
    const repo = await project({ workflows: { feature: { agents: { reviewer: 'codex' } } } });
    const home = harnessHome();
    const ok = await cli(home, repo.root, agents({}).providers).run(['doctor', '--json']);
    expect(ok.code).toBe(0);
    const report = JSON.parse(ok.out) as {
      providers: unknown[];
      project: {
        repository: string;
        validation: { trusted: boolean };
        roles: Record<string, Record<string, string>>;
      };
    };
    expect(report.project.repository).toBe(repo.root);
    expect(report.project.validation.trusted).toBe(false);
    expect(report.project.roles['feature']).toMatchObject({
      reviewer: 'codex',
      planner: 'claude-code',
    });

    await repo.write(
      '.harness/config.json',
      JSON.stringify({ workflows: { feature: { agents: { reviewer: 'gemini' } } } }),
    );
    const broken = await cli(home, repo.root, agents({}).providers).run(['doctor']);
    expect(broken.code).toBe(1);
    expect(broken.out).toMatch(/FAIL feature\.reviewer uses unknown provider "gemini"/);
    await repo.write(
      '.harness/config.json',
      '{ "workflows": { "fix": { "maxCorrections": 99 } } }',
    );
    const invalid = await cli(home, repo.root, agents({}).providers).run(['doctor']);
    expect(invalid.out).toMatch(/FAIL Invalid .*config\.json/);
  });

  it('shows practical examples in --help', async () => {
    const repo = await project({ validation: false });
    const help = await cli(harnessHome(), repo.root, agents({}).providers).run(['--help']);
    expect(help.out).toMatch(/harness feature "Add CSV export"/);
    for (const command of [
      'init',
      'quick',
      'fix',
      'feature',
      'review',
      'architect',
      'status',
      'resume',
      'cancel',
      'diff',
      'doctor',
    ]) {
      expect(help.out).toContain(`  ${command}`);
    }
  });
});
