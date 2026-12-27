import { useCallback, useEffect, useRef, useState } from 'react';

import { CheckoutBranch } from './checkout.js';
import type {
  ModelSettings,
  Overview,
  Project,
  TaskRow,
  WorkflowKind,
} from '../src/dashboard/types.js';
import { BenchmarksPage, UsagePage } from './insights.js';
import { ModelWarning } from './models.js';
import { AddProject, MemoryPage, ProjectsPage } from './project-pages.js';
import { QuickEditPage } from './quick-edit.js';
import { DetailPage } from './task-detail.js';
import { SettingsPage } from './settings.js';
import { NewTask, TasksPage } from './tasks.js';
import { Notice, useResource } from './ui.js';

const NAVIGATION = [
  { id: 'tasks', label: 'Tasks' },
  { id: 'edit', label: 'Quick edit' },
  { id: 'projects', label: 'Projects' },
  { id: 'memory', label: 'Memory' },
  { id: 'usage', label: 'Usage' },
  { id: 'benchmarks', label: 'Benchmarks' },
  { id: 'settings', label: 'Settings' },
] as const satisfies readonly { id: string; label: string }[];
type Page = (typeof NAVIGATION)[number]['id'];
interface Route {
  page: Page;
  taskId?: string;
}

function location(): Route {
  const [page, id] = window.location.hash.slice(1).replace(/^\//, '').split('/');
  const nav = NAVIGATION.find((item) => item.id === page);
  if (!nav) return { page: 'tasks' };
  return nav.id === 'tasks' && id && /^[\w-]+$/.test(id)
    ? { page: 'tasks', taskId: id }
    : { page: nav.id };
}

function changePage(page: Page, taskId?: string) {
  window.location.hash = `/${page}${taskId ? `/${taskId}` : ''}`;
}

export function App() {
  const [route, setRoute] = useState(location);
  const [scope, setScope] = useState('');
  const [connected, setConnected] = useState(false);
  const [revision, setRevision] = useState(0);
  const [add, setAdd] = useState(false);
  const [create, setCreate] = useState<{
    workflow?: WorkflowKind;
    requirements?: string;
    projectId?: string;
  }>();
  const [menu, setMenu] = useState(false);
  const search = useRef<HTMLInputElement>(null);
  const refresh = useCallback(() => {
    setRevision((value) => value + 1);
  }, []);
  const overview = useResource<Overview>(
    scope ? `/overview?project=${encodeURIComponent(scope)}` : '/overview',
    revision,
  );
  const data = overview?.data;
  const models = useResource<ModelSettings>('/models', revision)?.data;
  const projects = data?.projects ?? [];
  const selectedProject = projects.find(({ id }) => id === scope);
  const currentProject = selectedProject ?? projects[0];

  useEffect(() => {
    const changed = () => {
      setRoute(location());
      setMenu(false);
    };
    window.addEventListener('hashchange', changed);
    return () => {
      window.removeEventListener('hashchange', changed);
    };
  }, []);

  useEffect(() => {
    const stream = new EventSource('/api/events');
    let pending: number | undefined;
    stream.onopen = () => {
      setConnected(true);
    };
    stream.onerror = () => {
      setConnected(false);
    };
    stream.onmessage = () => {
      if (pending !== undefined) return;
      pending = window.setTimeout(() => {
        pending = undefined;
        refresh();
      }, 350);
    };
    const externalUpdates = window.setInterval(refresh, 6000);
    return () => {
      stream.close();
      window.clearTimeout(pending);
      window.clearInterval(externalUpdates);
    };
  }, [refresh]);

  useEffect(() => {
    if (overview?.error === 'Project not found') setScope('');
  }, [overview?.error]);

  const newTask = useCallback(
    (workflow?: WorkflowKind) => {
      if (projects.some(({ harness }) => harness !== true)) setCreate(workflow ? { workflow } : {});
      else setAdd(true);
    },
    [projects],
  );

  useEffect(() => {
    function shortcuts(event: KeyboardEvent) {
      if (
        event.ctrlKey ||
        event.altKey ||
        event.metaKey ||
        event.defaultPrevented ||
        document.querySelector('dialog[open]')
      )
        return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('input, textarea, select'))
      )
        return;
      if (event.key.toLowerCase() === 'n') {
        event.preventDefault();
        newTask();
      }
      if (event.key === '/' && search.current) {
        event.preventDefault();
        search.current.focus();
      }
    }
    window.addEventListener('keydown', shortcuts);
    return () => {
      window.removeEventListener('keydown', shortcuts);
    };
  }, [newTask]);

  function joined(project: Project) {
    setAdd(false);
    setScope(project.id);
    refresh();
    changePage('projects');
  }

  function created(row: TaskRow) {
    setCreate(undefined);
    setScope(row.projectId);
    refresh();
    changePage('tasks', row.taskId);
  }
  const pending = data?.tasks.filter(({ status }) => status === 'awaiting-approval').length ?? 0;
  return (
    <div className={`shell${menu ? ' menu-open' : ''}`}>
      <a
        className="skip-link"
        href="#main-content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById('main-content')?.focus();
        }}
      >
        Skip to content
      </a>
      <header className="topbar">
        <a className="brand" href="#/tasks" aria-label="orch.id, tasks">
          orch<span>.id</span>
        </a>
        <button
          type="button"
          className="text-button mobile-menu"
          aria-expanded={menu}
          aria-controls="main-navigation"
          onClick={() => {
            setMenu((value) => !value);
          }}
        >
          {menu ? 'Close' : 'Menu'}
        </button>
        <nav id="main-navigation" className="navigation" aria-label="Main navigation">
          {NAVIGATION.map((item) => (
            <a
              key={item.id}
              href={`#/${item.id}`}
              aria-current={route.page === item.id ? 'page' : undefined}
            >
              {item.label}
              {item.id === 'tasks' && pending > 0 && (
                <small aria-label={`${pending} approvals pending`}>{pending}</small>
              )}
            </a>
          ))}
        </nav>
        <div className="topbar-tools">
          <select
            className="scope-select"
            aria-label="Project scope"
            value={scope}
            onChange={(event) => {
              setScope(event.target.value);
              if (route.taskId) changePage('tasks');
            }}
          >
            <option value="">All projects</option>
            {projects.map((project) => (
              <option key={project.id} value={project.id}>
                {project.name}
              </option>
            ))}
          </select>
          {selectedProject && <CheckoutBranch projectId={selectedProject.id} revision={revision} />}
          <span
            className={`live${connected ? ' on' : ''}`}
            role="status"
            title={connected ? 'Live: updates arrive as they happen' : 'Reconnecting…'}
          >
            <span className="sr-only">{connected ? 'Live' : 'Reconnecting'}</span>
          </span>
        </div>
      </header>
      <div className="main-shell">
        <main id="main-content" tabIndex={-1} className="main-content">
          {overview?.error && overview.error !== 'Project not found' && (
            <Notice>{overview.error}</Notice>
          )}
          {route.page !== 'settings' && <ModelWarning settings={models} />}
          {route.page === 'tasks' &&
            (route.taskId ? (
              <DetailPage
                key={route.taskId}
                id={route.taskId}
                revision={revision}
                refresh={refresh}
                goBack={() => {
                  changePage('tasks');
                }}
                open={(taskId) => {
                  changePage('tasks', taskId);
                }}
                implement={(requirements, projectId) => {
                  setCreate({ workflow: 'feature', requirements, projectId });
                }}
              />
            ) : (
              <TasksPage
                overview={data}
                scope={selectedProject}
                searchRef={search}
                create={newTask}
                select={(id) => {
                  changePage('tasks', id);
                }}
                addProject={() => {
                  setAdd(true);
                }}
              />
            ))}
          {route.page === 'edit' && (
            <QuickEditPage
              projects={projects}
              project={currentProject}
              select={setScope}
              overview={data}
              models={models}
              revision={revision}
              addProject={() => {
                setAdd(true);
              }}
            />
          )}
          {route.page === 'projects' && (
            <ProjectsPage
              projects={projects}
              selected={currentProject}
              select={setScope}
              add={() => {
                setAdd(true);
              }}
              refresh={refresh}
              removed={() => {
                setScope('');
              }}
              openMemory={() => {
                changePage('memory');
              }}
            />
          )}
          {route.page === 'memory' && (
            <MemoryPage
              key={currentProject?.id ?? 'no-project'}
              project={currentProject}
              openProjects={() => {
                changePage('projects');
              }}
            />
          )}
          {route.page === 'benchmarks' && <BenchmarksPage />}
          {route.page === 'usage' && <UsagePage overview={data} />}
          {route.page === 'settings' && (
            <SettingsPage overview={data} models={models} onChanged={refresh} />
          )}
        </main>
      </div>
      {add && (
        <AddProject
          onClose={() => {
            setAdd(false);
          }}
          onAdded={joined}
        />
      )}
      {create && data && (
        <NewTask
          overview={data}
          modelSettings={models}
          preset={create.workflow}
          projectId={create.projectId ?? scope}
          initialRequirements={create.requirements}
          onClose={() => {
            setCreate(undefined);
          }}
          onCreated={created}
        />
      )}
    </div>
  );
}
