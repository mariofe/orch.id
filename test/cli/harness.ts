import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { CommanderError } from 'commander';
import { afterAll, beforeAll } from 'vitest';

import { createProgram } from '../../src/cli/program.js';
import { CliExit, type CliIO } from '../../src/cli/shared.js';
import { parseConfig, type HarnessConfigInput } from '../../src/config/config.js';
import { createContainer, type Container } from '../../src/container.js';
import type { AgentRequest } from '../../src/core/agent/request.js';
import { HarnessError } from '../../src/core/errors.js';
import type { Logger } from '../../src/core/logger.js';
import { MockAgentProvider, type MockReply } from '../../src/providers/mock/mock-provider.js';
import type { ArchitectureProposal, Critique } from '../../src/workflows/architect/schemas.js';
import type { Review } from '../../src/workflows/feature/schemas.js';
import type { useGitSandbox } from '../workspace/git-repo.js';
import { APPROVE, PLAN } from '../workflows/feature/fixtures.js';

/** Shared helpers for CLI integration tests: real program, real Git, mock agents. */

type CreateRepo = ReturnType<typeof useGitSandbox>['createRepo'];

/** Registers a temp directory for harness homes; returns a factory for fresh homes. */
export function useHarnessHomes(): () => string {
  let homes = '';
  let counter = 0;
  beforeAll(async () => {
    homes = await mkdtemp(path.join(os.tmpdir(), 'harness-cli-'));
  });
  afterAll(async () => {
    await rm(homes, { recursive: true, force: true });
  });
  return () => {
    counter += 1;
    return path.join(homes, `home-${String(counter)}`);
  };
}

export const silent: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};

export const GOOD = 'export function greet(name) {\n  return `Hello, ${name}!`;\n}\n';
export const BUGGY = 'export function greet(name) {\n  return `Hello ${name}`;\n}\n';
export const TEST_SCRIPT = `
import { greet } from './src/greet.mjs';
const got = greet('Ada');
if (got !== 'Hello, Ada!') {
  console.error("AssertionError: expected 'Hello, Ada!' but got " + JSON.stringify(got));
  process.exit(1);
}
console.log('1 passed');
`;

export type Edit = (dir: string) => Promise<void>;
export const writeGreet =
  (content: string): Edit =>
  (dir) =>
    writeFile(path.join(dir, 'src', 'greet.mjs'), content);

export const PROPOSAL: ArchitectureProposal = {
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
export const REVISED: ArchitectureProposal = {
  ...PROPOSAL,
  title: 'Greeting service v2',
  summary: 'Revised: adds input validation.',
};
export const REVISE: Critique = {
  verdict: 'revise',
  summary: 'Missing input validation.',
  concerns: [
    { severity: 'major', topic: 'Input', description: 'Empty names', suggestion: 'Validate' },
  ],
};
export const SOUND: Critique = { verdict: 'sound', summary: 'Fine now.', concerns: [] };

export interface Script {
  implement?: Edit;
  corrections?: Edit[];
  reviews?: Review[];
  proposals?: ArchitectureProposal[];
  critiques?: Critique[];
  /** Simulated latency of the implementer (honours cancellation). */
  implementDelayMs?: number;
  /** Every call to this provider gets this reply (e.g. a rate limit). */
  fail?: Partial<Record<'claude-code' | 'codex', MockReply>>;
  /** Gives providers a health check with this result. */
  health?: Partial<Record<'claude-code' | 'codex', boolean>>;
  /** The classifier agent's answer. */
  classify?: MockReply;
}

/** Mock providers registered under the real ids; they act by the role named in the prompt. */
export function agents(script: Script) {
  const reviews = [...(script.reviews ?? [APPROVE])];
  const corrections = [...(script.corrections ?? [])];
  const proposals = [...(script.proposals ?? [PROPOSAL, REVISED])];
  const critiques = [...(script.critiques ?? [SOUND])];
  const calls: { provider: string; role: string; request: AgentRequest }[] = [];
  const handler =
    (provider: string) =>
    async (request: AgentRequest): Promise<MockReply> => {
      const role = request.prompt.startsWith('You classify')
        ? 'classifier'
        : (/^Role: (\w+)\./m.exec(request.prompt)?.[1] ?? 'unknown');
      calls.push({ provider, role, request });
      const failure = script.fail?.[provider as 'claude-code' | 'codex'];
      if (failure) return failure;
      switch (role) {
        case 'classifier':
          return (
            script.classify ?? {
              error: { code: 'PROVIDER_FAILURE', message: 'no classifier', retryable: false },
            }
          );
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
    providers: (['claude-code', 'codex'] as const).map(
      (id) =>
        new MockAgentProvider({
          id,
          replies: handler(id),
          ...(script.health?.[id] !== undefined && { health: { available: script.health[id] } }),
        }),
    ),
    calls,
    roles: () => calls.map((c) => `${c.role}:${c.provider}`),
  };
}

/** A repository with greet(), a test script and committed validation config. */
export async function makeProject(
  createRepo: CreateRepo,
  options: { validation?: boolean; workflows?: object; routing?: object } = {},
) {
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
      ...(options.routing && { routing: options.routing }),
    }),
  );
  await repo.commitAll('project');
  return repo;
}

export interface Cli {
  run: (args: string[]) => Promise<{ code: number; out: string; err: string }>;
  container: Container;
}

/** A CLI "process": its own container (engine, stores) over a shared home. */
export function cli(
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
    // Never the person's own Codex model cache.
    codexModelsCache: path.join(home, 'codex-models-cache.json'),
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

export const taskIdFrom = (text: string): string => {
  const match = /task ([a-z0-9][a-z0-9._-]+)/.exec(text);
  if (!match?.[1]) throw new Error(`no task id in:\n${text}`);
  return match[1];
};
