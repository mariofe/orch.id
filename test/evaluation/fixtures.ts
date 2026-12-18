import { existsSync } from 'node:fs';
import { mkdir, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { AgentRequest } from '../../src/core/agent/request.js';
import { AgentRegistry } from '../../src/core/agent/registry.js';
import { parseConfig } from '../../src/config/config.js';
import { ExecaProcessRunner } from '../../src/infrastructure/process/execa-process-runner.js';
import { MockAgentProvider, type MockReply } from '../../src/providers/mock/mock-provider.js';
import type { TaskPlans } from '../../src/evaluation/evaluate.js';
import { authorizeBenchmarkTask } from '../../src/evaluation/prepare.js';
import { BenchmarkRunner, type BenchmarkRunOptions } from '../../src/evaluation/runner.js';
import { resolveStrategy, type StrategySpec } from '../../src/evaluation/strategies.js';
import { loadBenchmarkSuite, type LoadedSuite } from '../../src/evaluation/suite.js';
import type { Review } from '../../src/workflows/feature/schemas.js';
import type { useGitSandbox } from '../workspace/git-repo.js';
import { APPROVE, PLAN } from '../workflows/feature/fixtures.js';

/*
 * A tiny benchmark: src/calc.mjs has a broken sub(). The visible test checks
 * one case; hidden checks test more cases (acceptance) and that add() still
 * works (regression). Hidden files live in the suite directory, outside the
 * repository.
 */

export const CALC = {
  buggy: 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a + b;\n',
  good: 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => a - b;\n',
  /** Passes the visible test (5 - 3) only. */
  partial: 'export const add = (a, b) => a + b;\nexport const sub = (a, b) => (a === 5 ? 2 : 0);\n',
  /** Fixes sub, breaks add: a regression the visible test can't see. */
  breaksAdd: 'export const add = (a, b) => a * b;\nexport const sub = (a, b) => a - b;\n',
};

const VISIBLE_TEST = `import { sub } from '../src/calc.mjs';
if (sub(5, 3) !== 2) { console.error('sub(5, 3) should be 2'); process.exit(1); }
`;
export const HIDDEN_MARKER = 'HIDDEN-EVALUATION-ONLY';
const HIDDEN_SUB = `// ${HIDDEN_MARKER}
import { sub } from '../src/calc.mjs';
if (sub(10, 4) !== 6 || sub(0, 5) !== -5) process.exit(1);
`;
const HIDDEN_ADD = `// ${HIDDEN_MARKER}
import { add } from '../src/calc.mjs';
if (add(2, 3) !== 5) process.exit(1);
`;

type CreateRepo = ReturnType<typeof useGitSandbox>['createRepo'];

export async function makeBenchmark(
  createRepo: CreateRepo,
  options: { suite?: object; task?: object } = {},
) {
  const repo = await createRepo();
  await repo.write('src/calc.mjs', CALC.buggy);
  await repo.write('test/visible.mjs', VISIBLE_TEST);
  const commit = (await repo.commitAll('calc')).trim();
  const suiteDir = path.join(repo.dir, 'suite');
  await mkdir(path.join(suiteDir, 'hidden', 'calc', 'test'), { recursive: true });
  await writeFile(path.join(suiteDir, 'hidden', 'calc', 'test', 'hidden-sub.mjs'), HIDDEN_SUB);
  await writeFile(path.join(suiteDir, 'hidden', 'calc', 'test', 'hidden-add.mjs'), HIDDEN_ADD);
  const node = process.execPath;
  const suite = {
    id: 'calc-suite',
    tasks: [
      {
        id: 'fix-sub',
        title: 'Fix sub',
        tags: ['bug'],
        repository: path.relative(suiteDir, repo.root),
        commit,
        requirements: 'sub() in src/calc.mjs adds instead of subtracting. Fix it.',
        acceptanceCriteria: [
          { id: 'AC-1', description: 'sub(a, b) returns a - b', checks: ['visible', 'hidden-sub'] },
          { id: 'AC-2', description: 'add() keeps working', checks: ['hidden-add'] },
        ],
        validation: {
          commands: [{ id: 'visible', kind: 'unit-test', run: [node, 'test/visible.mjs'] }],
        },
        hidden: {
          files: 'hidden/calc',
          checks: [
            {
              id: 'hidden-sub',
              kind: 'unit-test',
              run: [node, 'test/hidden-sub.mjs'],
              purpose: 'acceptance',
            },
            {
              id: 'hidden-add',
              kind: 'unit-test',
              run: [node, 'test/hidden-add.mjs'],
              purpose: 'regression',
            },
          ],
        },
        expected: { minCompletionRate: 0.5 },
        ...options.task,
      },
    ],
    ...options.suite,
  };
  const suiteFile = path.join(suiteDir, 'suite.json');
  await writeFile(suiteFile, JSON.stringify(suite, null, 2));
  return {
    repo,
    commit,
    suiteDir,
    suiteFile,
    work: path.join(repo.dir, 'work'),
    out: path.join(repo.dir, 'out'),
  };
}

export interface AgentScript {
  /** What the implementer writes to src/calc.mjs, per provider. */
  implement?: Partial<Record<'codex' | 'claude-code', string>>;
  /** What each correction writes, in order. */
  corrections?: string[];
  reviews?: Review[];
  /** Extra reply fields for the implementer (e.g. events, usage, error). */
  implementerReply?: Partial<MockReply>;
}

/** Mock providers under the real ids. They record what each agent could see. */
export function benchmarkAgents(script: AgentScript = {}) {
  const corrections = [...(script.corrections ?? [])];
  const reviews = [...(script.reviews ?? [])];
  const calls: { provider: string; role: string; request: AgentRequest; files: string[] }[] = [];
  const handler =
    (provider: 'codex' | 'claude-code') =>
    async (request: AgentRequest): Promise<MockReply> => {
      const role = /^Role: (\w+)\./m.exec(request.prompt)?.[1] ?? 'unknown';
      calls.push({ provider, role, request, files: await listFiles(request.workingDirectory) });
      const write = (content: string) =>
        writeFile(path.join(request.workingDirectory, 'src', 'calc.mjs'), content);
      switch (role) {
        case 'planner':
          return { structuredOutput: PLAN, usage: { inputTokens: 100, outputTokens: 50 } };
        case 'implementer':
          await write(script.implement?.[provider] ?? CALC.good);
          return {
            output: 'Done.',
            usage: { inputTokens: 200, outputTokens: 100 },
            ...script.implementerReply,
          };
        case 'corrector':
          await write(corrections.shift() ?? CALC.good);
          return { output: 'Fixed.', usage: { inputTokens: 150, outputTokens: 60 } };
        case 'reviewer':
          return {
            structuredOutput: reviews.shift() ?? APPROVE,
            usage: { inputTokens: 120, outputTokens: 40 },
          };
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
  const providers = (['codex', 'claude-code'] as const).map(
    (id) => new MockAgentProvider({ id, replies: handler(id) }),
  );
  return { providers, calls, roles: () => calls.map((c) => `${c.role}:${c.provider}`) };
}

async function listFiles(root: string): Promise<string[]> {
  if (!existsSync(root)) return [];
  const files: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) await walk(full);
      else files.push(path.relative(root, full));
    }
  };
  await walk(root);
  return files.sort();
}

