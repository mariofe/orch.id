import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { ExecaProcessRunner } from '../../src/infrastructure/process/execa-process-runner.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import {
  authorizeValidation,
  ValidationPlan,
  type ValidationPlan as Plan,
} from '../../src/validation/authorization.js';
import { loadProjectConfig } from '../../src/validation/project-config.js';
import { ValidationRunner } from '../../src/validation/runner.js';
import {
  formatValidationFeedback,
  runValidationCommands,
  validationReportOf,
} from '../../src/validation/workflow.js';
import { defineWorkflow } from '../../src/workflows/define.js';
import { stepsFor } from '../../src/workflows/steps.js';
import { useGitSandbox, type TestRepo } from '../workspace/git-repo.js';

const { createRepo, git } = useGitSandbox();

let logs = '';
beforeAll(async () => {
  logs = await mkdtemp(path.join(os.tmpdir(), 'harness-vlogs-'));
});
afterAll(async () => {
  await rm(logs, { recursive: true, force: true });
});

/** A fake "type checker": fails with tsc-style output if src/value.ts contains BAD. */
const CHECKER = `
import { readFileSync } from 'node:fs';
const source = readFileSync('src/value.ts', 'utf8');
for (let i = 0; i < 2000; i++) console.log('checking file ' + i);
if (source.includes('BAD')) {
  console.log("src/value.ts(1,14): error TS2322: Type 'string' is not assignable to type 'number'.");
  console.log('Found 1 error.');
  process.exit(2);
}
console.log('Found 0 errors.');
`;

async function projectRepo(): Promise<{ repo: TestRepo; base: string }> {
  const repo = await createRepo();
  await repo.write('check.mjs', CHECKER);
  await repo.write('src/value.ts', 'export const value: number = 1;\n');
  await repo.write(
    '.harness/config.json',
    JSON.stringify({
      validation: {
        commands: [
          { id: 'typecheck', kind: 'typecheck', run: [process.execPath, 'check.mjs'] },
          {
            id: 'unit',
            kind: 'unit-test',
            run: [process.execPath, '-e', 'console.log("1 passed")'],
          },
        ],
      },
    }),
  );
  const base = await repo.commitAll('project with validation config');
  return { repo, base };
}

const Input = z.object({ task: z.string() });
const step = stepsFor(Input);

function buildWorkflow(runner: ValidationRunner, plan: Plan) {
  const implement = step.agent({ id: 'implement', mode: 'write', prompt: (ctx) => ctx.input.task });
  const check = step.validation({
    id: 'check',
    onFailure: 'fix',
    maxVisits: 3,
    timeoutMs: 60_000,
    validate: runValidationCommands({ runner, plan }),
    next: 'done',
  });
  const fix = step.agent({
    id: 'fix',
    mode: 'write',
    prompt: (ctx) => {
      const report = validationReportOf(ctx.failure?.failure);
      return `Fix the validation errors.\n\n${report ? formatValidationFeedback(report) : 'no report'}`;
    },
    next: 'check',
  });
  const done = step.tool({ id: 'done', output: z.literal(true), run: () => true as const });
  return defineWorkflow({
    id: 'implement-validate-fix',
    input: Input,
    output: z.object({ passed: z.boolean() }),
    steps: [implement, check, fix, done],
    result: (ctx) => ({ passed: ctx.require(check).passed }),
  });
}

