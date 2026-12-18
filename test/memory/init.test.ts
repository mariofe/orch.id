import { existsSync } from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { AgentRegistry } from '../../src/core/agent/registry.js';
import { toPortableJsonSchema } from '../../src/core/agent/execute.js';
import { ContextSanitizer } from '../../src/context/sanitize.js';
import {
  InitialMemoryProposalSchema,
  runProjectInit,
  type InitialMemoryProposal,
} from '../../src/memory/init.js';
import { InMemoryMemoryApprovalStore, ProjectMemoryManager } from '../../src/memory/store.js';
import type { ApprovalHandler, ApprovalRequest } from '../../src/orchestration/approvals.js';
import { WorkflowEngine } from '../../src/orchestration/orchestrator.js';
import { MockAgentProvider } from '../../src/providers/mock/mock-provider.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo, git } = useGitSandbox();

const AGENTS = '# Agent rules\n\n- Use pnpm for every install.\n- Never use default exports.\n';
const fact = (text: string, ...evidence: string[]) => ({ text, evidence });
const PROPOSAL: InitialMemoryProposal = {
  purpose: [fact('Demo library exposing the constants a and b', 'src/app.ts', 'README.md')],
  stack: [
    fact('TypeScript sources compiled for Node', './src/app.ts', 'package.json'),
    fact('Uses pnpm for every install', 'package.json'), // repeats AGENTS.md
    fact('Node 22 runtime'), // no evidence
    fact('Environment configuration lives in .env', '.env'), // sensitive evidence only
  ],
  architecture: [fact('Entry point is src/main.ts', 'src/main.ts')], // file does not exist
  constraints: [fact('Source modules have no side effects at import time', 'src')],
  conventions: [
    fact('Use default exports', 'src/app.ts'), // contradicts AGENTS.md
    fact('CI token ghp_abcdefghijklmnopqrstuvwxyz0123456789 is used for releases', 'package.json'),
    fact('Every module uses named exports for constants', 'src/app.ts'),
    fact('Every module uses named exports for constants.', 'src/app.ts'), // duplicate
  ],
  limitations: [],
  recurringProblems: [],
  decisions: [
    {
      title: 'ESM only',
      decision: 'The package ships ES modules only.',
      rationale: 'package.json sets "type": "module".',
      evidence: ['package.json'],
    },
  ],
  instructionConflicts: [
    {
      file: 'AGENTS.md',
      statement: 'Use pnpm for every install.',
      note: 'The repository has a package-lock.json.',
    },
  ],
};

async function setup(proposal: InitialMemoryProposal = PROPOSAL) {
  const repo = await createRepo();
  await repo.write('AGENTS.md', AGENTS);
  await repo.write(
    'package.json',
    JSON.stringify({ name: 'demo', type: 'module', scripts: { test: 'node --test' } }),
  );
  await repo.write('package-lock.json', '{}');
  await repo.write('.env', 'API_TOKEN=abc\n');
  await repo.commitAll('project');
  const inspector = new MockAgentProvider({
    id: 'claude-code',
    replies: () => ({ structuredOutput: proposal }),
  });
  const engine = new WorkflowEngine({ agents: new AgentRegistry([inspector]) });
  const approvals = new InMemoryMemoryApprovalStore();
  const manager = new ProjectMemoryManager({ git, approvals, sanitizer: new ContextSanitizer({}) });
  const requests: ApprovalRequest[] = [];
  const run = (approve?: ApprovalHandler) =>
    runProjectInit(
      { engine, manager },
      {
        repository: path.join(repo.root, 'src'), // any directory inside the repository
        ...(approve && {
          approve: (request: ApprovalRequest, signal: AbortSignal) => {
            requests.push(request);
            return approve(request, signal);
          },
        }),
      },
    );
  return { repo, inspector, manager, run, requests };
}

