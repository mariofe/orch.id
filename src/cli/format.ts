import { formatDuration } from '../config/settings.js';
import type { WorkflowRunResult } from '../orchestration/orchestrator.js';
import type { WorkflowRunState } from '../persistence/run-store.js';
import type { ChangeSet } from '../workspace/changes.js';
import { architectOutcome } from '../workflows/architect/outcome.js';
import { developmentOutcome, reviewConclusion } from '../workflows/feature/outcome.js';
import type { ArchitectResult } from '../workflows/architect/schemas.js';
import type { FeatureResult, Review } from '../workflows/feature/schemas.js';
import type { FeatureTaskState } from '../workflows/feature/task-state.js';
import type { DevelopmentResult } from '../workflows/feature/workflow.js';
import type { ReviewResult } from '../workflows/review/workflow.js';
import type { TaskSummary } from '../workflows/tasks.js';
import { firstLine, indent } from './shared.js';

export function taskIdOf(result: WorkflowRunResult<unknown>): string {
  return result.state.workspace?.taskId ?? result.runId;
}

function runTime(state: WorkflowRunState): string {
  const end = state.finishedAt ?? state.updatedAt;
  return formatDuration(Math.max(0, Date.parse(end) - Date.parse(state.createdAt)));
}

export function formatDevelopmentSuccess(
  kind: string,
  result: WorkflowRunResult<FeatureResult | DevelopmentResult> & { status: 'succeeded' },
): string {
  const o = result.output;
  const lines = [
    `✓ ${kind} succeeded: task ${o.taskId} (${runTime(result.state)})`,
    `  Branch       ${o.branch}`,
    `  Worktree     ${result.state.workspace?.path ?? '?'}`,
    `  Changes      ${String(o.changes.summary.filesChanged)} file(s), +${String(o.changes.summary.additions)}/-${String(o.changes.summary.deletions)} at ${o.headCommit.slice(0, 12)} (base ${o.baseCommit.slice(0, 12)})`,
    `  Validation   ${o.validation ? `passed (${o.validation.results.map((r) => r.id).join(', ')})` : 'not run'}`,
  ];
  if (o.review)
    lines.push(
      `  Review       ${o.review.verdict}${o.corrections > 0 ? ' (of the first round)' : ''}: ${firstLine(o.review.summary, 120)}`,
    );
  if (kind !== 'quick') lines.push(`  Corrections  ${String(o.corrections)}`);
  if (o.approval) lines.push(`  Approved by  ${o.approval.approver ?? 'yes'}`);
  lines.push(
    '',
    developmentOutcome({
      status: 'succeeded',
      branch: o.branch,
      validationPassed: o.validation ? o.validation.passed : null,
      review: o.review ?? null,
      corrections: o.corrections,
    }).headline,
    '',
    `Inspect: harness diff ${o.taskId}`,
    `Merge:   git merge ${o.branch}   (nothing was merged or pushed)`,
  );
  return `${lines.join('\n')}\n`;
}

/** Explains a run that did not succeed, with the next useful commands. */
export function formatUnfinished(kind: string, result: WorkflowRunResult<unknown>): string {
  const taskId = taskIdOf(result);
  const hasWorktree = result.state.workspace !== undefined;
  switch (result.status) {
    case 'awaiting-approval':
      return [
        `⏸ ${kind} is waiting for your approval: task ${taskId}`,
        ...(hasWorktree ? [`Inspect: harness diff ${taskId}`] : []),
        `Approve: harness resume ${taskId}            (asks at the terminal)`,
        `     or: harness resume ${taskId} --approve  (after you inspected it)`,
        `Discard: harness cancel ${taskId}`,
        '',
      ].join('\n');
    case 'canceled':
      return [
        `■ ${kind} canceled: task ${taskId}`,
        ...(hasWorktree
          ? [
              `The worktree is kept: ${result.state.workspace.path}`,
              `Inspect: harness diff ${taskId}`,
            ]
          : []),
        '',
      ].join('\n');
    case 'failed': {
      const error = result.error;
      const lines = [
        `✗ ${kind} failed: task ${taskId}`,
        `  [${error.code}]${error.stepId === undefined ? '' : ` at ${error.stepId}`}: ${error.message}`,
      ];
      const hint = hintFor(error.code);
      if (hint) lines.push(`  ${hint}`);
      if (hasWorktree) {
        lines.push(`The worktree is kept for inspection: ${result.state.workspace.path}`);
        lines.push(`Inspect: harness diff ${taskId}`);
      }
      lines.push(`Details: harness status ${taskId}`, '');
      return lines.join('\n');
    }
    case 'succeeded':
      return `✓ ${kind} succeeded: task ${taskId}\n`;
  }
}