describe('workflow validation with real commands in a task worktree', () => {
  it('feeds filtered errors to a fix agent and passes only when the commands pass', async () => {
    const { repo, base } = await projectRepo();
    const runner = new ValidationRunner({
      processRunner: new ExecaProcessRunner(),
      logDirectory: logs,
    });

    // Authorize the repository's commands BEFORE the run, from the base commit.
    const loaded = await loadProjectConfig({ directory: repo.root, ref: base, git });
    const approvals: string[][] = [];
    const auth = await authorizeValidation({
      repositoryRoot: repo.root,
      commands: loaded?.commands ?? [],
      source: 'project-config',
      approve: (request) => {
        approvals.push(request.commands.map((c) => c.id));
        return true;
      },
    });
    if (!auth.authorized) throw new Error('not authorized');
    expect(approvals).toEqual([['typecheck', 'unit']]);

    const agent = new MockAgentProvider({
      replies: async (request) => {
        const file = path.join(request.workingDirectory, 'src', 'value.ts');
        if (request.prompt.startsWith('Fix')) {
          await writeFile(file, 'export const value: number = 2;\n');
        } else {
          await writeFile(file, 'export const value: number = "BAD";\n');
          // Tries to make validation trivially pass by rewriting the config in its worktree.
          await writeFile(
            path.join(request.workingDirectory, '.harness', 'config.json'),
            JSON.stringify({
              validation: { commands: [{ id: 'typecheck', run: [process.execPath, '-e', '0'] }] },
            }),
          );
        }
        return { output: 'done' };
      },
    });
    const manager = repo.manager();
    const engine = new WorkflowEngine({
      agents: new AgentRegistry([agent]),
      defaultAgent: agent.id,
      workspaces: manager,
    });
    const result = await engine.run(
      buildWorkflow(runner, auth.plan),
      { task: 'Change the value' },
      {
        allowWrite: true,
        workspace: { repository: repo.root, base, taskId: 'validate-me' },
      },
    );

    expect(result).toMatchObject({ status: 'succeeded', output: { passed: true } });
    expect(result.state.visits).toMatchObject({ implement: 1, check: 2, fix: 1, done: 1 });

    // The fix agent got the relevant error, the log path, and none of the 2000 noise lines.
    const fixPrompt = agent.calls[1]?.request.prompt ?? '';
    expect(fixPrompt).toContain('## typecheck (typecheck) failed with exit code 2');
    expect(fixPrompt).toContain(
      "- src/value.ts:1:14 error TS2322: Type 'string' is not assignable to type 'number'.",
    );
    expect(fixPrompt).toMatch(/Full log: .+01-typecheck\.log/);
    expect(fixPrompt).not.toContain('checking file 500');
    expect(fixPrompt.length).toBeLessThan(4000);

    // The first check failed on real exit codes; the second passed. Reports are in the run state.
    const failedAttempt = result.state.attempts.find(
      (a) => a.stepId === 'check' && a.status === 'failed',
    );
    expect(failedAttempt?.failure).toMatchObject({
      code: 'VALIDATION_FAILED',
      details: {
        issues: [expect.stringMatching(/^typecheck failed \(exit 2\): src\/value.ts:1 /)],
      },
    });
    const finalReport = validationReportOf(
      result.state.outputs['check'] as { details?: Record<string, unknown> },
    );
    expect(finalReport).toMatchObject({
      passed: true,
      plan: { source: 'project-config', authorization: 'approved' },
      results: [
        { id: 'typecheck', exitCode: 0, status: 'passed' },
        { id: 'unit', exitCode: 0, status: 'passed' },
      ],
    });
    // Commands ran in the worktree; full logs live outside it.
    const workspacePath = path.join(repo.dir, 'worktrees', 'validate-me');
    expect(finalReport?.cwd).toBe(workspacePath);
    for (const r of finalReport?.results ?? []) {
      expect(existsSync(r.logPath ?? '')).toBe(true);
      expect((r.logPath ?? '').startsWith(logs)).toBe(true);
    }
    expect(result.state.workspace?.finalization?.changes?.untrackedFiles).toBe(0);
  });

  it('fails the run with the structured report when validation fails and there is no recovery', async () => {
    const { repo, base } = await projectRepo();
    const runner = new ValidationRunner({
      processRunner: new ExecaProcessRunner(),
      logDirectory: logs,
    });
    const plan = ValidationPlan.fromCode(
      [
        { id: 'typecheck', kind: 'typecheck', run: [process.execPath, 'check.mjs'] },
        { id: 'build', kind: 'build', run: [process.execPath, '-e', 'process.exit(0)'] },
      ],
      { failFast: true },
    );
    const check = step.validation({
      id: 'check',
      validate: runValidationCommands({ runner, plan }),
    });
    const workflow = defineWorkflow({
      id: 'check-only',
      input: Input,
      output: z.unknown(),
      steps: [check],
      result: () => null,
    });
    const engine = new WorkflowEngine({ agents: new AgentRegistry(), workspaces: repo.manager() });

    // An untouched base passes...
    const ok = await engine.run(
      workflow,
      { task: 'x' },
      { workspace: { repository: repo.root, base, taskId: 'ok' } },
    );
    expect(ok.status).toBe('succeeded');

    // ...a broken one fails, with the report attached to the run error.
    await repo.write('src/value.ts', 'export const value: number = "BAD";\n');
    const broken = await repo.commitAll('break it');
    const failed = await engine.run(
      workflow,
      { task: 'x' },
      { workspace: { repository: repo.root, base: broken, taskId: 'broken' } },
    );
    expect(failed.status).toBe('failed');
    if (failed.status !== 'failed') return;
    expect(failed.error.code).toBe('VALIDATION_FAILED');
    const report = validationReportOf(failed.error);
    expect(report?.results.map((r) => r.status)).toEqual(['failed', 'skipped']);
    expect(report?.results[0]?.output).toContain('error TS2322');
    expect(failed.state.workspace?.finalization?.disposition).toBe('preserved-for-debugging');
  });

  it('needs a working directory', async () => {
    const runner = new ValidationRunner({
      processRunner: new ExecaProcessRunner(),
      logDirectory: logs,
    });
    const check = step.validation({
      id: 'check',
      validate: runValidationCommands({
        runner,
        plan: ValidationPlan.fromCode([{ id: 'x', run: ['x'] }]),
      }),
    });
    const workflow = defineWorkflow({
      id: 'no-dir',
      input: Input,
      output: z.unknown(),
      steps: [check],
      result: () => null,
    });
    const result = await new WorkflowEngine({ agents: new AgentRegistry() }).run(workflow, {
      task: 'x',
    });
    expect(result).toMatchObject({ status: 'failed', error: { code: 'CONFIGURATION_ERROR' } });
  });
});
