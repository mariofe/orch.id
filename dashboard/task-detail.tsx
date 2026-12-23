import { useEffect, useRef, useState } from 'react';

import type {
  ArchivedOutput,
  Decision,
  DecisionRequest,
  LogLine,
  TaskDetail,
  TaskDiff,
  TaskHandoff,
  TaskRow,
} from '../src/dashboard/types.js';
import { ContextLeft } from './agent-context.js';
import { rowStatus, workflowLabel } from './tasks.js';
import {
  api,
  duration,
  Empty,
  Icon,
  messageOf,
  Notice,
  number,
  pretty,
  shortDate,
  Status,
  timestamp,
  useResource,
} from './ui.js';
import { CostBreakdown, CostRows } from './costs.js';
import { Handoff } from './handoff.js';
import { CheckoutBranch } from './checkout.js';
import { ArchitectureReport } from './architecture-report.js';
import { ReadableOutput, ReportText } from './readable-output.js';

const STAGE_NAMES: Record<string, string> = {
  'final-approval': 'Approval',
  'final-check': 'Final check',
  snapshot: 'Snapshot',
  plan: 'Plan',
  implement: 'Implement',
  validate: 'Validate',
  review: 'Review',
  correct: 'Correct',
  'prepare-correction': 'Prepare correction',
  'review-decision': 'Review decision',
  propose: 'Propose',
  critique: 'Critique',
  revise: 'Revise',
  decide: 'Decision',
  routing: 'Routing',
};
const stageName = (step: string) => STAGE_NAMES[step] ?? step.replaceAll('-', ' ');
/** Deterministic bookkeeping steps: recorded in the execution path, not shown as phases. */
const HIDDEN_STAGES = new Set([
  'snapshot',
  'review-decision',
  'decide',
  'prepare-correction',
  'final-check',
]);
const TABS = ['Overview', 'Activity & output', 'Git diff', 'Validation', 'Review'] as const;

