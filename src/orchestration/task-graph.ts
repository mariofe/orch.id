import { HarnessError } from '../core/errors.js';
import type { AgentExecutionMode } from '../core/agent/request.js';
import type { ValidationPlan } from '../validation/authorization.js';
import type { ValidationRunReport } from '../validation/runner.js';
import type { RunWorkspace } from '../workspace/lifecycle.js';
import type { ApprovalHandler } from './approvals.js';

export interface GraphTask {
  readonly id: string;
  readonly dependsOn?: readonly string[];
  readonly prompt: string;
  readonly context?: string;
  readonly mode?: AgentExecutionMode;
  readonly agent?: string;
  readonly model?: string;
  readonly timeoutMs?: number;
  /** Exact repository-relative file paths. Omit to run this writer exclusively. */
  readonly writes?: readonly string[];
}

export interface GraphConflict {
  readonly workspace: RunWorkspace;
  /** Present while assembling a task's prerequisite changes. */
  readonly targetTaskId?: string;
  readonly sourceTaskId: string;
  readonly overlaps: readonly { taskId: string; paths: readonly string[] }[];
  readonly unmergedPaths: readonly string[];
}

export interface TaskGraphOptions {
  readonly repository: string;
  readonly base: string;
  readonly concurrency?: number;
  readonly allowWrite?: boolean;
  readonly sharedContext?: string;
  readonly signal?: AbortSignal;
  readonly runId?: string;
  readonly validationPlan?: ValidationPlan;
  readonly approvals?: ApprovalHandler;
  /** Resolve conflicts in the given worktree and stage any unmerged paths before returning true. */
  readonly resolveConflict?: (
    conflict: GraphConflict,
    signal: AbortSignal,
  ) => boolean | Promise<boolean>;
}

export interface GraphFailure {
  readonly code: string;
  readonly message: string;
}

export type GraphTaskResult =
  | {
      readonly status: 'succeeded';
      readonly workspace: RunWorkspace;
      readonly output: string;
      readonly commit?: string;
      readonly files: readonly string[];
    }
  | { readonly status: 'failed'; readonly error: GraphFailure; readonly workspace?: RunWorkspace }
  | { readonly status: 'canceled'; readonly workspace?: RunWorkspace }
  | { readonly status: 'blocked'; readonly dependencies: readonly string[] };

export interface TaskGraphResult {
  readonly runId: string;
  readonly status: 'succeeded' | 'failed' | 'canceled';
  readonly tasks: ReadonlyMap<string, GraphTaskResult>;
  readonly conflicts: readonly GraphConflict[];
  readonly integration?: RunWorkspace;
  readonly commit?: string;
  readonly validation?: ValidationRunReport;
  readonly error?: GraphFailure & {
    readonly stage: 'tasks' | 'integration' | 'validation' | 'approval';
  };
}

export class TaskGraphError extends HarnessError {}

export interface TaskGraph {
  readonly tasks: readonly GraphTask[];
  readonly ancestors: ReadonlyMap<string, ReadonlySet<string>>;
}

