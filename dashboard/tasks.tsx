import { useRef, useState, type SubmitEvent, type RefObject } from 'react';

import { commonEfforts, EffortChoice, EffortLegend } from './effort.js';
import { ModelSummary } from './models.js';
import { PromptSkills, useProjectSkills, useSkillAutocomplete } from './skills.js';
import type {
  ModelSettings,
  Overview,
  Project,
  TaskRequest,
  TaskRow,
  WorkflowKind,
} from '../src/dashboard/types.js';
import {
  api,
  Dialog,
  formText,
  Icon,
  messageOf,
  Notice,
  shortDate,
  Status,
  type IconName,
} from './ui.js';

export const workflows = {
  quick: { name: 'Quick edit', description: 'One agent makes a focused change.', icon: 'zap' },
  fix: { name: 'Fix a bug', description: 'Implement, validate, and correct.', icon: 'fix' },
  feature: {
    name: 'Build a feature',
    description: 'Plan, implement, review, correct once if needed, and approve.',
    icon: 'workflow',
  },
  review: {
    name: 'Review changes',
    description: 'Get an independent, read-only review.',
    icon: 'review',
  },
  architect: {
    name: 'Architecture',
    description: 'Develop and critique a proposal.',
    icon: 'layers',
  },
} satisfies Record<WorkflowKind, { name: string; description: string; icon: IconName }>;

export function workflowLabel(kind: string): string {
  return (
    Object.entries(workflows).find(([id]) => id === kind)?.[1].name ??
    (kind === 'auto' ? 'Automatic' : kind)
  );
}

export function rowStatus(row: TaskRow): string {
  return row.activity === 'interrupted' ? 'interrupted' : row.status;
}

type Filter = 'all' | 'active' | 'approval' | 'completed';

export function TasksPage({
  overview,
  scope,
  searchRef,
  create,
  select,
  addProject,
}: {
  overview: Overview | undefined;
  scope: Project | undefined;
  searchRef: RefObject<HTMLInputElement | null>;
  create: (kind?: WorkflowKind) => void;
  select: (id: string) => void;
  addProject: () => void;
}) {
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const tasks = overview?.tasks ?? [];
  const active = tasks.filter(
    (task) => task.activity === 'running' && task.status !== 'awaiting-approval',
  ).length;
  const approvals = tasks.filter((task) => task.status === 'awaiting-approval').length;
  const completed = tasks.filter((task) => task.status === 'succeeded').length;
  const filters = [
    { id: 'all', label: 'All', count: tasks.length },
    { id: 'active', label: 'Active', count: active },
    { id: 'approval', label: 'Approval', count: approvals },
    { id: 'completed', label: 'Completed', count: completed },
  ] satisfies { id: Filter; label: string; count: number }[];
  const visible = tasks.filter((task) => {
    const matches =
      !query.trim() ||
      [task.title, task.taskId, task.branch ?? '', workflowLabel(task.workflow)].some((value) =>
        value.toLowerCase().includes(query.trim().toLowerCase()),
      );
    if (!matches) return false;
    if (filter === 'active')
      return task.activity === 'running' && task.status !== 'awaiting-approval';
    if (filter === 'approval') return task.status === 'awaiting-approval';
    if (filter === 'completed') return task.status === 'succeeded';
    return true;
  });
  const start = (
    <ul className="plain-list workflow-list" aria-label="Start a workflow">
      {(Object.keys(workflows) as WorkflowKind[]).map((kind) => (
        <li key={kind}>
          <button
            type="button"
            className="workflow-option"
            onClick={() => {
              create(kind);
            }}
          >
            <strong>{workflows[kind].name}</strong>
            <span>{workflows[kind].description}</span>
          </button>
        </li>
      ))}
    </ul>
  );
  return (
    <>
      <header className="page-heading">
        <h1>{scope ? `Tasks in ${scope.name}` : 'Tasks'}</h1>
        <button
          type="button"
          className="button primary"
          aria-keyshortcuts="N"
          onClick={() => {
            create();
          }}
        >
          New task <kbd aria-hidden="true">N</kbd>
        </button>
      </header>
      {tasks.length > 0 && (
        <div className="task-tools">
          <div className="filters" aria-label="Filter tasks">
            {filters.map((tab) => (
              <button
                key={tab.id}
                type="button"
                className={filter === tab.id ? 'selected' : ''}
                aria-pressed={filter === tab.id}
                onClick={() => {
                  setFilter(tab.id);
                }}
              >
                {tab.label} <span>{tab.count}</span>
              </button>
            ))}
          </div>
          <label className="search-field">
            <Icon name="search" size={15} />
            <input
              type="search"
              ref={searchRef}
              value={query}
              onChange={(event) => {
                setQuery(event.target.value);
              }}
              placeholder="Search"
              aria-label="Search tasks"
              aria-keyshortcuts="/"
            />
            <kbd aria-hidden="true">/</kbd>
          </label>
        </div>
      )}
      {visible.length > 0 ? (
        <ul className="plain-list task-list" aria-label="Tasks">
          {visible.map((row) => (
            <li key={row.taskId}>
              <button
                type="button"
                className="task-row"
                onClick={() => {
                  select(row.taskId);
                }}
              >
                <span className="task-row-title">
                  <strong>{row.title}</strong>
                  <small>
                    {workflowLabel(row.workflow)}
                    {!scope &&
                      ` · ${overview?.projects.find(({ id }) => id === row.projectId)?.name ?? ''}`}
                    {row.branch && ` · ${row.branch}`}
                  </small>
                </span>
                <Status value={rowStatus(row)} />
                <time dateTime={row.updatedAt}>{shortDate(row.updatedAt)}</time>
              </button>
            </li>
          ))}
        </ul>
      ) : !overview ? (
        <p className="muted">Loading…</p>
      ) : tasks.length ? (
        <p className="muted">
          No tasks match.{' '}
          <button
            className="text-button link"
            type="button"
            onClick={() => {
              setQuery('');
              setFilter('all');
            }}
          >
            Clear the filter
          </button>
        </p>
      ) : overview.projects.length ? (
        <section className="first-run">
          <p>No tasks yet. Pick a workflow to start one.</p>
          {start}
        </section>
      ) : (
        <section className="first-run">
          <p>Add a local Git repository to start your first task.</p>
          <button type="button" className="button primary" onClick={addProject}>
            Add project
          </button>
        </section>
      )}
    </>
  );
}