function hintFor(code: string): string | undefined {
  switch (code) {
    case 'STEP_LIMIT_EXCEEDED':
      return 'The one correction round did not fix it. Fix it by hand in the worktree, or retry the task.';
    case 'APPROVAL_REJECTED':
      return 'Nothing was merged. The branch stays for reference.';
    case 'AUTHENTICATION_FAILED':
    case 'PROVIDER_UNAVAILABLE':
      return 'Check the provider with: harness doctor';
    case 'RATE_LIMITED':
      return 'The provider is rate limiting. Try again later or pick another provider with --provider.';
    case 'TIMEOUT':
      return 'A step ran out of time. Raise the limit with --timeout (or --validation-timeout).';
    case 'INVALID_OUTPUT':
      return 'The agent kept answering in the wrong format. Try another model or provider.';
    case 'BUDGET_EXCEEDED':
      return 'The task used up its budget. Start it again with a larger one (--max-attempts, --max-duration, --max-tokens, --max-cost), within routing.limits.';
    default:
      return undefined;
  }
}

export function formatReviewResult(result: ReviewResult): string {
  const r = result.review;
  const lines = [
    `Review of ${String(result.changes.summary.filesChanged)} file(s), +${String(result.changes.summary.additions)}/-${String(result.changes.summary.deletions)} against ${result.baseCommit.slice(0, 12)}`,
    '',
    `Verdict: ${r.verdict === 'approve' ? 'approve' : 'changes requested'}`,
    '',
    r.summary,
    ...findingLines(r),
    '',
    reviewConclusion(r),
  ];
  return `${lines.join('\n')}\n`;
}

function findingLines(r: Review): string[] {
  if (r.findings.length === 0) return ['', 'No findings.'];
  const order = ['blocker', 'major', 'minor', 'nit'];
  const sorted = [...r.findings].sort(
    (a, b) => order.indexOf(a.severity) - order.indexOf(b.severity),
  );
  return [
    '',
    'Findings:',
    ...sorted.flatMap((f) => [
      `  [${f.severity}] ${f.file === '' ? '(general)' : `${f.file}${f.line === null ? '' : `:${String(f.line)}`}`}  ${f.category}`,
      indent(f.description, '      '),
      ...(f.suggestion === '' ? [] : [indent(`Suggestion: ${f.suggestion}`, '      ')]),
    ]),
  ];
}

export function formatArchitectSummary(result: ArchitectResult, taskId: string): string {
  const blocking = result.critique.concerns.filter((c) => c.severity !== 'minor').length;
  return [
    result.accepted
      ? `✓ Proposal accepted by the critic after ${String(result.revisions)} revision(s): task ${taskId}`
      : `! ${String(blocking)} blocker/major concern(s) remain after ${String(result.revisions)} revision(s): task ${taskId}`,
    architectOutcome(result).headline,
    'The report ends with the final solution and a prompt to implement it.',
    'No application code was modified (all steps ran read-only).',
    '',
  ].join('\n');
}

const ACTIVITY: Record<TaskSummary['activity'], string> = {
  running: 'running',
  interrupted: 'interrupted',
  'awaiting-approval': 'waiting for approval',
  finished: '',
};