export const DEFAULT_AGENTS = {
  planner: 'claude-code',
  implementer: 'codex',
  reviewer: 'claude-code',
  corrector: 'codex',
} as const;

export async function plansFor(suite: LoadedSuite): Promise<Map<string, TaskPlans>> {
  const plans = new Map<string, TaskPlans>();
  for (const task of suite.tasks) {
    const auth = await authorizeBenchmarkTask({ suite, task, approve: () => true });
    if (!auth.plans) throw new Error('not authorized');
    plans.set(task.task.id, auth.plans);
  }
  return plans;
}

/** Runs a benchmark with mock agents. */
export async function runBenchmark(
  bench: Awaited<ReturnType<typeof makeBenchmark>>,
  agents: ReturnType<typeof benchmarkAgents>,
  options: {
    strategies: string[];
    custom?: StrategySpec[];
    repetitions?: number;
    seed?: number;
    overrides?: Partial<BenchmarkRunOptions>;
  },
) {
  const suite = await loadBenchmarkSuite(bench.suiteFile);
  const runner = new BenchmarkRunner({
    agents: new AgentRegistry(agents.providers),
    git: bench.repo.git,
    processRunner: new ExecaProcessRunner(),
    config: parseConfig({}),
  });
  return runner.run({
    suite,
    strategies: options.strategies.map((id) =>
      resolveStrategy(id, {
        custom: options.custom ?? suite.suite.strategies,
        defaults: DEFAULT_AGENTS,
      }),
    ),
    repetitions: options.repetitions ?? 1,
    seed: options.seed ?? 1,
    plans: await plansFor(suite),
    output: bench.out,
    workRoot: bench.work,
    environment: { harnessVersion: 'test', node: process.version, platform: 'test', providers: [] },
    ...options.overrides,
  });
}