export function DetailPage({
  id,
  revision,
  refresh,
  goBack,
  open,
  implement,
}: {
  id: string;
  revision: number;
  refresh: () => void;
  goBack: () => void;
  /** Shows another task, e.g. the one a retry started. */
  open: (taskId: string) => void;
  /** Opens New task as a feature with this request, in the task's project. */
  implement?: (requirements: string, projectId: string) => void;
}) {
  const resource = useResource<TaskDetail>(`/tasks/${encodeURIComponent(id)}`, revision);
  const [tab, setTab] = useState<(typeof TABS)[number]>('Overview');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function act(action: string, value?: unknown) {
    setError('');
    setBusy(true);
    try {
      const result = await api<TaskRow>(
        `/tasks/${encodeURIComponent(id)}/${action}`,
        'POST',
        value,
      );
      refresh();
      if (action === 'retry') open(result.taskId);
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  const detail = resource?.data;
  if (!detail)
    return (
      <>
        <button type="button" className="back-button" onClick={goBack}>
          <Icon name="arrow" size={16} /> Tasks
        </button>
        {resource?.error ? (
          <Notice>{resource.error}</Notice>
        ) : (
          <Empty icon="clock" title="Loading task" />
        )}
      </>
    );
  const { row, decision } = detail;
  return (
    <>
      <button type="button" className="back-button" onClick={goBack}>
        <Icon name="arrow" size={16} /> Back to tasks
      </button>
      <header className="page-heading detail-heading">
        <div>
          <div className="detail-eyebrow">
            <span className="workflow-tag">{workflowLabel(row.workflow)}</span>
            <Status value={rowStatus(row)} />
          </div>
          <h1>{row.title}</h1>
          <div className="detail-meta">
            <span>
              <Icon name="clock" size={14} /> {shortDate(row.updatedAt)}
            </span>
            {row.branch && (
              <span title="The task's branch">
                <Icon name="branch" size={15} /> Task <code>{row.branch}</code>
              </span>
            )}
            <CheckoutBranch projectId={row.projectId} revision={revision} label="You're on" />
          </div>
        </div>
        <div className="action-group">
          {(row.activity === 'interrupted' ||
            (row.activity === 'awaiting-approval' && !decision)) && (
            <button
              className="button primary"
              type="button"
              disabled={busy}
              onClick={() => {
                void act('resume');
              }}
            >
              <Icon name="play" size={16} /> Resume
            </button>
          )}
          {row.activity === 'finished' &&
            (row.status === 'failed' || row.status === 'canceled') && (
              <button
                className="button primary"
                type="button"
                disabled={busy}
                title={
                  detail.task
                    ? 'Start a new task with the same request, workflow, agents, models and base commit.'
                    : 'Start a new task with the original form settings. If the base was HEAD, use the current commit.'
                }
                onClick={() => {
                  void act('retry');
                }}
              >
                <Icon name="refresh" size={15} /> Retry
              </button>
            )}
          {row.activity !== 'finished' && (
            <button
              className="button"
              type="button"
              disabled={busy}
              onClick={() => {
                void act('cancel');
              }}
            >
              <Icon name="stop" size={15} /> Cancel task
            </button>
          )}
        </div>
      </header>
      {error && <Notice>{error}</Notice>}
      {(row.error ?? detail.run?.error?.message) && (
        <Notice>{row.error ?? detail.run?.error?.message}</Notice>
      )}
      {decision && (
        <ApprovalCard
          request={decision}
          busy={busy}
          decide={(value) => {
            void act('approval', { requestId: decision.id, decision: value });
          }}
        />
      )}
      <WorkflowChart detail={detail} />
      <div className="detail-tabs" aria-label="Task details">
        {TABS.map((item) => (
          <button
            key={item}
            type="button"
            aria-pressed={tab === item}
            className={tab === item ? 'selected' : ''}
            onClick={() => {
              setTab(item);
            }}
          >
            {item}
          </button>
        ))}
      </div>
      {tab === 'Overview' && (
        <>
          {detail.architecture && (
            <ArchitectureReport
              report={detail.architecture}
              {...(implement && {
                implement: (prompt: string) => {
                  implement(prompt, detail.row.projectId);
                },
              })}
            />
          )}
          <RunResult detail={detail} />
          <TaskOverview detail={detail} />
        </>
      )}
      {tab === 'Activity & output' && <Activity detail={detail} />}
      {tab === 'Git diff' && <DiffView id={id} detail={detail} />}
      {tab === 'Validation' && <ValidationView detail={detail} />}
      {tab === 'Review' && <ReviewView detail={detail} />}
    </>
  );
}

function ApprovalCard({
  request,
  busy,
  decide,
}: {
  request: DecisionRequest;
  busy: boolean;
  decide: (value: Decision) => void;
}) {
  return (
    <section className="approval-card" aria-label="Pending approval">
      <div className="approval-title">
        <span className="icon-tile amber">
          <Icon name="shield" />
        </span>
        <div>
          <h2>{request.title}</h2>
          <p>{request.summary}</p>
        </div>
      </div>
      {request.commands && (
        <div className="approval-commands">
          <p>Approval saves trust for this exact set of commands in this repository.</p>
          {request.commands.map((command) => (
            <div key={command.id}>
              <code>{command.display}</code>
              <small>
                Directory: {command.cwd ?? 'repository root'}
                {command.timeoutMs !== undefined
                  ? ` · Timeout: ${duration(command.timeoutMs)}`
                  : ''}
              </small>
              {command.env && <pre>{pretty(command.env)}</pre>}
            </div>
          ))}
        </div>
      )}
      {request.details && (
        <details className="record">
          <summary>Approval details</summary>
          <pre tabIndex={0}>{pretty(request.details)}</pre>
        </details>
      )}
      <div className="action-group approval-actions">
        {request.kind === 'workflow' && (
          <button
            type="button"
            className="button"
            disabled={busy}
            onClick={() => {
              decide('defer');
            }}
          >
            Decide later
          </button>
        )}
        <button
          type="button"
          className="button"
          disabled={busy}
          onClick={() => {
            decide('reject');
          }}
        >
          Reject
        </button>
        <button
          type="button"
          className="button primary"
          disabled={busy}
          onClick={() => {
            decide('approve');
          }}
        >
          <Icon name="check" size={16} /> Approve
        </button>
      </div>
    </section>
  );
}

function WorkflowChart({ detail }: { detail: TaskDetail }) {
  const { row, run, task } = detail;
  const attempts = run?.attempts ?? [];
  const stages = [
    ...new Set([...detail.stages.map(({ id }) => id), ...attempts.map(({ stepId }) => stepId)]),
  ].filter((step) => !HIDDEN_STAGES.has(step));
  if (row.stage && !HIDDEN_STAGES.has(row.stage) && !stages.includes(row.stage)) {
    stages.push(row.stage);
  }
  if (!stages.length) return null;
  return (
    <section className="card workflow-chart" aria-label="Workflow stages">
      <div className="section-heading compact">
        <div>
          <h2>Workflow progress</h2>
          <p>
            {task?.corrections.used
              ? `${task.corrections.used} correction rounds`
              : workflowLabel(row.workflow)}
          </p>
        </div>
        <Icon name="workflow" size={18} />
      </div>
      <ol className="pipeline" tabIndex={0} aria-label="Workflow stages">
        {stages.map((step) => {
          const last = attempts.filter((attempt) => attempt.stepId === step).at(-1);
          const running = step === row.stage && row.activity !== 'finished';
          const state = running
            ? row.status === 'awaiting-approval'
              ? 'waiting'
              : 'active'
            : (last?.status ?? 'idle');
          return (
            <li key={step} className={`stage stage-${state}`}>
              <span className="stage-dot">
                {state === 'succeeded' ? (
                  <Icon name="check" size={13} />
                ) : state === 'failed' ? (
                  <Icon name="x" size={12} />
                ) : (
                  <i />
                )}
              </span>
              <span>{stageName(step)}</span>
              <span className="sr-only"> {state}</span>
            </li>
          );
        })}
      </ol>
      {run && run.transitions.length > 0 && (
        <details className="trace">
          <summary>
            Execution path <span>{run.transitions.length} transitions</span>
          </summary>
          <ol>
            {run.transitions.map((transition, index) => (
              <li key={`${transition.at}-${index}`}>
                <code>
                  {stageName(transition.from)} → {stageName(transition.to)}
                </code>
                <span>{transition.label ?? transition.reason}</span>
                <time>{timestamp(transition.at)}</time>
              </li>
            ))}
          </ol>
        </details>
      )}
    </section>
  );
}

function TaskOverview({ detail }: { detail: TaskDetail }) {
  const { row, task, requirements, usage } = detail;
  return (
    <div className="detail-grid">
      <section className="card content-card">
        <h2>Requirements</h2>
        <p className="preserve">
          {requirements.length > 0 ? requirements : 'No requirements recorded.'}
        </p>
        {task?.acceptanceCriteria.length ? (
          <>
            <h3>Acceptance criteria</h3>
            <ul className="criteria">
              {task.acceptanceCriteria.map((criterion) => (
                <li key={criterion.id}>
                  <code>{criterion.id}</code>
                  <span>{criterion.description}</span>
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {task?.plan && (
          <details className="record">
            <summary>Implementation plan</summary>
            <ReportText text={task.plan.summary} />
            <ReportText text={task.plan.approach} />
            <ol>
              {task.plan.steps.map((step, index) => (
                <li key={index}>{step}</li>
              ))}
            </ol>
            <h4>Affected areas</h4>
            <ul>
              {task.plan.affectedAreas.map(({ path, change, reason }, index) => (
                <li key={index}>
                  <code>{path}</code> · {change}
                  {reason && ` · ${reason}`}
                </li>
              ))}
            </ul>
            {task.plan.risks.length > 0 && (
              <>
                <h4>Risks</h4>
                <ul>
                  {task.plan.risks.map(({ severity, description, mitigation }, index) => (
                    <li key={index}>
                      <strong>{severity}</strong> · {description}
                      {mitigation && ` Mitigation: ${mitigation}`}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </details>
        )}
      </section>
      <section className="card content-card">
        <h2>Run details</h2>
        <dl className="meta-list">
          <div>
            <dt>Task ID</dt>
            <dd>
              <code>{row.taskId}</code>
            </dd>
          </div>
          <div>
            <dt>Base</dt>
            <dd>
              <code>{task?.baseCommit?.slice(0, 12) ?? task?.options.base ?? '—'}</code>
            </dd>
          </div>
          <div>
            <dt>Active duration</dt>
            <dd>{duration(usage.activeMs)}</dd>
          </div>
          <div>
            <dt>Agent calls</dt>
            <dd>{number.format(usage.agentAttempts)}</dd>
          </div>
          <div>
            <dt>Reported tokens</dt>
            <dd>
              {usage.agentAttempts > usage.attemptsWithoutTokens
                ? number.format(usage.tokens)
                : '—'}
            </dd>
          </div>
          {detail.costs ? (
            <CostRows costs={detail.costs} />
          ) : (
            <div>
              <dt>Run cost</dt>
              <dd>—</dd>
            </div>
          )}
        </dl>
        {detail.costs && detail.costs.total.agentCalls > 0 && (
          <CostBreakdown costs={detail.costs} />
        )}
        {detail.agents.length > 0 && (
          <>
            <h3>Est. context tokens left</h3>
            <dl className="meta-list agent-context-list">
              {detail.agents.map((agent) => (
                <div key={agent.id}>
                  <dt>
                    <span>{agent.label ?? agent.id}</span>
                  </dt>
                  <dd>
                    <ContextLeft context={agent.context} />
                  </dd>
                </div>
              ))}
            </dl>
          </>
        )}
        {task && (
          <div className="agent-config-summary">
            {Object.entries(task.options.agents).map(([role, agent]) => (
              <div key={role}>
                <span className="capitalize">{role}</span>
                <code>
                  {detail.agentLabels?.[role] ?? agent}
                  {task.options.models[role] && ` / ${task.options.models[role]}`}
                </code>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}

function RunResult({ detail }: { detail: TaskDetail }) {
  if (detail.row.activity !== 'finished') return null;
  if (detail.row.workflow === 'review' && detail.task?.review)
    return <ReviewView detail={detail} />;
  const output = detail.run?.output;
  const reported = detail.run?.outputs['implement'];
  const corrected = detail.run?.outputs['correct'];
  const text = typeof output === 'string' ? output : typeof reported === 'string' ? reported : '';
  const correction = typeof corrected === 'string' ? corrected.trim() : '';
  if (!text.trim() && !correction && !detail.task?.workspace) return null;
  return (
    <section className="card content-card architecture-report">
      <div className="split">
        <h2>{detail.task?.workspace ? 'Implementation result' : 'Run result'}</h2>
        <Status value={detail.row.status} />
      </div>
      {detail.task?.workspace && (
        <p>
          Task branch <code>{detail.task.workspace.branch}</code>
        </p>
      )}
      {detail.task?.validation && (
        <p>
          Validation {detail.task.validation.passed ? 'passed' : 'failed'}. See the Validation tab
          for command results.
        </p>
      )}
      {detail.task?.review && (
        <p>
          Review <Status value={detail.task.review.verdict} />
        </p>
      )}
      {text && <ReportText text={text} />}
      {correction && (
        <>
          <h3>Correction report</h3>
          <ReportText text={correction} />
        </>
      )}
      {detail.outcome && (
        <p
          className={`final-headline${detail.outcome.attention ? ' accepted-with-changes' : ' accepted'}`}
        >
          <Icon name={detail.outcome.attention ? 'alert' : 'check'} size={16} />
          <strong>{detail.outcome.headline}</strong>
        </p>
      )}
    </section>
  );
}

function groupLogs(logs: readonly LogLine[]): [LogLine, ...LogLine[]][] {
  const groups: [LogLine, ...LogLine[]][] = [];
  for (const log of logs) {
    const previous = groups.at(-1);
    if (
      log.level === 'tool' &&
      previous?.[0].level === 'tool' &&
      previous[0].step === log.step &&
      previous[0].source === log.source &&
      previous[0].text === log.text
    ) {
      previous.push(log);
    } else {
      groups.push([log]);
    }
  }
  return groups;
}

function LogEntry({ log }: { log: LogLine }) {
  return (
    <div className={`log-line log-${log.level}`}>
      <time>{timestamp(log.time)}</time>
      <span>
        {log.source} / {log.step}
      </span>
      <pre>{log.text}</pre>
    </div>
  );
}

function Activity({ detail }: { detail: TaskDetail }) {
  const [follow, setFollow] = useState(true);
  const [filter, setFilter] = useState('all');
  const ref = useRef<HTMLDivElement>(null);
  const archives = useResource<ArchivedOutput[]>(
    detail.archiveCount ? `/tasks/${encodeURIComponent(detail.row.taskId)}/archives` : null,
    detail.archiveCount,
  );
  const logs = detail.logs.filter((log) => filter === 'all' || log.level === filter);
  const last = logs.at(-1)?.id;
  useEffect(() => {
    if (follow && ref.current) ref.current.scrollTop = ref.current.scrollHeight;
  }, [follow, last]);
  const attempts = detail.run?.attempts ?? [];
  const outputs = Object.entries(detail.run?.outputs ?? {});
  return (
    <>
      <section className="card activity-card">
        <div className="section-heading">
          <div>
            <h2>Execution log</h2>
            <p>Latest browser-run events</p>
          </div>
          <div className="action-group">
            <label className="checkbox">
              <input
                type="checkbox"
                checked={follow}
                onChange={(event) => {
                  setFollow(event.target.checked);
                }}
              />{' '}
              Follow
            </label>
            <select
              aria-label="Filter logs"
              value={filter}
              onChange={(event) => {
                setFilter(event.target.value);
              }}
            >
              <option value="all">All events</option>
              <option value="output">Agent output</option>
              <option value="warn">Warnings</option>
            </select>
          </div>
        </div>
        <div className="terminal" role="log" aria-label="Execution log" tabIndex={0} ref={ref}>
          {logs.length ? (
            groupLogs(logs).map(([first, ...rest]) =>
              rest.length ? (
                <details key={first.id} className="log-group">
                  <summary>
                    <time>{timestamp(first.time)}</time> {first.source} / {first.step} {first.text}{' '}
                    × {rest.length + 1}
                  </summary>
                  <LogEntry log={first} />
                  {rest.map((log) => (
                    <LogEntry key={log.id} log={log} />
                  ))}
                </details>
              ) : (
                <LogEntry key={first.id} log={first} />
              ),
            )
          ) : (
            <div className="empty-log">
              No live events. Recorded attempts and outputs appear below.
            </div>
          )}
        </div>
      </section>
      {attempts.length > 0 && (
        <section className="card content-card section-space">
          <h2>Recorded attempts</h2>
          <div className="table-scroll">
            <table>
              <thead>
                <tr>
                  <th>Step</th>
                  <th>Agent</th>
                  <th>Attempt</th>
                  <th>Status</th>
                  <th>Duration</th>
                </tr>
              </thead>
              <tbody>
                {attempts.map((attempt) => (
                  <tr key={`${attempt.stepId}-${attempt.visit}-${attempt.attempt}`}>
                    <td>
                      {stageName(attempt.stepId)}
                      {attempt.failure && <small>{attempt.failure.message}</small>}
                    </td>
                    <td>{attempt.providerLabel ?? attempt.agent?.providerId ?? '—'}</td>
                    <td>{attempt.attempt}</td>
                    <td>
                      <Status value={attempt.status} />
                    </td>
                    <td>
                      {duration(Date.parse(attempt.finishedAt) - Date.parse(attempt.startedAt))}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}
      {(outputs.length > 0 || (archives?.data?.length ?? 0) > 0) && (
        <section className="card content-card section-space">
          <h2>Saved step output</h2>
          {outputs.map(([step, value]) => (
            <details className="record" key={step}>
              <summary>{stageName(step)}</summary>
              <ReadableOutput value={value} />
            </details>
          ))}
          {archives?.data
            ?.filter((archive) => archive.visit > 1)
            .map((archive) => (
              <details className="record" key={`${archive.stepId}-${archive.visit}`}>
                <summary>
                  {stageName(archive.stepId)} · visit {archive.visit}
                </summary>
                <ReadableOutput value={archive.data} />
              </details>
            ))}
        </section>
      )}
    </>
  );
}

function DiffView({ id, detail }: { id: string; detail: TaskDetail }) {
  const [refresh, setRefresh] = useState(0);
  const [copied, setCopied] = useState(false);
  const enabled = detail.task?.workspace != null || detail.row.workflow === 'review';
  const diff = useResource<TaskDiff>(
    enabled ? `/tasks/${encodeURIComponent(id)}/diff` : null,
    refresh,
  );
  const handoff = useResource<TaskHandoff>(
    detail.task?.workspace != null ? `/tasks/${encodeURIComponent(id)}/handoff` : null,
    refresh,
  );
  if (!enabled)
    return (
      <section className="card">
        <Empty icon="branch" title="No task diff">
          <p>A diff is available once the task has a worktree or review snapshot.</p>
        </Empty>
      </section>
    );
  return (
    <>
      {handoff?.data && <Handoff handoff={handoff.data} />}
      <section className="card">
        <div className="section-heading">
          <div>
            <h2>Changes against base</h2>
            <p>
              {diff?.data ? (
                <>
                  {diff.data.changes.summary.filesChanged}{' '}
                  {diff.data.changes.summary.filesChanged === 1 ? 'file' : 'files'}{' '}
                  <span className="positive">+{diff.data.changes.summary.additions}</span>{' '}
                  <span className="negative">−{diff.data.changes.summary.deletions}</span>
                </>
              ) : (
                'Inspect the task branch and worktree.'
              )}
            </p>
          </div>
          <div className="action-group">
            <button
              type="button"
              className="button"
              onClick={() => {
                setRefresh((value) => value + 1);
              }}
            >
              <Icon name="refresh" size={15} /> Refresh
            </button>
            {diff?.data?.diff && (
              <button
                className="button"
                type="button"
                onClick={() => {
                  const patch = diff.data?.diff ?? '';
                  void navigator.clipboard.writeText(patch).then(
                    () => {
                      setCopied(true);
                    },
                    () => {
                      setCopied(false);
                    },
                  );
                }}
              >
                <Icon name="copy" size={15} /> {copied ? 'Copied' : 'Copy patch'}
              </button>
            )}
          </div>
        </div>
        {diff?.error && <Notice>{diff.error}</Notice>}
        {diff?.data && (
          <>
            {diff.data.changes.files.length > 0 && (
              <div className="changed-files">
                {diff.data.changes.files.map((file) => (
                  <div key={file.path}>
                    <Icon name="file" size={14} />
                    <code>{file.path}</code>
                    <span>{file.status}</span>
                  </div>
                ))}
              </div>
            )}
            {diff.data.truncated && (
              <Notice tone="info">
                This patch is truncated. Use the CLI or Git to view the full diff.
              </Notice>
            )}
            {diff.data.diff ? (
              <Patch text={diff.data.diff} />
            ) : (
              <Empty icon="branch" title="No tracked diff">
                <p>Untracked files appear in the file list.</p>
              </Empty>
            )}
          </>
        )}
        {!diff && <Empty icon="clock" title="Loading diff" />}
      </section>
    </>
  );
}

export function Patch({ text }: { text: string }) {
  return (
    <pre className="patch" tabIndex={0} aria-label="Git patch">
      {text.split('\n').map((line, index) => {
        const className =
          line.startsWith('+++') ||
          line.startsWith('---') ||
          line.startsWith('diff ') ||
          line.startsWith('@@')
            ? 'patch-head'
            : line.startsWith('+')
              ? 'patch-add'
              : line.startsWith('-')
                ? 'patch-remove'
                : '';
        return (
          <span key={index} className={className}>
            {line}
            {'\n'}
          </span>
        );
      })}
    </pre>
  );
}

function ValidationView({ detail }: { detail: TaskDetail }) {
  const validation = detail.task?.validation;
  const failures = (detail.run?.attempts ?? []).filter(
    ({ stepId, failure }) => stepId === 'validate' && failure !== undefined,
  );
  const archives = useResource<ArchivedOutput[]>(
    detail.archiveCount ? `/tasks/${encodeURIComponent(detail.row.taskId)}/archives` : null,
    detail.archiveCount,
  );
  const reports = archives?.data?.filter((archive) => archive.stepId === 'validate') ?? [];
  return (
    <section className="card content-card">
      <h2>Validation results</h2>
      {!validation && !failures.length ? (
        <Empty icon="check" title="No validation results">
          <p>Command outcomes appear after validation runs.</p>
        </Empty>
      ) : (
        <>
          {validation && (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Command</th>
                    <th>Kind</th>
                    <th>Result</th>
                    <th>Exit code</th>
                    <th>Diagnostics</th>
                  </tr>
                </thead>
                <tbody>
                  {validation.results.map((result) => (
                    <tr key={result.id}>
                      <td>
                        <code>{result.id}</code>
                      </td>
                      <td>{result.kind}</td>
                      <td>
                        <Status value={result.status} />
                      </td>
                      <td>{result.exitCode ?? '—'}</td>
                      <td>{result.diagnostics}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
          {failures.map((attempt) => (
            <details className="record" key={`${attempt.visit}-${attempt.attempt}`}>
              <summary>Validation failure · visit {attempt.visit}</summary>
              <ReadableOutput value={attempt.failure} />
            </details>
          ))}
          {reports.map((record) => (
            <details className="record" key={record.visit}>
              <summary>Command output · visit {record.visit}</summary>
              <ReadableOutput value={record.data} />
            </details>
          ))}
        </>
      )}
    </section>
  );
}

function ReviewView({ detail }: { detail: TaskDetail }) {
  const review = detail.task?.review;
  if (!review)
    return (
      <section className="card">
        <Empty icon="review" title="No review findings">
          <p>Findings appear after an independent review.</p>
        </Empty>
      </section>
    );
  return (
    <section className="card content-card">
      <div className="split">
        <h2>Review findings</h2>
        <Status value={review.verdict} />
      </div>
      {(detail.task?.corrections.used ?? 0) > 0 && (
        <Notice tone="info">
          This review is of the first round. Its findings went into the correction round, whose
          result is the final one; that round was validated but not reviewed again.
        </Notice>
      )}
      <ReportText text={review.summary} />
      {review.findings.length > 0 ? (
        <ul className="findings">
          {review.findings.map((finding, index) => (
            <li key={index}>
              <div>
                <span className={`severity severity-${finding.severity}`}>{finding.severity}</span>
                <span>{finding.category}</span>
                {finding.file && (
                  <code>
                    {finding.file}
                    {finding.line ? `:${finding.line}` : ''}
                  </code>
                )}
              </div>
              <p>{finding.description}</p>
              {finding.suggestion && <small>{finding.suggestion}</small>}
            </li>
          ))}
        </ul>
      ) : (
        <p className="muted">The reviewer reported no findings.</p>
      )}
      {review.criteria.length > 0 && (
        <>
          <h3>Criteria assessment</h3>
          <ul className="criteria">
            {review.criteria.map((criterion) => (
              <li key={criterion.id}>
                <code>{criterion.id}</code>
                <Status value={criterion.status === 'met' ? 'passed' : criterion.status} />
                <span>{criterion.evidence}</span>
              </li>
            ))}
          </ul>
        </>
      )}
      {detail.reviewConclusion && (
        <p className="review-conclusion">
          <strong>{detail.reviewConclusion}</strong>
        </p>
      )}
    </section>
  );
}