function configuredModel(models: ModelSettings | undefined, providerId: string | undefined) {
  const provider = models?.providers.find((p) => p.id === providerId);
  if (!provider) return 'Use configured model';
  return `Configured: ${provider.model ?? 'CLI default'}`;
}

export function NewTask({
  overview,
  modelSettings,
  preset,
  projectId,
  initialRequirements,
  onClose,
  onCreated,
}: {
  overview: Overview;
  modelSettings: ModelSettings | undefined;
  preset: WorkflowKind | undefined;
  projectId: string;
  /** Prefills the request, e.g. with an architect run's implementation prompt. */
  initialRequirements?: string | undefined;
  onClose: () => void;
  onCreated: (row: TaskRow) => void;
}) {
  // orch.id's own checkout is shown but never changed from the dashboard.
  const editable = overview.projects.filter(({ harness }) => harness !== true);
  const [selectedProject, setSelectedProject] = useState(() =>
    editable.some(({ id }) => id === projectId) ? projectId : (editable[0]?.id ?? ''),
  );
  const [requirements, setRequirements] = useState(initialRequirements ?? '');
  const [checkout, setCheckout] = useState('default');
  const [kind, setKind] = useState<TaskRequest['workflow']>(preset ?? 'auto');
  const writes = kind !== 'architect' && kind !== 'review';
  const [agents, setAgents] = useState<Record<string, string>>({});
  const [models, setModels] = useState<Record<string, string>>({});
  const [efforts, setEfforts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const requirementsInput = useRef<HTMLTextAreaElement>(null);
  const skills = useProjectSkills(selectedProject || undefined);
  const complete = useSkillAutocomplete({
    skills: skills?.data,
    value: requirements,
    onChange: setRequirements,
    textarea: requirementsInput,
  });
  const roles =
    kind === 'auto' ? [...new Set(Object.values(overview.roles).flat())] : overview.roles[kind];
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const title = formText(form, 'title');
    const base = formText(form, 'base');
    const keep = (values: Record<string, string>) =>
      Object.fromEntries(
        roles.flatMap((role) => (values[role]?.trim() ? [[role, values[role].trim()]] : [])),
      );
    const input: TaskRequest = {
      projectId: formText(form, 'project'),
      requirements: formText(form, 'requirements'),
      workflow: kind,
      ...(title && { title }),
      ...(base && { base }),
      ...(writes && checkout === 'worktree' && { projectCheckout: false }),
      ...(writes && checkout === 'current' && { stayOnBranch: true }),
      settings: {
        agents: keep(agents),
        models: keep(models),
        efforts: keep(efforts) as TaskRequest['settings']['efforts'],
      },
    };
    setBusy(true);
    setError('');
    try {
      onCreated(await api<TaskRow>('/tasks', 'POST', input));
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="New task" onClose={onClose} wide>
      <form
        className="form"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <div className="form-row">
          <label>
            Project
            <select
              required
              name="project"
              value={selectedProject}
              onChange={(event) => {
                setSelectedProject(event.target.value);
              }}
            >
              {editable.map((project) => (
                <option value={project.id} key={project.id}>
                  {project.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            Workflow
            <select
              value={kind}
              onChange={(event) => {
                setKind(event.target.value as TaskRequest['workflow']);
              }}
            >
              <option value="auto">Automatic routing</option>
              {Object.entries(workflows).map(([id, workflow]) => (
                <option value={id} key={id}>
                  {workflow.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label>
          Title <small>Optional</small>
          <input name="title" maxLength={120} placeholder="Summarize the task" />
        </label>
        <label>
          Requirements
          <span className="skill-complete">
            <textarea
              ref={requirementsInput}
              name="requirements"
              data-initial-focus
              required
              maxLength={24_000}
              value={requirements}
              {...complete.bind}
              onKeyDown={complete.onKeyDown}
              rows={5}
              placeholder="Describe the change or question. Include what a successful result should do. Type / or $ to add a skill."
            />
            {complete.menu}
          </span>
        </label>
        <PromptSkills
          skills={skills}
          hasProject={selectedProject !== ''}
          requirements={requirements}
          onChange={setRequirements}
          limit={24_000}
        />
        {writes && (
          <label>
            Git checkout
            <select
              value={checkout}
              onChange={(event) => {
                setCheckout(event.target.value);
              }}
            >
              <option value="default">New task branch (default)</option>
              <option value="current">Stay on current branch</option>
              <option value="worktree">New branch in a separate worktree</option>
            </select>
            {checkout === 'current' && (
              <small>The checkout must be clean. Changes stay uncommitted for you to review.</small>
            )}
          </label>
        )}
        <details className="advanced">
          <summary>
            <Icon name="settings" size={16} /> Agent, model, reasoning, and base settings
          </summary>
          <div className="advanced-body">
            <ModelSummary settings={modelSettings} />
            <label>
              Git base
              <input
                name="base"
                placeholder="HEAD"
                maxLength={240}
                disabled={writes && checkout === 'current'}
              />
            </label>
            {roles.map((role) => (
              <div className="form-row" key={role}>
                <label className="capitalize">
                  {role} agent
                  <select
                    value={agents[role] ?? ''}
                    onChange={(event) => {
                      const value = event.target.value;
                      setAgents((current) => ({ ...current, [role]: value }));
                    }}
                  >
                    <option value="">Use configured agent</option>
                    {overview.providers.map((provider) => (
                      <option key={provider.id} value={provider.id}>
                        {provider.name}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="capitalize">
                  {role} model
                  <input
                    value={models[role] ?? ''}
                    onChange={(event) => {
                      const value = event.target.value;
                      setModels((current) => ({ ...current, [role]: value }));
                    }}
                    placeholder={configuredModel(modelSettings, agents[role])}
                    maxLength={100}
                  />
                </label>
                <label className="capitalize">
                  {role} reasoning
                  <EffortChoice
                    guide={overview.effortGuide}
                    efforts={
                      overview.providers.find((p) => p.id === agents[role])?.efforts ??
                      commonEfforts(overview.providers.map((p) => p.efforts))
                    }
                    value={efforts[role] ?? ''}
                    onChange={(value) => {
                      setEfforts((current) => ({ ...current, [role]: value }));
                    }}
                    recommended={overview.effortGuide.recommended[role]}
                    reason={overview.effortGuide.reasons[role]}
                    defaultLabel="Use configured effort"
                    label={`${role} reasoning effort`}
                  />
                </label>
              </div>
            ))}
            <EffortLegend
              guide={overview.effortGuide}
              efforts={[...new Set(overview.providers.flatMap((p) => p.efforts))]}
            />
          </div>
        </details>
        {error && <Notice>{error}</Notice>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose} disabled={busy}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={busy}>
            <Icon name="play" size={16} />
            {busy ? 'Starting…' : 'Start task'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
