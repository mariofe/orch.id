import { describe, expect, it } from 'vitest';

import { useGitSandbox } from '../workspace/git-repo.js';
import {
  agents,
  BUGGY,
  cli,
  makeProject,
  taskIdFrom,
  useHarnessHomes,
  writeGreet,
} from './harness.js';

const { createRepo } = useGitSandbox();
const harnessHome = useHarnessHomes();
const project = (options?: Parameters<typeof makeProject>[1]) => makeProject(createRepo, options);
const rateLimited = {
  error: {
    code: 'RATE_LIMITED' as const,
    message: 'HTTP 429: usage limit reached',
    retryable: true,
  },
};

describe('harness route (dry run)', () => {
  it('explains the category, workflow, providers and models without running anything', async () => {
    const repo = await project({ workflows: { fix: { models: { implementer: 'gpt-test' } } } });
    const a = agents({});
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const { code, out } = await run(['route', 'Fix the crash when greet() gets no name']);
    expect(code).toBe(0);
    expect(out).toMatch(/Category {3}bug-fix {2}\(rules: highest rule score/);
    expect(out).toMatch(/Workflow {3}fix {2}\(implement → validate → correct/);
    expect(out).toMatch(/implementer {2}codex \(gpt-test\), 45m {3}preferred codex \[default\]/);
    expect(out).toMatch(/model gpt-test \[project\]/);
    expect(out).toMatch(/Validation unit from HEAD:\.harness\/config\.json/);
    expect(out).toMatch(/Dry run: nothing was executed\./);
    expect(a.calls).toHaveLength(0);
  });

  it('prints a machine-readable decision with --json', async () => {
    const repo = await project();
    const { run } = cli(harnessHome(), repo.root, agents({}).providers);
    const { code, out } = await run([
      'route',
      'Review the latest changes',
      '--json',
      '--max-cost',
      '3',
    ]);
    expect(code).toBe(0);
    const json = JSON.parse(out) as Record<string, unknown>;
    expect(json).toMatchObject({
      dryRun: true,
      category: 'code-review',
      categorySource: 'rules',
      workflow: 'review',
      budget: { effective: { maxCostUsd: 3 }, origins: { maxCostUsd: 'execution' } },
    });
    expect(JSON.stringify(json)).not.toMatch(/"prompt"/);
  });

  it('lists the rules, and can restrict the route to one workflow', async () => {
    const repo = await project({
      routing: { rules: [{ id: 'storybook', category: 'ui', keywords: ['storybook'] }] },
    });
    const { run } = cli(harnessHome(), repo.root, agents({}).providers);
    const rules = await run(['route', '--rules']);
    expect(rules.out).toMatch(/bug-fix +\+2 +bug-keywords \[builtin\]/);
    expect(rules.out).toMatch(/ui +\+1 +storybook \[project\]/);
    const fixed = await run(['route', 'Add a storybook story', '--workflow', 'fix']);
    expect(fixed.out).toMatch(/Category {3}(bug-fix|test-generation)/);
    expect(fixed.out).toMatch(/Workflow {3}fix/);
  });

  it('reports usage errors for unknown categories, workflows and providers', async () => {
    const repo = await project();
    const { run } = cli(harnessHome(), repo.root, agents({}).providers);
    const category = await run(['route', 'x', '--category', 'deploy']);
    expect(category.err).toMatch(/INVALID_OPTION.*"deploy" is not a category/);
    const workflow = await run(['route', 'x', '--workflow', 'deploy']);
    expect(workflow.code).not.toBe(0);
    expect(workflow.err).toMatch(/INVALID_OPTION/);
    const unknown = await run(['route', 'Rename it', '--provider', 'gemini']);
    expect(unknown.code).toBe(1);
    expect(unknown.err).toMatch(
      /Unknown provider "gemini" for implementer \(from execution settings\)/,
    );
  });

  it('shows when no provider is available, and refuses to run then', async () => {
    const repo = await project();
    const a = agents({ health: { codex: false, 'claude-code': false } });
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const dry = await run(['route', 'Rename greet to hello']);
    expect(dry.code).toBe(0);
    expect(dry.out).toMatch(
      /PROBLEM {4}No available provider for implementer: codex \(unavailable/,
    );
    const real = await run(['quick', 'Rename greet to hello']);
    expect(real.code).toBe(1);
    expect(real.err).toMatch(/error \[ROUTING_FAILED\]/);
    expect(a.calls).toHaveLength(0);
  });
});

describe('--dry-run on workflow commands', () => {
  it('shows the fix route and runs nothing', async () => {
    const repo = await project();
    const home = harnessHome();
    const a = agents({});
    const { run } = cli(home, repo.root, a.providers);
    const { code, out } = await run([
      'fix',
      'greet() lacks a comma',
      '--dry-run',
      '--max-attempts',
      '4',
    ]);
    expect(code).toBe(0);
    expect(out).toMatch(/Workflow {3}fix/);
    expect(out).toMatch(/agent attempts ≤ 4 \[execution\]/);
    expect(a.calls).toHaveLength(0);
    expect((await run(['status', '--json'])).out.trim()).toBe('[]');
  });
});

describe('harness run (automatic routing)', () => {
  it('routes a bug report to the fix workflow and runs it', async () => {
    const repo = await project();
    await repo.write('src/greet.mjs', BUGGY);
    await repo.commitAll('bug');
    const a = agents({});
    const { run } = cli(harnessHome(), repo.root, a.providers, {
      interactive: true,
      answers: [true],
    });
    const { code, err } = await run([
      'run',
      'greet() is broken: the comma is missing, which is a bug',
    ]);
    expect(code).toBe(0);
    expect(err).toMatch(/category {4}bug-fix \(rules\) → fix/);
    expect(a.roles()).toEqual(['implementer:codex']);
  });

  it('routes review requests to the read-only review workflow', async () => {
    const repo = await project();
    await repo.write('src/greet.mjs', BUGGY);
    await repo.commitAll('change');
    const a = agents({});
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const { code } = await run([
      'run',
      'Review the latest commit for problems',
      '--base',
      'HEAD~1',
    ]);
    expect(code).toBe(0);
    expect(a.roles()).toEqual(['reviewer:claude-code']);
    expect(a.calls[0]?.request.mode).toBe('read-only');
  });

  it('keeps --read-only requests away from write workflows, whatever the text says', async () => {
    const repo = await project();
    const a = agents({});
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const { code, err } = await run([
      'run',
      'Fix the bug in greet and rewrite the module',
      '--read-only',
      '--dry-run',
    ]);
    expect(code).toBe(0);
    expect(err + (await run(['route', 'Fix the bug', '--read-only'])).out).toMatch(
      /Workflow {3}(review|architect)/,
    );
    const forced = await run(['run', 'x', '--read-only', '--category', 'bug-fix']);
    expect(forced.code).toBe(1);
    expect(forced.err).toMatch(/runs the fix workflow, which is not allowed/);
  });

  it('uses an explicit --category', async () => {
    const repo = await project();
    const a = agents({});
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const { code } = await run(['run', 'Design the greeting module', '--category', 'architecture']);
    expect(code).toBe(0);
    expect(a.roles()).toEqual(['architect:claude-code', 'critic:codex']);
  });

  it('asks the classifier only when enabled, and never lets it widen the request', async () => {
    const repo = await project();
    const a = agents({
      classify: {
        structuredOutput: { category: 'bug-fix', confidence: 0.95, rationale: 'Mentions numbers.' },
      },
    });
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const vague =
      'Could you look into what happens with the greeting output for the demo next week, please';
    const off = await run(['route', vague]);
    expect(off.out).toMatch(/Classifier not used: off/);
    const on = await run(['route', vague, '--classify']);
    expect(on.out).toMatch(/Category {3}bug-fix {2}\(classifier/);
    const readOnly = await run(['route', vague, '--classify', '--read-only']);
    expect(readOnly.out).toMatch(/Classifier .*rejected.*not allowed here/);
    expect(a.calls.map((c) => c.request.mode)).toEqual(['read-only', 'read-only']);
  });
});

describe('fallbacks and budgets in real runs', () => {
  it('switches to the fallback provider when the preferred one is rate-limited, and remembers it', async () => {
    const repo = await project({ routing: { fallbacks: { default: ['claude-code'] } } });
    const home = harnessHome();
    const a = agents({ fail: { codex: rateLimited } });
    const { run } = cli(home, repo.root, a.providers);
    const first = await run(['quick', 'Rename greet to hello']);
    expect(first.code).toBe(0);
    expect(first.err).toMatch(/codex failed with RATE_LIMITED; falling back to claude-code/);
    expect(a.roles()).toEqual(['implementer:codex', 'implementer:claude-code']);
    // The cooldown is persisted, so the next route skips codex up front.
    const second = cli(home, repo.root, agents({}).providers);
    const route = await second.run(['route', 'Rename greet to hello']);
    expect(route.out).toMatch(/codex cooling-down: rate limited/);
    expect(route.out).toMatch(/implementer {2}claude-code/);
    const doctor = await second.run(['doctor']);
    expect(doctor.out).toMatch(/codex is rate-limited: routing skips it until/);
  });

  it('does not switch providers when --no-fallback is given', async () => {
    const repo = await project({ routing: { fallbacks: { default: ['claude-code'] } } });
    const loggedOut = {
      error: { code: 'AUTHENTICATION_FAILED' as const, message: 'not logged in', retryable: false },
    };
    const a = agents({ fail: { codex: loggedOut } });
    const { run } = cli(harnessHome(), repo.root, a.providers);
    const { code } = await run(['quick', 'Rename greet to hello', '--no-fallback']);
    expect(code).toBe(1);
    expect(a.roles().every((r) => r.endsWith(':codex'))).toBe(true);
  });

  it('stops a correction loop at --max-attempts and keeps the workspace', async () => {
    const repo = await project();
    await repo.write('src/greet.mjs', BUGGY);
    await repo.commitAll('bug');
    const a = agents({
      implement: writeGreet(BUGGY),
      corrections: [writeGreet(BUGGY), writeGreet(BUGGY)],
    });
    const home = harnessHome();
    const { run } = cli(home, repo.root, a.providers, { interactive: true, answers: [true] });
    const { code, err } = await run(['fix', 'greet() lacks a comma', '--max-attempts', '2']);
    expect(code).toBe(1);
    expect(err).toMatch(/Budget exhausted: 2 of 2 agent attempts used/);
    expect(err).toMatch(/used up its budget/);
    expect(a.roles()).toEqual(['implementer:codex', 'corrector:codex']);
    const status = await run(['status', taskIdFrom(err), '--json']);
    expect(JSON.parse(status.out)).toMatchObject({ status: 'failed' });
  });

  it('caps the budget at routing.limits, and a repository can only lower it', async () => {
    const repo = await project({ routing: { budget: { maxAgentAttempts: 50, maxCostUsd: 1 } } });
    const { run } = cli(harnessHome(), repo.root, agents({}).providers, {
      config: { routing: { budget: { maxAgentAttempts: 8 }, limits: { maxCostUsd: 5 } } },
    });
    const { out } = await run(['route', 'Rename it', '--max-cost', '20', '--json']);
    expect(JSON.parse(out)).toMatchObject({
      budget: { effective: { maxAgentAttempts: 8, maxCostUsd: 5 } },
    });
  });
});
