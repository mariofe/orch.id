import { useState, type SubmitEvent } from 'react';

import type {
  LoadedMemory,
  MemoryProposal,
  MemoryRequest,
  Project,
  ProjectCheck,
} from '../src/dashboard/types.js';
import { Patch } from './task-detail.js';
import {
  api,
  Dialog,
  Empty,
  formText,
  Icon,
  messageOf,
  Notice,
  pretty,
  Status,
  useResource,
} from './ui.js';

export function AddProject({
  onClose,
  onAdded,
}: {
  onClose: () => void;
  onAdded: (project: Project) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const name = formText(data, 'name');
    setBusy(true);
    setError('');
    try {
      onAdded(
        await api<Project>('/projects', 'POST', {
          root: formText(data, 'root'),
          ...(name && { name }),
        }),
      );
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Add a local project" onClose={onClose}>
      <form
        className="form"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        <label>
          Git repository path
          <input
            name="root"
            data-initial-focus
            required
            autoComplete="off"
            placeholder="/path/to/your/repository"
          />
        </label>
        <label>
          Display name <small>Optional</small>
          <input name="name" maxLength={100} placeholder="Use the directory name" />
        </label>
        {error && <Notice>{error}</Notice>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={busy}>
            <Icon name="plus" size={16} />
            {busy ? 'Adding…' : 'Add project'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function ProjectsPage({
  projects,
  selected,
  select,
  add,
  refresh,
  openMemory,
  removed,
}: {
  projects: Project[];
  selected: Project | undefined;
  select: (id: string) => void;
  add: () => void;
  refresh: () => void;
  openMemory: () => void;
  removed: () => void;
}) {
  const [edit, setEdit] = useState<'rename' | 'remove'>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [proposal, setProposal] = useState<MemoryProposal>();
  const [message, setMessage] = useState('');
  const [revision, setRevision] = useState(0);
  const status = useResource<ProjectCheck>(
    selected ? `/projects/${selected.id}/inspect` : null,
    revision,
  );
  async function manage(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected) return;
    const name = formText(new FormData(event.currentTarget), 'name');
    setBusy(true);
    setError('');
    try {
      if (edit === 'rename') await api(`/projects/${selected.id}`, 'PATCH', { name });
      if (edit === 'remove') {
        await api(`/projects/${selected.id}`, 'DELETE');
        removed();
      }
      setEdit(undefined);
      refresh();
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  async function preview() {
    if (!selected) return;
    setError('');
    setMessage('');
    setBusy(true);
    try {
      const result = await api<MemoryProposal | { reason: string }>(
        `/projects/${selected.id}/config-preview`,
        'POST',
      );
      if ('reason' in result)
        setMessage(
          result.reason === 'exists'
            ? 'This project already has a validation config.'
            : 'No validation commands were detected.',
        );
      else setProposal(result);
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>Projects</h1>
          <p>Manage local Git repositories and inspect their harness configuration.</p>
        </div>
        <button type="button" className="button primary" onClick={add}>
          <Icon name="plus" /> Add project
        </button>
      </header>
      {!projects.length ? (
        <section className="card">
          <Empty icon="folder" title="No projects yet">
            <p>Add a local Git repository to create tasks and manage its project memory.</p>
            <button type="button" className="button" onClick={add}>
              <Icon name="plus" size={16} /> Add project
            </button>
          </Empty>
        </section>
      ) : (
        <div className="detail-grid project-grid">
          <section className="card">
            <div className="section-heading compact">
              <h2>Repositories</h2>
            </div>
            <div className="project-list">
              {projects.map((project) => (
                <button
                  key={project.id}
                  type="button"
                  aria-pressed={selected?.id === project.id}
                  className={selected?.id === project.id ? 'selected' : ''}
                  onClick={() => {
                    select(project.id);
                    setError('');
                    setMessage('');
                  }}
                >
                  <Icon name="folder" />
                  <span>
                    <strong>{project.name}</strong>
                    <small>{project.root}</small>
                  </span>
                  <Icon name="chevron" size={14} />
                </button>
              ))}
            </div>
          </section>
          {selected && (
            <section className="card content-card">
              <div className="split">
                <div>
                  <h2>{selected.name}</h2>
                  <code className="muted wrap">{selected.root}</code>
                </div>
                <div className="action-group">
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setError('');
                      setEdit('rename');
                    }}
                  >
                    <Icon name="edit" size={15} /> Rename
                  </button>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setError('');
                      setEdit('remove');
                    }}
                  >
                    Remove
                  </button>
                </div>
              </div>
              <h3>Validation configuration</h3>
              {status?.error && <Notice>{status.error}</Notice>}
              {status?.data ? (
                <>
                  {status.data.validation ? (
                    <>
                      <div className="split">
                        <code>{status.data.validation.source}</code>
                        <span className="muted">
                          {status.data.validation.trusted
                            ? 'Trusted commands'
                            : 'Approval required on first run'}
                        </span>
                      </div>
                      <ul className="plain-list">
                        {status.data.validation.commands.map((command) => (
                          <li key={command.id}>
                            <strong>{command.id}</strong> <code>{command.display}</code>
                          </li>
                        ))}
                      </ul>
                    </>
                  ) : (
                    <p className="muted">No validation commands committed at HEAD.</p>
                  )}
                  {status.data.problems.map((problem) => (
                    <Notice key={problem}>{problem}</Notice>
                  ))}
                  {status.data.notes.map((note) => (
                    <p className="muted" key={note}>
                      {note}
                    </p>
                  ))}
                </>
              ) : (
                !status?.error && <p className="muted">Inspecting repository…</p>
              )}
              <div className="action-group">
                <button
                  type="button"
                  className="button"
                  disabled={busy}
                  onClick={() => {
                    void preview();
                  }}
                >
                  <Icon name="settings" size={15} /> Propose validation config
                </button>
                <button type="button" className="button" onClick={openMemory}>
                  <Icon name="memory" size={15} /> Open memory
                </button>
              </div>
              {!edit && error && <Notice>{error}</Notice>}
              {message && <Notice tone="info">{message}</Notice>}
            </section>
          )}
        </div>
      )}
      {edit && selected && (
        <Dialog
          title={edit === 'rename' ? 'Rename project' : 'Remove project from dashboard'}
          onClose={() => {
            setEdit(undefined);
            setError('');
          }}
        >
          <form
            className="form"
            onSubmit={(event) => {
              void manage(event);
            }}
          >
            {edit === 'rename' ? (
              <label>
                Display name
                <input name="name" defaultValue={selected.name} maxLength={100} required />
              </label>
            ) : (
              <p>
                Remove <strong>{selected.name}</strong> from the dashboard. Its repository,
                worktrees, and run records stay on disk.
              </p>
            )}
            {error && <Notice>{error}</Notice>}
            <div className="dialog-actions">
              <button
                type="button"
                className="button"
                onClick={() => {
                  setEdit(undefined);
                  setError('');
                }}
              >
                Cancel
              </button>
              <button
                type="submit"
                className={edit === 'remove' ? 'button danger' : 'button primary'}
                disabled={busy}
              >
                {edit === 'remove' ? 'Remove project' : 'Save name'}
              </button>
            </div>
          </form>
        </Dialog>
      )}
      {proposal && selected && (
        <Preview
          projectId={selected.id}
          proposal={proposal}
          onClose={() => {
            setProposal(undefined);
          }}
          applied={() => {
            setProposal(undefined);
            setRevision((value) => value + 1);
            setMessage(
              'Validation config written. Commit .harness/config.json before running a workflow that validates against HEAD.',
            );
          }}
        />
      )}
    </>
  );
}

type Section = keyof LoadedMemory['memory']['entries'];
const SECTION_LABELS: Record<Section, string> = {
  purpose: 'Purpose',
  stack: 'Technology stack',
  architecture: 'Architecture',
  constraints: 'Constraints',
  conventions: 'Conventions',
  limitations: 'Known limitations',
  'recurring-problems': 'Recurring problems',
};

interface EntryEdit {
  section: Section;
  id?: string;
  text?: string;
  paths?: string[];
  remove?: boolean;
}

export function MemoryPage({
  project,
  openProjects,
}: {
  project: Project | undefined;
  openProjects: () => void;
}) {
  const [revision, setRevision] = useState(0);
  const [edit, setEdit] = useState<EntryEdit | 'decision'>();
  const [proposal, setProposal] = useState<MemoryProposal>();
  const [saved, setSaved] = useState(false);
  const resource = useResource<LoadedMemory>(
    project ? `/projects/${project.id}/memory` : null,
    revision,
  );
  const loaded = resource?.data;
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>Project memory</h1>
          <p>Inspect and review updates to the context used by project workflows.</p>
        </div>
        {project && (
          <button
            type="button"
            className="button primary"
            onClick={() => {
              setEdit({ section: 'conventions' });
            }}
          >
            <Icon name="plus" /> Add entry
          </button>
        )}
      </header>
      {!project ? (
        <section className="card">
          <Empty icon="memory" title="Select a project">
            <p>
              Project memory is stored in each repository’s <code>.harness</code> folder.
            </p>
            <button type="button" className="button" onClick={openProjects}>
              Manage projects
            </button>
          </Empty>
        </section>
      ) : resource?.error ? (
        <Notice>{resource.error}</Notice>
      ) : loaded ? (
        <>
          {saved && (
            <Notice tone="info">
              Project memory updated. Commit the changes to make them available from the workflow
              base revision.
            </Notice>
          )}
          {loaded.issues.map((issue) => (
            <Notice key={issue}>{issue}</Notice>
          ))}
          <div className="detail-grid memory-grid">
            <section className="card content-card">
              <div className="split">
                <h2>Knowledge entries</h2>
                <span className="muted">{project.name}</span>
              </div>
              {(Object.keys(SECTION_LABELS) as Section[]).map((section) => (
                <section className="memory-section" key={section}>
                  <div className="split">
                    <h3>{SECTION_LABELS[section]}</h3>
                    <button
                      type="button"
                      className="icon-button"
                      aria-label={`Add ${SECTION_LABELS[section]} entry`}
                      onClick={() => {
                        setEdit({ section });
                      }}
                    >
                      <Icon name="plus" size={16} />
                    </button>
                  </div>
                  {loaded.memory.entries[section].length ? (
                    <ul>
                      {loaded.memory.entries[section].map((entry) => (
                        <li key={entry.id}>
                          <div>
                            <p>{entry.text}</p>
                            <small>{entry.paths.join(' · ') || entry.id}</small>
                            {entry.stale && (
                              <p className="negative">Outdated: {entry.stale.reason}</p>
                            )}
                          </div>
                          <div className="action-group">
                            <button
                              className="icon-button"
                              type="button"
                              aria-label={`Edit ${entry.id}`}
                              onClick={() => {
                                setEdit({
                                  section,
                                  id: entry.id,
                                  text: entry.text,
                                  paths: entry.paths,
                                });
                              }}
                            >
                              <Icon name="edit" size={15} />
                            </button>
                            <button
                              className="icon-button"
                              type="button"
                              aria-label={`Remove ${entry.id}`}
                              onClick={() => {
                                setEdit({ section, id: entry.id, text: entry.text, remove: true });
                              }}
                            >
                              <Icon name="x" size={15} />
                            </button>
                          </div>
                        </li>
                      ))}
                    </ul>
                  ) : (
                    <p className="muted">No entries.</p>
                  )}
                </section>
              ))}
            </section>
            <div className="stack">
              <section className="card content-card">
                <div className="split">
                  <h2>Decisions</h2>
                  <button
                    type="button"
                    className="button"
                    onClick={() => {
                      setEdit('decision');
                    }}
                  >
                    <Icon name="plus" size={15} /> Add
                  </button>
                </div>
                {loaded.memory.decisions.length ? (
                  loaded.memory.decisions.map((decision) => (
                    <details className="record" key={decision.id}>
                      <summary>{decision.title}</summary>
                      <Status value={decision.status} />
                      <p>{decision.decision}</p>
                      <p className="muted">{decision.rationale}</p>
                    </details>
                  ))
                ) : (
                  <p className="muted">No recorded decisions.</p>
                )}
              </section>
              <section className="card content-card">
                <h2>Task records</h2>
                {loaded.memory.tasks.length ? (
                  loaded.memory.tasks.map((task) => (
                    <details className="record" key={task.taskId}>
                      <summary>{task.taskId}</summary>
                      <pre tabIndex={0}>{pretty(task)}</pre>
                    </details>
                  ))
                ) : (
                  <p className="muted">No completed tasks recorded in memory.</p>
                )}
              </section>
              <section className="card content-card">
                <h2>Memory files</h2>
                {Object.entries(loaded.files).length ? (
                  <ul className="plain-list">
                    {Object.entries(loaded.files).map(([file, info]) => (
                      <li key={file}>
                        <code>{file}</code>
                        <span className="muted">{info.approved ? 'Reviewed' : 'Unreviewed'}</span>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">Entries will be saved here after you approve an edit.</p>
                )}
              </section>
            </div>
          </div>
        </>
      ) : (
        <section className="card">
          <Empty icon="clock" title="Loading memory" />
        </section>
      )}
      {edit && project && (
        <MemoryEditor
          projectId={project.id}
          edit={edit}
          close={() => {
            setEdit(undefined);
          }}
          preview={(value) => {
            setEdit(undefined);
            setProposal(value);
          }}
        />
      )}
      {proposal && project && (
        <Preview
          projectId={project.id}
          proposal={proposal}
          onClose={() => {
            setProposal(undefined);
          }}
          applied={() => {
            setProposal(undefined);
            setSaved(true);
            setRevision((value) => value + 1);
          }}
        />
      )}
    </>
  );
}

function MemoryEditor({
  projectId,
  edit,
  close,
  preview,
}: {
  projectId: string;
  edit: EntryEdit | 'decision';
  close: () => void;
  preview: (value: MemoryProposal) => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function submit(event: SubmitEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const field = (name: string) => formText(fields, name);
    const paths = field('paths')
      .split('\n')
      .map((file) => file.trim())
      .filter(Boolean);
    let operation: MemoryRequest['operations'][number];
    if (edit === 'decision') {
      operation = {
        op: 'add-decision',
        title: field('title'),
        decision: field('decision'),
        rationale: field('rationale'),
        status: 'proposed',
        paths,
      };
    } else if (edit.remove && edit.id) {
      operation = {
        op: 'remove-entry',
        section: edit.section,
        id: edit.id,
        reason: field('reason'),
      };
    } else if (edit.id) {
      operation = {
        op: 'update-entry',
        section: edit.section,
        id: edit.id,
        text: field('text'),
        paths,
      };
    } else {
      operation = {
        op: 'add-entry',
        section: field('section') as Section,
        text: field('text'),
        paths,
      };
    }
    setBusy(true);
    setError('');
    try {
      preview(
        await api<MemoryProposal>(`/projects/${projectId}/memory-preview`, 'POST', {
          summary: `${operation.op.replaceAll('-', ' ')} from dashboard`,
          operations: [operation],
        } satisfies MemoryRequest),
      );
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  const remove = edit !== 'decision' && edit.remove;
  return (
    <Dialog
      title={
        edit === 'decision'
          ? 'Propose a decision'
          : remove
            ? 'Remove memory entry'
            : edit.id
              ? 'Edit memory entry'
              : 'Add memory entry'
      }
      onClose={close}
    >
      <form
        className="form"
        onSubmit={(event) => {
          void submit(event);
        }}
      >
        {edit === 'decision' ? (
          <>
            <label>
              Title
              <input name="title" maxLength={200} required />
            </label>
            <label>
              Decision
              <textarea name="decision" maxLength={2000} required rows={3} />
            </label>
            <label>
              Rationale
              <textarea name="rationale" maxLength={2000} required rows={3} />
            </label>
          </>
        ) : remove ? (
          <>
            <p>{edit.text}</p>
            <label>
              Reason
              <textarea name="reason" maxLength={500} required rows={3} />
            </label>
          </>
        ) : (
          <>
            {!edit.id && (
              <label>
                Section
                <select name="section" defaultValue={edit.section}>
                  {Object.entries(SECTION_LABELS).map(([id, label]) => (
                    <option value={id} key={id}>
                      {label}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Entry
              <textarea name="text" defaultValue={edit.text} maxLength={1000} rows={4} required />
            </label>
          </>
        )}
        {!remove && (
          <label>
            Related files <small>One repository-relative path per line</small>
            <textarea
              name="paths"
              rows={2}
              defaultValue={edit === 'decision' ? '' : edit.paths?.join('\n')}
            />
          </label>
        )}
        {error && <Notice>{error}</Notice>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={close}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={busy}>
            {busy ? 'Preparing…' : 'Preview change'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

function Preview({
  projectId,
  proposal,
  onClose,
  applied,
}: {
  projectId: string;
  proposal: MemoryProposal;
  onClose: () => void;
  applied: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  async function apply() {
    setError('');
    setBusy(true);
    try {
      await api(`/projects/${projectId}/memory-apply`, 'POST', { proposalId: proposal.update.id });
      applied();
    } catch (problem) {
      setError(messageOf(problem));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Review proposed changes" onClose={onClose} wide>
      <div className="form">
        <p>{proposal.update.summary}</p>
        {proposal.preview.files.map((file) => (
          <div key={file.file}>
            <code>{file.file}</code>
            <Patch text={file.diff} />
          </div>
        ))}
        {proposal.preview.conflicts.length > 0 && (
          <Notice>These files changed during the preview. Generate a new proposal.</Notice>
        )}
        {error && <Notice>{error}</Notice>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button
            type="button"
            className="button primary"
            disabled={busy || proposal.preview.conflicts.length > 0}
            onClick={() => {
              void apply();
            }}
          >
            <Icon name="check" size={16} /> Approve &amp; apply
          </button>
        </div>
      </div>
    </Dialog>
  );
}