export function formatTaskTable(rows: readonly TaskSummary[]): string {
  if (rows.length === 0)
    return 'No tasks yet. Start one with: harness quick "…", fix, feature, review or architect\n';
  const active = rows.filter((r) => r.activity !== 'finished');
  const done = rows.filter((r) => r.activity === 'finished');
  const line = (r: TaskSummary) => {
    const state = r.activity === 'finished' ? r.status : ACTIVITY[r.activity];
    const where = r.stage === null ? '' : ` at ${r.stage}`;
    return `  ${r.taskId.padEnd(40)} ${r.workflow.padEnd(9)} ${(state + where).padEnd(30)} ${r.updatedAt.slice(0, 16).replace('T', ' ')}  ${r.title}`;
  };
  const out: string[] = [];
  if (active.length > 0) out.push('Active', ...active.map(line));
  if (done.length > 0) out.push(...(active.length > 0 ? [''] : []), 'Completed', ...done.map(line));
  const resumable = active.filter((r) => r.activity !== 'running');
  if (resumable.length > 0)
    out.push('', `Resume with: harness resume <task>   (${String(resumable.length)} resumable)`);
  return `${out.join('\n')}\n`;
}

export function formatTaskDetail(
  task: FeatureTaskState,
  summary: TaskSummary | undefined,
  state: WorkflowRunState | undefined,
): string {
  const lines = [
    `Task       ${task.taskId}`,
    `Workflow   ${task.options.workflow}`,
    `Status     ${summary ? (summary.activity === 'finished' ? summary.status : `${ACTIVITY[summary.activity]} (${summary.status})`) : task.status}${summary?.holder ? `, pid ${String(summary.holder.pid)}` : ''}`,
    `Title      ${task.requirements.title ?? firstLine(task.requirements.text, 100)}`,
  ];
  if (task.stage !== null && task.final === null) lines.push(`Stage      ${task.stage}`);
  if (task.completedStages.length > 0) lines.push(`Completed  ${task.completedStages.join(', ')}`);
  if (task.workspace) {
    lines.push(`Branch     ${task.workspace.branch}`, `Worktree   ${task.workspace.path}`);
  }
  if (task.baseCommit !== null) lines.push(`Base       ${task.baseCommit.slice(0, 12)}`);
  lines.push(
    `Agents     ${Object.entries(task.options.agents)
      .map(
        ([role, id]) =>
          `${role}=${id}${task.options.models[role] ? `(${task.options.models[role]})` : ''}`,
      )
      .join(', ')}`,
  );
  if (task.validation) {
    lines.push(
      `Validation ${task.validation.passed ? 'passed' : 'failed'}: ${task.validation.results.map((r) => `${r.id} ${r.status}`).join(', ')}`,
    );
  }
  if (task.review)
    lines.push(`Review     ${task.review.verdict}: ${firstLine(task.review.summary, 100)}`);
  if (
    task.options.workflow === 'fix' ||
    task.options.workflow === 'feature' ||
    task.corrections.used > 0
  ) {
    lines.push(`Corrections ${String(task.corrections.used)} of ${String(task.corrections.max)}`);
    for (const round of task.corrections.rounds)
      lines.push(`  round ${String(round.attempt)}: ${firstLine(round.summary, 110)}`);
  }
  if (task.compactions.length > 0) lines.push(`Compactions ${String(task.compactions.length)}`);
  if (task.final?.error)
    lines.push(`Error      [${task.final.error.code}] ${firstLine(task.final.error.message, 160)}`);
  if (state) lines.push(`Started    ${state.createdAt}`, `Updated    ${state.updatedAt}`);
  return `${lines.join('\n')}\n`;
}

export function formatChanges(changes: ChangeSet): string {
  const s = changes.summary;
  const lines = [
    `${String(s.filesChanged)} file(s), +${String(s.additions)}/-${String(s.deletions)}, ${String(s.commitsAhead)} commit(s) ahead of ${changes.baseCommit.slice(0, 12)}${s.uncommitted ? ', with uncommitted changes' : ''}`,
    ...changes.files.map(
      (f) =>
        `  ${f.status.padEnd(9)} ${f.path}${f.previousPath === undefined ? '' : ` (from ${f.previousPath})`}  +${String(f.additions ?? '?')}/-${String(f.deletions ?? '?')}`,
    ),
  ];
  return `${lines.join('\n')}\n`;
}