describe('project initialization workflow', () => {
  it('inspects read-only, filters the proposal, and writes memory only after review', async () => {
    const { repo, inspector, manager, run, requests } = await setup();
    const result = await run(() => ({ approved: true, approver: 'tester' }));

    expect(result.status).toBe('succeeded');
    if (result.status !== 'succeeded') return;

    // The agent was read-only and saw the inspector context, not task material.
    expect(inspector.calls).toHaveLength(1);
    expect(inspector.calls[0]?.request.mode).toBe('read-only');
    expect(inspector.calls[0]?.request.workingDirectory).toBe(repo.root);
    expect(inspector.calls[0]?.request.prompt).toMatch(/^## Harness instructions/);
    expect(inspector.calls[0]?.request.prompt).toContain('Role: inspector.');
    const manifest = result.state.attempts.find((a) => a.stepId === 'inspect')?.context;
    expect(manifest).toMatchObject({ role: 'inspector', session: { mode: 'fresh' } });
    expect(manifest?.entries.filter((e) => e.status === 'included').map((e) => e.id)).toEqual(
      expect.arrayContaining(['repo:head', 'repo:tree', 'repo:conventions']),
    );

    // The review saw exactly what was written.
    expect(requests).toHaveLength(1);
    expect(requests[0]?.title).toBe(`Approve initial project memory for ${repo.root}?`);
    expect(requests[0]?.summary).toContain('Nothing is written or committed before you approve.');

    expect(result.output.files.sort()).toEqual([
      '.harness/architecture.md',
      '.harness/config.json',
      '.harness/conventions.md',
      '.harness/decisions.json',
      '.harness/project.md',
    ]);
    expect(result.output.dropped.map((d) => [d.text, d.reason])).toEqual([
      ['Uses pnpm for every install', 'already in AGENTS.md:3'],
      ['Node 22 runtime', 'no evidence among tracked repository files'],
      ['Environment configuration lives in .env', 'no evidence among tracked repository files'],
      ['Entry point is src/main.ts', 'no evidence among tracked repository files'],
      ['Use default exports', 'contradicts AGENTS.md:4'],
      [
        'CI token [REDACTED] is used for releases',
        'contains what looks like a secret or credential',
      ],
      [
        'Every module uses named exports for constants.',
        'duplicates existing or other proposed memory',
      ],
    ]);
    // The rejected secret appears nowhere: not in review material, not in the run state.
    expect(JSON.stringify(requests)).not.toContain('ghp_');
    expect(JSON.stringify(result.state.outputs)).not.toContain('ghp_');
    expect(result.output.conflicts.map((c) => c.file)).toEqual(['AGENTS.md', 'AGENTS.md']);

    const project = await repo.read('.harness/project.md');
    expect(project).toContain(
      '- Demo library exposing the constants a and b <!-- mem {"id":"purpose-1","paths":["src/app.ts","README.md"]',
    );
    expect(project).toContain(
      '- TypeScript sources compiled for Node <!-- mem {"id":"stack-1","paths":["src/app.ts","package.json"]',
    );
    expect(project).not.toContain('pnpm');
    expect(project).not.toContain('ghp_');
    expect(await repo.read('.harness/conventions.md')).toContain(
      '- Every module uses named exports for constants <!--',
    );
    expect(await repo.read('.harness/architecture.md')).toContain(
      '- Source modules have no side effects at import time <!--',
    );
    const decisions = JSON.parse(await repo.read('.harness/decisions.json')) as {
      decisions: Record<string, unknown>[];
    };
    expect(decisions.decisions[0]).toMatchObject({
      id: 'ADR-1',
      status: 'accepted',
      source: { kind: 'init' },
      rationale: 'package.json sets "type": "module".',
    });
    expect(JSON.parse(await repo.read('.harness/config.json'))).toMatchObject({
      validation: { commands: [expect.objectContaining({ kind: 'unit-test' })] },
    });

    // Nothing else changed and nothing was committed; AGENTS.md is untouched.
    expect(await repo.read('AGENTS.md')).toBe(AGENTS);
    expect(await repo.sh(['status', '--porcelain'])).toBe('?? .harness/');
    // The written memory counts as reviewed (config.json belongs to validation authorization).
    const loaded = await manager.load(repo.root);
    expect(Object.entries(loaded.files).map(([f, s]) => [f, s.approved])).toEqual(
      expect.arrayContaining([
        ['.harness/project.md', true],
        ['.harness/decisions.json', true],
        ['.harness/config.json', false],
      ]),
    );
  });

  it('writes nothing when the review is rejected or there is no reviewer', async () => {
    for (const approve of [() => ({ approved: false, comment: 'not now' }), undefined]) {
      const { repo, run } = await setup();
      const result = await run(approve);
      expect(result.status).toBe('failed');
      if (result.status === 'failed')
        expect(result.error).toMatchObject({ code: 'APPROVAL_REJECTED', stepId: 'review' });
      expect(existsSync(path.join(repo.root, '.harness'))).toBe(false);
    }
  });

  it('refuses to overwrite memory the user changed during review', async () => {
    const { repo, run } = await setup();
    const result = await run(async () => {
      await repo.write(
        '.harness/project.md',
        '# Project\n\n## Purpose\n\n- Written by hand meanwhile\n',
      );
      return { approved: true };
    });
    expect(result.status).toBe('failed');
    if (result.status === 'failed') {
      expect(result.error).toMatchObject({ stepId: 'apply' });
      expect(result.error.message).toMatch(/changed/);
    }
    expect(await repo.read('.harness/project.md')).toBe(
      '# Project\n\n## Purpose\n\n- Written by hand meanwhile\n',
    );
    expect(existsSync(path.join(repo.root, '.harness', 'decisions.json'))).toBe(false);
  });

  it('fails without asking anyone when nothing usable was proposed', async () => {
    const empty: InitialMemoryProposal = {
      ...PROPOSAL,
      purpose: [fact('Uses pnpm for every install', 'package.json')],
      stack: [],
      architecture: [],
      constraints: [],
      conventions: [],
      decisions: [],
    };
    const { repo, run, requests } = await setup(empty);
    await repo.write('.harness/config.json', JSON.stringify({ validation: { commands: [] } }));
    await repo.commitAll('config');
    const result = await run(() => ({ approved: true }));
    expect(result.status).toBe('failed');
    if (result.status === 'failed')
      expect(result.error).toMatchObject({ code: 'TOOL_FAILED', stepId: 'normalize' });
    expect(requests).toHaveLength(0);
    expect(existsSync(path.join(repo.root, '.harness', 'project.md'))).toBe(false);
  });

  it('gives the agent a portable structured-output schema', () => {
    const schema = JSON.stringify(
      toPortableJsonSchema(z.toJSONSchema(InitialMemoryProposalSchema, { io: 'input' })),
    );
    for (const keyword of ['minLength', 'maxLength', 'pattern', 'format', '$schema'])
      expect(schema).not.toContain(`"${keyword}"`);
    const root = toPortableJsonSchema(
      z.toJSONSchema(InitialMemoryProposalSchema, { io: 'input' }),
    ) as { required: string[]; properties: object };
    expect(root.required.sort()).toEqual(Object.keys(root.properties).sort());
  });
});
