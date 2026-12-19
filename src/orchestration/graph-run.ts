import { realpath } from 'node:fs/promises';
import { devNull } from 'node:os';

import { UNTRUSTED_DATA_RULE, wrapUntrusted } from '../context/framing.js';
import { ContextSanitizer } from '../context/sanitize.js';
import { runAbortable } from '../core/agent/abort.js';
import { executeAgent } from '../core/agent/execute.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import type { AgentRequestInput } from '../core/agent/request.js';
import { HarnessError } from '../core/errors.js';
import { isValidationPlan } from '../validation/authorization.js';
import type { ValidationRunner, ValidationRunReport } from '../validation/runner.js';
import { ApprovalDecisionSchema } from '../workflows/workflow.js';
import { splitNul, type GitClient } from '../workspace/git.js';
import type { RunWorkspace } from '../workspace/lifecycle.js';
import type { WorkspaceManager } from '../workspace/manager.js';
import type { ApprovalHandler } from './approvals.js';
import {
  pathsOverlap,
  scheduleTasks,
  TaskGraphError,
  type GraphConflict,
  type GraphFailure,
  type GraphTask,
  type GraphTaskResult,
  type TaskGraph,
  type TaskGraphOptions,
  type TaskGraphResult,
} from './task-graph.js';

export interface GraphRunDependencies {
  readonly workspaces: Pick<
    WorkspaceManager,
    'create' | 'detect' | 'resolveBase' | 'commit' | 'finalize'
  >;
  readonly git: Pick<GitClient, 'run'>;
  readonly validation: Pick<ValidationRunner, 'run'>;
  readonly agents: AgentRegistry;
  readonly defaultAgent: string | undefined;
  readonly approvals: ApprovalHandler;
}

type ExecutableGraphOptions = TaskGraphOptions & { runId: string; signal: AbortSignal };
type TaskResults = ReadonlyMap<string, GraphTaskResult>;
type Stage = NonNullable<TaskGraphResult['error']>['stage'];
const author = { name: 'orch.ai', email: 'harness@localhost' };

