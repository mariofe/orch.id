import { createHash } from 'node:crypto';

import type { AgentRegistry } from '../core/agent/registry.js';
import {
  authorizeValidation,
  type ValidationApprovalRequest,
  type ValidationApprover,
  type ValidationTrustStore,
} from '../validation/authorization.js';
import type { GitClient } from '../workspace/git.js';
import type { TaskPlans } from './evaluate.js';
import type { BenchmarkResults } from './results.js';
import { readTree, type LoadedSuite, type ResolvedTask } from './suite.js';

export interface TaskAuthorization {
  readonly taskId: string;
  readonly authorized: boolean;
  readonly plans: TaskPlans | null;
  /** What was (or would have been) asked; null when trusted or approved. */
  readonly request: ValidationApprovalRequest | null;
}

/**
 * Authorizes everything a task makes the harness execute: the visible
 * validation and the hidden checks, as one request (trust store, or an
 * approver returning exactly true). Hidden checks are commands from the suite
 * author, not from an agent, but they still run code, so they are shown.
 */
export async function authorizeBenchmarkTask(options: {
  readonly suite: LoadedSuite;
  readonly task: ResolvedTask;
  readonly trustStore?: ValidationTrustStore;
  readonly approve?: ValidationApprover;
}): Promise<TaskAuthorization> {
  const { task } = options.task;
  const hidden = task.hidden.checks.map(({ purpose: _purpose, ...command }) => command);
  const auth = await authorizeValidation({
    repositoryRoot: options.task.repository,
    commands: [...task.validation.commands, ...hidden],
    source: 'benchmark',
    origin: `${options.suite.file} (task ${task.id})`,
    ...(options.trustStore && { trustStore: options.trustStore }),
    ...(options.approve && { approve: options.approve }),
  });
  if (!auth.authorized) {
    return { taskId: task.id, authorized: false, plans: null, request: auth.request };
  }
  const plans: TaskPlans = {
    visible: auth.plan.select({
      only: task.validation.commands.map((c) => c.id),
      failFast: task.validation.failFast,
    }),
    hidden: hidden.length > 0 ? auth.plan.select({ only: hidden.map((c) => c.id) }) : null,
  };
  return { taskId: task.id, authorized: true, plans, request: null };
}

export interface SuiteCheck {
  readonly taskId: string;
  readonly problems: readonly string[];
  readonly notes: readonly string[];
}

/**
 * Static checks that execute nothing but read-only Git: the starting commit
 * exists in the source repository, and no hidden file is already in that
 * commit (agents would see it). A hidden file whose path exists in the commit
 * with other content only replaces that file during evaluation (a note).
 */
export async function checkSuite(git: GitClient, suite: LoadedSuite): Promise<SuiteCheck[]> {
  const checks: SuiteCheck[] = [];
  for (const resolved of suite.tasks) {
    const problems: string[] = [];
    const notes: string[] = [];
    const { task } = resolved;
    const commit = await git
      .output(['rev-parse', '--verify', '--quiet', `${task.commit}^{commit}`], resolved.repository)
      .then((s) => s.trim())
      .catch(() => '');
    if (!commit.startsWith(task.commit)) {
      problems.push(`commit ${task.commit} is not in ${resolved.repository}`);
    } else if (resolved.hiddenFiles !== null) {
      for (const [relative, content] of await readTree(resolved.hiddenFiles)) {
        const inCommit = await git
          .output(
            ['rev-parse', '--verify', '--quiet', `${commit}:${relative}`],
            resolved.repository,
          )
          .then((s) => s.trim())
          .catch(() => '');
        if (inCommit === '') continue;
        if (inCommit === blobId(content)) {
          problems.push(`hidden file ${relative} is in the starting commit: agents can read it`);
        } else {
          notes.push(`hidden file ${relative} replaces the repository's version during evaluation`);
        }
      }
    }
    if (task.hidden.checks.length === 0) {
      notes.push(
        'no hidden checks: only the visible validation and its mapped criteria are scored',
      );
    }
    const unchecked = task.acceptanceCriteria.filter((c) => c.checks.length === 0).map((c) => c.id);
    if (unchecked.length > 0) {
      notes.push(
        `criteria without checks (${unchecked.join(', ')}) are not scored deterministically`,
      );
    }
    if (!task.hidden.checks.some((c) => c.purpose === 'regression')) {
      notes.push(
        'no regression checks: regressions can only show up as failing visible validation',
      );
    }
    checks.push({ taskId: task.id, problems, notes });
  }
  return checks;
}

/** Versions and availability of the providers, for the results' environment. */
export async function benchmarkEnvironment(
  agents: AgentRegistry,
  harnessVersion: string,
): Promise<BenchmarkResults['environment']> {
  const providers: BenchmarkResults['environment']['providers'] = [];
  for (const provider of agents.list()) {
    if (!provider.checkHealth) {
      providers.push({ id: provider.id, version: null, available: true });
      continue;
    }
    const health = await provider.checkHealth().catch(() => undefined);
    providers.push({
      id: provider.id,
      version: health?.version ?? null,
      available: health?.available ?? false,
    });
  }
  return {
    harnessVersion,
    node: process.version,
    platform: `${process.platform}-${process.arch}`,
    providers,
  };
}

/** Git's object id of a blob with this content (SHA-1 repositories). */
function blobId(content: Buffer): string {
  return createHash('sha1')
    .update(`blob ${String(content.length)}\0`)
    .update(content)
    .digest('hex');
}
