import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import type { ApprovalHandler } from '../../src/orchestration/approvals.js';
import type { WorkflowEvent } from '../../src/orchestration/events.js';
import { WorkflowEngine, type WorkflowRunOptions } from '../../src/orchestration/orchestrator.js';
import { InMemoryWorkflowRunStore } from '../../src/persistence/run-store.js';
import {
  MockAgentProvider,
  type MockAgentProviderOptions,
} from '../../src/providers/mock/mock-provider.js';
import { defineWorkflow } from '../../src/workflows/define.js';
import { stepsFor } from '../../src/workflows/steps.js';
import { END } from '../../src/workflows/workflow.js';

export const cwd = process.cwd();

export const Input = z.object({ task: z.string().min(1) });
export const Plan = z.object({ steps: z.array(z.string()).min(1), risky: z.boolean() });
export const Implementation = z.object({ changedFiles: z.array(z.string()) });
export const Output = z.object({ planSteps: z.number(), changedFiles: z.array(z.string()) });

export const step = stepsFor(Input);

export const plan = step.agent({
  id: 'plan',
  output: Plan,
  prompt: ({ input }) => `Plan: ${input.task}`,
  next: [
    { to: 'approve', label: 'risky plan', when: (out) => out.risky },
    { to: 'implement', label: 'safe plan', when: () => true },
  ],
});

export const approve = step.approval({
  id: 'approve',
  request: (ctx) => ({ title: 'Risky plan', summary: ctx.require(plan).steps.join(', ') }),
  next: 'implement',
});

export const implement = step.agent({
  id: 'implement',
  mode: 'write',
  output: Implementation,
  sessionFrom: 'plan',
  prompt: (ctx) => `Implement: ${ctx.require(plan).steps.join('; ')}`,
});

/** plan → [approve if risky] → implement → END */
export const planAndImplement = defineWorkflow({
  id: 'plan-and-implement',
  input: Input,
  output: Output,
  steps: [plan, approve, implement],
  result: (ctx) => ({
    planSteps: ctx.require(plan).steps.length,
    changedFiles: ctx.require(implement).changedFiles,
  }),
});

export function setup(
  agentOptions: MockAgentProviderOptions = {},
  engineOptions: { approvals?: ApprovalHandler; extraAgents?: MockAgentProvider[] } = {},
) {
  const agent = new MockAgentProvider(agentOptions);
  const agents = new AgentRegistry([agent, ...(engineOptions.extraAgents ?? [])]);
  const store = new InMemoryWorkflowRunStore();
  let counter = 0;
  const engine = new WorkflowEngine({
    agents,
    store,
    defaultAgent: agent.id,
    now: () => new Date('2026-01-01T00:00:00Z'),
    generateRunId: () => `run-${String(++counter)}`,
    ...(engineOptions.approvals && { approvals: engineOptions.approvals }),
  });
  const events: WorkflowEvent[] = [];
  const runOptions = (extra: WorkflowRunOptions = {}): WorkflowRunOptions => ({
    workingDirectory: cwd,
    allowWrite: true,
    onEvent: (e) => events.push(e),
    ...extra,
  });
  return { agent, agents, store, engine, events, runOptions };
}

export const types = (events: readonly WorkflowEvent[]) =>
  events
    .filter((e) => e.type !== 'agent-event')
    .map((e) => ('stepId' in e ? `${e.type}:${e.stepId}` : e.type));

export { END };