export async function runTaskGraph(
  graph: TaskGraph,
  options: ExecutableGraphOptions,
  deps: GraphRunDependencies,
): Promise<TaskGraphResult> {
  const hasWrites = graph.tasks.some((task) => task.mode === 'write');
  const plan = options.validationPlan;
  if (hasWrites && options.allowWrite !== true) {
    throw new TaskGraphError('WRITE_NOT_ALLOWED', 'Pass allowWrite: true for implementation tasks');
  }
  if (hasWrites && (!isValidationPlan(plan) || plan.commands.length === 0)) {
    throw new TaskGraphError(
      'VALIDATION_REQUIRED',
      'Implementation graphs need an authorized, nonempty validation plan',
    );
  }
  const providers = new Map(
    graph.tasks.map((task) => {
      const id = task.agent ?? deps.defaultAgent;
      if (!id)
        throw new TaskGraphError('CONFIGURATION_ERROR', `No agent configured for "${task.id}"`);
      const provider = deps.agents.get(id);
      if (task.mode === 'write' && !provider.capabilities.writeMode) {
        throw new TaskGraphError(
          'CONFIGURATION_ERROR',
          `Agent "${id}" cannot write for task "${task.id}"`,
        );
      }
      return [task.id, provider];
    }),
  );

  const { signal, runId } = options;
  const canceled = () => signal.aborted;
  const sanitizer = new ContextSanitizer();
  const failure = (error: unknown): GraphFailure => ({
    code: error instanceof HarnessError ? error.code : 'TASK_GRAPH_FAILED',
    message: sanitizer.sanitize(error instanceof Error ? error.message : String(error)).text,
  });
  const conflicts: GraphConflict[] = [];
  if (canceled()) {
    return {
      runId,
      status: 'canceled',
      tasks: new Map(graph.tasks.map(({ id }) => [id, { status: 'canceled' }])),
      conflicts,
    };
  }
  const repository = await deps.workspaces.detect(options.repository);
  const base = await deps.workspaces.resolveBase(repository.root, options.base);
  if (hasWrites && plan && !plan.appliesTo(repository.root)) {
    throw new TaskGraphError(
      'VALIDATION_REQUIRED',
      'Validation plan belongs to a different repository',
    );
  }
  const create = async (description: string): Promise<RunWorkspace> =>
    (await deps.workspaces.create({ repository: repository.root, base, description })).workspace;
  const inspect = async (workspace: RunWorkspace) => {
    const info = await deps.workspaces.detect(workspace.path);
    if (
      !info.isWorktree ||
      info.root !== (await realpath(workspace.path)) ||
      info.branch !== workspace.branch ||
      info.commonDir !== repository.commonDir ||
      !info.headCommit
    ) {
      throw new TaskGraphError(
        'WORKTREE_MISMATCH',
        `Workspace "${workspace.taskId}" changed identity`,
      );
    }
    return { ...info, headCommit: info.headCommit };
  };
  const requireClean = async (workspace: RunWorkspace, commit: string) => {
    const info = await inspect(workspace);
    if (info.status.dirty || info.operationInProgress || info.headCommit !== commit) {
      throw new TaskGraphError(
        'WORKSPACE_CHANGED',
        `Workspace "${workspace.taskId}" no longer matches commit ${commit}`,
      );
    }
  };

  const integrate = async (
    workspace: RunWorkspace,
    tasks: readonly GraphTask[],
    results: TaskResults,
    targetTaskId?: string,
  ) => {
    const applied: { id: string; files: readonly string[] }[] = [];
    let head = base;
    for (const task of tasks) {
      signal.throwIfAborted();
      const result = results.get(task.id);
      if (result?.status !== 'succeeded' || !result.commit) continue;
      await requireClean(workspace, head);
      const overlaps = applied.flatMap((previous) => {
        if (graph.ancestors.get(task.id)?.has(previous.id)) return [];
        const paths = result.files.filter((file) =>
          previous.files.some((other) => pathsOverlap(file, other)),
        );
        return paths.length ? [{ taskId: previous.id, paths }] : [];
      });
      const appliedPatch = await deps.git.run(
        [
          '-c',
          `core.hooksPath=${devNull}`,
          '-c',
          'rerere.enabled=false',
          'cherry-pick',
          '--no-commit',
          result.commit,
        ],
        { cwd: workspace.path, signal, allowFailure: true },
      );
      signal.throwIfAborted();
      const { status } = await inspect(workspace);
      if (appliedPatch.exitCode !== 0 && status.conflicted.length === 0) {
        throw new TaskGraphError(
          'INTEGRATION_FAILED',
          `Could not apply task "${task.id}": ${appliedPatch.stderr.trim()}`,
        );
      }
      if (overlaps.length || status.conflicted.length) {
        const conflict: GraphConflict = {
          workspace,
          sourceTaskId: task.id,
          overlaps,
          unmergedPaths: status.conflicted,
          ...(targetTaskId !== undefined && { targetTaskId }),
        };
        conflicts.push(conflict);
        const resolve = options.resolveConflict;
        const resolution = resolve
          ? await runAbortable<unknown>(() => resolve(structuredClone(conflict), signal), signal)
          : undefined;
        signal.throwIfAborted();
        if (resolution?.kind === 'error') throw resolution.error;
        if (resolution?.kind !== 'value' || resolution.value !== true) {
          throw new TaskGraphError(
            'INTEGRATION_CONFLICT',
            `Task "${task.id}" needs explicit conflict resolution`,
          );
        }
      }
      signal.throwIfAborted();
      const resolved = await inspect(workspace);
      if (resolved.headCommit !== head || resolved.status.conflicted.length > 0) {
        throw new TaskGraphError(
          'INTEGRATION_CONFLICT',
          `Task "${task.id}" has unresolved conflicts or the integration HEAD changed`,
        );
      }
      if (resolved.operationInProgress && resolved.operationInProgress !== 'cherry-pick') {
        throw new TaskGraphError(
          'INTEGRATION_FAILED',
          `Unexpected Git operation: ${resolved.operationInProgress}`,
        );
      }
      head =
        (await deps.workspaces.commit(workspace.taskId, `Integrate task ${task.id}`, { author })) ??
        head;
      await requireClean(workspace, head);
      applied.push({ id: task.id, files: result.files });
    }
    return head;
  };

  const run = async (task: GraphTask, results: TaskResults): Promise<GraphTaskResult> => {
    let workspace: RunWorkspace | undefined;
    try {
      signal.throwIfAborted();
      workspace = await create(task.id);
      const ancestors = graph.ancestors.get(task.id);
      const inherited = graph.tasks.filter((candidate) => ancestors?.has(candidate.id));
      const start = await integrate(workspace, inherited, results, task.id);
      await requireClean(workspace, start);
      signal.throwIfAborted();
      const provider = providers.get(task.id);
      if (!provider) throw new TaskGraphError('CONFIGURATION_ERROR', `No agent for "${task.id}"`);
      const blocks: string[] = [];
      const addContext = (source: string, value: string | undefined) => {
        if (value) blocks.push(wrapUntrusted(sanitizer.sanitize(value).text, { source }));
      };
      addContext('project', options.sharedContext);
      addContext('task', task.context);
      for (const dep of task.dependsOn ?? []) {
        const result = results.get(dep);
        if (result?.status === 'succeeded') addContext(`dependency:${dep}`, result.output);
      }
      const instructions = [task.prompt];
      if (task.mode === 'write') {
        instructions.push(
          'Leave changes in the worktree for the harness to commit. Do not change branches or commits.',
        );
        if (task.writes)
          instructions.push(
            `Modify only these repository-relative files: ${JSON.stringify(task.writes)}.`,
          );
      }
      const request: AgentRequestInput = {
        workingDirectory: workspace.path,
        signal,
        prompt: [...instructions, ...(blocks.length ? [UNTRUSTED_DATA_RULE, ...blocks] : [])].join(
          '\n\n',
        ),
        ...(task.mode !== undefined && { mode: task.mode }),
        ...(task.model !== undefined && { model: task.model }),
        ...(task.timeoutMs !== undefined && { timeoutMs: task.timeoutMs }),
      };
      const response = await executeAgent(provider, request);
      signal.throwIfAborted();
      if (response.status !== 'succeeded')
        throw new TaskGraphError(response.error.code, response.error.message);
      const info = await inspect(workspace);
      if (info.headCommit !== start || info.operationInProgress || info.status.conflicted.length) {
        throw new TaskGraphError(
          'WORKSPACE_CHANGED',
          `Task "${task.id}" changed Git history or left an operation in progress`,
        );
      }
      if (task.mode !== 'write' && info.status.dirty) {
        throw new TaskGraphError(
          'WORKSPACE_CHANGED',
          `Read-only task "${task.id}" modified its workspace`,
        );
      }
      const commit =
        task.mode === 'write'
          ? await deps.workspaces.commit(workspace.taskId, `Task ${task.id}`, { author })
          : undefined;
      const files = commit
        ? splitNul(
            (
              await deps.git.run(
                ['diff', '--name-only', '--no-renames', '-z', start, commit, '--'],
                { cwd: workspace.path, signal },
              )
            ).stdout,
          )
        : [];
      const scope = task.writes;
      const outside = scope ? files.filter((file) => !scope.includes(file)) : [];
      if (outside.length) {
        throw new TaskGraphError(
          'WRITE_SCOPE_EXCEEDED',
          `Task "${task.id}" modified undeclared paths: ${outside.join(', ')}`,
        );
      }
      await requireClean(workspace, commit ?? start);
      signal.throwIfAborted();
      await deps.workspaces.finalize(workspace.taskId, 'succeeded', { cleanup: 'keep' });
      return {
        status: 'succeeded',
        workspace,
        output: response.output,
        files,
        ...(commit && { commit }),
      };
    } catch (error) {
      if (workspace) await preserve(workspace, signal, deps);
      return signal.aborted
        ? { status: 'canceled', ...(workspace && { workspace }) }
        : { status: 'failed', error: failure(error), ...(workspace && { workspace }) };
    }
  };

  const tasks = await scheduleTasks(graph, options.concurrency ?? 1, signal, run);
  const summary = { runId, tasks, conflicts };
  if (canceled()) return { ...summary, status: 'canceled' };
  if ([...tasks.values()].some((task) => task.status !== 'succeeded')) {
    return {
      ...summary,
      status: 'failed',
      error: { stage: 'tasks', code: 'TASKS_FAILED', message: 'One or more tasks failed' },
    };
  }
  if (!plan || ![...tasks.values()].some((task) => task.status === 'succeeded' && task.commit)) {
    return { ...summary, status: 'succeeded' };
  }

  let integration: RunWorkspace | undefined;
  let commit: string | undefined;
  let validation: ValidationRunReport | undefined;
  let stage: Stage = 'integration';
  try {
    integration = await create('graph-integration');
    commit = await integrate(integration, graph.tasks, tasks);
    await requireClean(integration, commit);
    signal.throwIfAborted();
    stage = 'validation';
    validation = await deps.validation.run(plan, { cwd: integration.path, signal, label: runId });
    signal.throwIfAborted();
    if (!validation.passed || validation.canceled) {
      throw new TaskGraphError('VALIDATION_FAILED', 'Integrated changes failed validation');
    }
    await requireClean(integration, commit);
    signal.throwIfAborted();
    stage = 'approval';
    const request = {
      runId,
      workflowId: 'task-graph',
      stepId: 'integration-approval',
      title: 'Approve integrated changes',
      summary: `Integrated commit ${commit} passed ${validation.summary.passed} validation commands.`,
      details: {
        workspace: structuredClone(integration),
        commit,
        validation: structuredClone(validation),
      },
    };
    const approval = await runAbortable(() => deps.approvals(request, signal), signal);
    signal.throwIfAborted();
    const decision = ApprovalDecisionSchema.safeParse(
      approval.kind === 'value' ? approval.value : undefined,
    );
    if (!decision.success || !decision.data.approved || decision.data.deferred) {
      throw new TaskGraphError('APPROVAL_REJECTED', 'Integrated changes were not approved');
    }
    await requireClean(integration, commit);
    signal.throwIfAborted();
    await deps.workspaces.finalize(integration.taskId, 'succeeded', { cleanup: 'keep' });
    return { ...summary, status: 'succeeded', integration, commit, validation };
  } catch (error) {
    if (integration) await preserve(integration, signal, deps);
    return {
      ...summary,
      status: canceled() ? 'canceled' : 'failed',
      ...(integration && { integration }),
      ...(commit && { commit }),
      ...(validation && { validation }),
      ...(!canceled() && { error: { ...failure(error), stage } }),
    };
  }
}

async function preserve(workspace: RunWorkspace, signal: AbortSignal, deps: GraphRunDependencies) {
  // Keep the original error if a workspace is no longer inspectable.
  await deps.workspaces
    .finalize(workspace.taskId, signal.aborted ? 'canceled' : 'failed', { cleanup: 'keep' })
    .catch(() => undefined);
}
