import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

import { branchHash } from '../../src/workspace/branch-name.js';
import { useGitSandbox } from '../workspace/git-repo.js';
import { REQUEST_CHANGES } from '../workflows/feature/fixtures.js';
import {
  agents,
  BUGGY,
  cli,
  GOOD,
  makeProject,
  REVISE,
  SOUND,
  taskIdFrom,
  useHarnessHomes,
  writeGreet,
} from './harness.js';

const { createRepo } = useGitSandbox();
const harnessHome = useHarnessHomes();
const project = (options?: Parameters<typeof makeProject>[1]) => makeProject(createRepo, options);

describe('harness quick', () => {
  it('works on a task branch in the checkout by default, so it can be checked out at once', async () => {
    const repo = await project({ validation: false });
    const a = agents({ implement: writeGreet(GOOD) });
    const home = harnessHome();
    const { run } = cli(home, repo.root, a.providers);
    const result = await run(['quick', 'Greet people by name']);
    expect(result.code).toBe(0);
    const taskId = taskIdFrom(result.out);
    expect(a.calls[0]?.request.workingDirectory).toBe(repo.root);
    // The task branch is checked out in the user's repository, committed and clean.
    // Named for the work: type, a few words of the request, a hash of the task id.
    const branch = `chore/greet-people-name-${branchHash(taskId)}`;
    expect(await repo.sh(['branch', '--show-current'])).toBe(branch);
    expect(await repo.sh(['status', '--porcelain'])).toBe('');
    expect(await repo.read('src/greet.mjs')).toBe(GOOD);
    expect(await repo.sh(['worktree', 'list', '--porcelain'])).not.toContain('worktrees/');
    // Switching away and back works: no worktree holds the branch.
    const git = (...args: string[]) =>
      execFileSync('git', ['-C', repo.root, ...args], { stdio: 'pipe' });
    git('switch', 'main');
    git('switch', branch);

    const nextAgent = agents({ implement: writeGreet(BUGGY) });
    const next = await cli(home, repo.root, nextAgent.providers).run(['quick', 'Another change']);
    expect(next.code).toBe(0);
    expect(nextAgent.calls[0]?.request.workingDirectory).toBe(repo.root);
    expect(await repo.sh(['worktree', 'list', '--porcelain'])).not.toContain('worktrees/');
  });

  it('preserves local edits and refuses to start when the checkout has uncommitted changes', async () => {
    const repo = await project({ validation: false });
    await repo.write('notes.txt', 'my own work\n');
    const a = agents({ implement: writeGreet(GOOD) });
    const result = await cli(harnessHome(), repo.root, a.providers).run(['quick', 'Greet by name']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/Cannot start in the project checkout: .* has uncommitted changes/);
    expect(a.calls).toHaveLength(0);
    expect(await repo.sh(['worktree', 'list', '--porcelain'])).not.toContain('worktrees/');
    expect(await repo.sh(['branch', '--show-current'])).toBe('main');
    expect(await repo.sh(['status', '--porcelain'])).toBe('?? notes.txt');
  });

  it('reports the diff and status of a completed task in the project checkout', async () => {
    const repo = await project({ validation: false });
    const a = agents({ implement: writeGreet(GOOD) });
    const home = harnessHome();
    const { run } = cli(home, repo.root, a.providers);

    const result = await run(['quick', 'Greet people by name']);
    expect(result.code).toBe(0);
    expect(result.out).toMatch(/✓ quick succeeded: task greet-people-by-name-/);
    expect(result.out).toMatch(/Validation {3}not run/);
    expect(result.err).toMatch(/implementer codex \(CLI default model\), 45m/);
    expect(a.roles()).toEqual(['implementer:codex']);
    expect(a.calls[0]?.request.mode).toBe('write');
    expect(await repo.read('src/greet.mjs')).toBe(GOOD);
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
    expect(first.err).toMatch(/implementer claude-code \(CLI default model\), 2m {2}\[project\]/);

    execFileSync('git', ['-C', repo.root, 'switch', 'main'], { stdio: 'pipe' });
    const viaFlag = agents({});
    const second = await cli(home, repo.root, viaFlag.providers).run([
      'quick',
      'Task two',
      '--provider',
      'codex',
      '--model',
      'gpt-x',
      '--effort',
      'high',
      '--timeout',
      '90s',
    ]);
    expect(second.code).toBe(0);
    expect(viaFlag.roles()).toEqual(['implementer:codex']);
    expect(viaFlag.calls[0]?.request.model).toBe('gpt-x');
    expect(viaFlag.calls[0]?.request.effort).toBe('high');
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
    const effort = await run(['quick', 'x', '--effort', 'ultra']);
    expect(effort.err).toMatch(/Invalid option efforts\.implementer/);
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
      /✗ fix failed: task \S+\n {2}\[STEP_LIMIT_EXCEEDED\] at decide: Required validation failed and corrections are off/,
    );
    expect(result.err).toMatch(/Fix it by hand in the worktree, or retry the task/);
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
      /Completed {2}plan, implement, validate, snapshot, review, review-decision, decide, final-check/,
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
    const a = agents({ reviews: [REQUEST_CHANGES] });
    const { run } = cli(harnessHome(), repo.root, a.providers, {
      interactive: true,
      answers: [true, false],
    });
    const result = await run(['feature', 'Greet by name']);
    expect(result.code).toBe(1);
    expect(result.err).toMatch(/\? Approve\?/);
    expect(result.err).toMatch(/APPROVAL_REJECTED/);
    // One call per agent step: the corrected round is not reviewed again.
    expect(a.roles()).toEqual([
      'planner:claude-code',
      'implementer:codex',
      'reviewer:claude-code',
      'corrector:codex',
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
    expect(reviewer?.request.workingDirectory).toBe(repo.root);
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
    const result = await run([
      'architect',
      'Design a greeting service',
      '--max-revisions',
      '1',
      '-o',
      output,
    ]);
    expect(result.code).toBe(0);
    expect(a.roles()).toEqual([
      'architect:claude-code',
      'critic:codex',
      'architect:claude-code',
      'critic:codex',
    ]);
    expect(a.calls.every((c) => c.request.mode === 'read-only')).toBe(true);
    expect(a.calls.every((c) => c.request.sessionId === undefined)).toBe(true);
    expect(a.calls[0]?.request.prompt).toContain(
      'Keep context non-empty and at most 4000 characters.',
    );
    expect(a.calls[0]?.request.prompt).toContain('up to 3 key decisions');
    expect(a.calls[2]?.request.prompt).toContain(
      'Keep context non-empty and at most 4000 characters.',
    );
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

  it('reports remaining concerns after one critique by default', async () => {
    const repo = await project({ validation: false });
    const a = agents({ critiques: [REVISE] });
    const result = await cli(harnessHome(), repo.root, a.providers).run(['architect', 'Design it']);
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
    expect(report.project.roles['feature']).toEqual({
      planner: 'claude-code',
      implementer: 'codex',
      reviewer: 'codex',
      corrector: 'codex',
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
