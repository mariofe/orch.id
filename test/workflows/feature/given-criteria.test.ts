import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { AgentRequest } from '../../../src/core/agent/request.js';
import { AgentRegistry } from '../../../src/core/agent/registry.js';
import { ExecaProcessRunner } from '../../../src/infrastructure/process/execa-process-runner.js';
import { WorkflowEngine } from '../../../src/orchestration/orchestrator.js';
import { MockAgentProvider, type MockReply } from '../../../src/providers/mock/mock-provider.js';
import { ValidationPlan } from '../../../src/validation/authorization.js';
import { ValidationRunner } from '../../../src/validation/runner.js';
import type { Review } from '../../../src/workflows/feature/schemas.js';
import {
  createDevelopmentWorkflow,
  type DevelopmentVariant,
} from '../../../src/workflows/feature/workflow.js';
import { WorkflowError } from '../../../src/workflows/workflow.js';
import { useGitSandbox } from '../../workspace/git-repo.js';
import { APPROVE, met, PLAN } from './fixtures.js';

const { createRepo } = useGitSandbox();
let logs = '';
beforeAll(async () => {
  logs = await mkdtemp(path.join(os.tmpdir(), 'harness-criteria-logs-'));
});
afterAll(async () => {
  await rm(logs, { recursive: true, force: true });
});

const CRITERIA = [
  { id: 'AC-1', description: 'GIVEN-CRITERION: greet says hello', verification: 'unit test' },
];
const IMPLEMENT_AND_REVIEW: DevelopmentVariant = {
  id: 'implement-review',
  description: 'implement, validate, review',
  plan: false,
  review: true,
  validation: true,
  approval: false,
};

async function setup(reviews: Review[], variant = IMPLEMENT_AND_REVIEW) {
  const repo = await createRepo();
  await repo.write('ok.mjs', 'process.exit(0);\n');
  const base = (await repo.commitAll('base')).trim();
  const prompts: { role: string; prompt: string }[] = [];
  const queue = [...reviews];
  const handler = async (request: AgentRequest): Promise<MockReply> => {
    const role = /^Role: (\w+)\./m.exec(request.prompt)?.[1] ?? '?';
    prompts.push({ role, prompt: request.prompt });
    if (role === 'planner') return { structuredOutput: PLAN };
    if (role === 'reviewer') return { structuredOutput: queue.shift() ?? APPROVE };
    await writeFile(path.join(request.workingDirectory, 'greet.txt'), `hello ${role}\n`);
    return { output: 'done' };
  };
  const providers = ['codex', 'claude-code'].map(
    (id) => new MockAgentProvider({ id, replies: handler }),
  );
  const workspaces = repo.manager();
  const engine = new WorkflowEngine({ agents: new AgentRegistry(providers), workspaces });
  const workflow = createDevelopmentWorkflow(
    {
      workspaces,
      validation: {
        runner: new ValidationRunner({
          processRunner: new ExecaProcessRunner(),
          logDirectory: logs,
        }),
        plan: ValidationPlan.fromCode([{ id: 'ok', run: [process.execPath, 'ok.mjs'] }]),
      },
      maxCorrections: 1,
    },
    variant,
  );
  const run = (input: object) =>
    engine.run(workflow, input as never, {
      allowWrite: true,
      workspace: { repository: repo.root, base },
    });
  return { run, prompts };
}

describe('acceptance criteria given with the task', () => {
  it('lets a reviewer assess them without a planner', async () => {
    const { run, prompts } = await setup([{ ...APPROVE, criteria: [met('AC-1')] }]);
    const result = await run({ requirements: 'Say hello', acceptanceCriteria: CRITERIA });
    expect(result.status).toBe('succeeded');
    expect(prompts.map((p) => p.role)).toEqual(['implementer', 'reviewer']);
    for (const p of prompts) expect(p.prompt).toContain('AC-1: GIVEN-CRITERION: greet says hello');
  });

  it('checks the review against the given criteria (a review missing one is asked again)', async () => {
    const incomplete: Review = { ...APPROVE, criteria: [met('AC-2')] };
    const { run, prompts } = await setup([incomplete, { ...APPROVE, criteria: [met('AC-1')] }]);
    const result = await run({ requirements: 'Say hello', acceptanceCriteria: CRITERIA });
    expect(result.status).toBe('succeeded');
    expect(prompts.filter((p) => p.role === 'reviewer')).toHaveLength(2);
  });

  it('refuses to start a review-without-planner run that has no criteria', async () => {
    const { run } = await setup([]);
    await expect(run({ requirements: 'Say hello' })).rejects.toBeInstanceOf(WorkflowError);
  });

  it('takes precedence over the planner’s criteria', async () => {
    const { run, prompts } = await setup([{ ...APPROVE, criteria: [met('AC-1')] }], {
      ...IMPLEMENT_AND_REVIEW,
      plan: true,
    });
    const result = await run({ requirements: 'Say hello', acceptanceCriteria: CRITERIA });
    expect(result.status).toBe('succeeded');
    const reviewer = prompts.find((p) => p.role === 'reviewer')?.prompt ?? '';
    expect(reviewer).toContain('GIVEN-CRITERION');
    expect(reviewer).not.toContain(PLAN.acceptanceCriteria[1]?.description ?? '?');
  });

  it('rejects malformed criteria and reviews without validation', async () => {
    const { run } = await setup([]);
    await expect(
      run({ requirements: 'x', acceptanceCriteria: [{ ...CRITERIA[0], id: 'one' }] }),
    ).rejects.toBeInstanceOf(WorkflowError);
    expect(() =>
      createDevelopmentWorkflow(
        { workspaces: { changes: () => never(), diff: () => never(), commit: () => never() } },
        { ...IMPLEMENT_AND_REVIEW, validation: false },
      ),
    ).toThrow(/A review needs validation/);
  });
});

function never(): never {
  throw new Error('not called');
}