export function prepareTaskGraph(input: readonly GraphTask[], concurrency: number): TaskGraph {
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new TaskGraphError('INVALID_TASK_GRAPH', 'Concurrency must be a positive integer');
  }
  if (input.length === 0) {
    throw new TaskGraphError('INVALID_TASK_GRAPH', 'A task graph must have at least one task');
  }
  const tasks = new Map<string, GraphTask>();
  for (const task of input) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(task.id) || tasks.has(task.id)) {
      throw new TaskGraphError('INVALID_TASK_GRAPH', `Invalid or duplicate task id "${task.id}"`);
    }
    const writes = task.writes ? [...task.writes] : undefined;
    if (
      writes !== undefined &&
      (task.mode !== 'write' || writes.length === 0 || writes.some(invalidPath))
    ) {
      throw new TaskGraphError('INVALID_TASK_GRAPH', `Invalid write scope for task "${task.id}"`);
    }
    tasks.set(task.id, {
      ...task,
      dependsOn: [...new Set(task.dependsOn)],
      ...(writes && { writes }),
    });
  }

  const children = new Map<string, GraphTask[]>();
  const pending = new Map<string, number>();
  for (const task of tasks.values()) {
    const dependencies = task.dependsOn ?? [];
    pending.set(task.id, dependencies.length);
    for (const dep of dependencies) {
      if (!tasks.has(dep)) {
        throw new TaskGraphError(
          'INVALID_TASK_GRAPH',
          `Task "${task.id}" depends on unknown task "${dep}"`,
        );
      }
      const dependents = children.get(dep) ?? [];
      dependents.push(task);
      children.set(dep, dependents);
    }
  }

  const ordered = [...tasks.values()].filter((task) => pending.get(task.id) === 0);
  const ancestors = new Map<string, ReadonlySet<string>>();
  for (const task of ordered) {
    const inherited = new Set<string>();
    for (const dep of task.dependsOn ?? []) {
      inherited.add(dep);
      for (const ancestor of ancestors.get(dep) ?? []) inherited.add(ancestor);
    }
    ancestors.set(task.id, inherited);
    for (const child of children.get(task.id) ?? []) {
      const remaining = (pending.get(child.id) ?? 0) - 1;
      pending.set(child.id, remaining);
      if (remaining === 0) ordered.push(child);
    }
  }
  if (ordered.length !== tasks.size) {
    throw new TaskGraphError('INVALID_TASK_GRAPH', 'Task dependencies contain a cycle');
  }
  return { tasks: ordered, ancestors };
}

function invalidPath(file: string): boolean {
  return (
    file.includes('\\') ||
    file.includes('\0') ||
    file
      .split('/')
      .some((part) => part === '' || part === '.' || part === '..' || part.toLowerCase() === '.git')
  );
}

export function pathsOverlap(left: string, right: string): boolean {
  const a = left.normalize('NFC').toLowerCase();
  const b = right.normalize('NFC').toLowerCase();
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

function canRunTogether(left: GraphTask, right: GraphTask): boolean {
  if (left.mode !== 'write' || right.mode !== 'write') return true;
  return (
    !!left.writes &&
    !!right.writes &&
    !left.writes.some((file) => right.writes?.some((other) => pathsOverlap(file, other)))
  );
}

export async function scheduleTasks(
  graph: TaskGraph,
  concurrency: number,
  signal: AbortSignal,
  run: (task: GraphTask, results: ReadonlyMap<string, GraphTaskResult>) => Promise<GraphTaskResult>,
): Promise<ReadonlyMap<string, GraphTaskResult>> {
  const results = new Map<string, GraphTaskResult>();
  const running = new Map<GraphTask, Promise<void>>();
  for (;;) {
    for (const task of graph.tasks) {
      if (running.has(task) || results.has(task.id)) continue;
      if (signal.aborted) {
        results.set(task.id, { status: 'canceled' });
        continue;
      }
      const dependencies = task.dependsOn ?? [];
      if (dependencies.some((dep) => !results.has(dep))) continue;
      const failed = dependencies.filter((dep) => results.get(dep)?.status !== 'succeeded');
      if (failed.length > 0) {
        results.set(task.id, { status: 'blocked', dependencies: failed });
        continue;
      }
      if (
        running.size >= concurrency ||
        [...running.keys()].some((other) => !canRunTogether(task, other))
      )
        continue;
      const execution = run(task, results).then((result) => {
        results.set(task.id, result);
        running.delete(task);
      });
      running.set(task, execution);
    }
    if (running.size === 0) break;
    await Promise.race(running.values());
  }
  const ordered = new Map<string, GraphTaskResult>();
  for (const task of graph.tasks) {
    const result = results.get(task.id);
    if (!result)
      throw new TaskGraphError('TASK_GRAPH_FAILED', `Missing result for task "${task.id}"`);
    ordered.set(task.id, result);
  }
  return ordered;
}
