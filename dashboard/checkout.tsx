import { useEffect, useRef, useState } from 'react';

import type { ProjectBranches, ProjectCheckout } from '../src/dashboard/types.js';
import { api, Icon, messageOf, useResource } from './ui.js';

/**
 * The branch the person has checked out in a project, read from Git on each refresh.
 * Clicking it lists the local branches to switch to. The server refuses to switch
 * with uncommitted changes, during a Git operation, or while a task uses the checkout.
 */
export function CheckoutBranch({
  projectId,
  revision,
  label,
}: {
  projectId: string;
  revision: number;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [local, setLocal] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const base = `/projects/${encodeURIComponent(projectId)}`;
  const checkout = useResource<ProjectCheckout>(`${base}/checkout`, revision + local)?.data;
  const list = useResource<ProjectBranches>(open ? `${base}/branches` : null, revision + local);

  useEffect(() => {
    if (!open) return;
    const close = (event: MouseEvent | KeyboardEvent) => {
      if (
        event instanceof KeyboardEvent
          ? event.key === 'Escape'
          : !root.current?.contains(event.target as Node)
      )
        setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  if (!checkout) return null;
  const { branch, commit, isTask } = checkout;
  const text = branch ?? (commit ? `detached at ${commit}` : 'no commits');
  const warn = branch === null || isTask;
  const title =
    branch === null
      ? 'Your project checkout has no branch checked out (detached HEAD).'
      : isTask
        ? `Your project checkout is on the task branch ${branch}, not one of your own.`
        : `Your project checkout is on ${branch}${commit ? ` at ${commit}` : ''}.`;

  async function switchTo(name: string) {
    setBusy(name);
    setError(undefined);
    try {
      await api(`${base}/checkout`, 'POST', { branch: name });
      setLocal((value) => value + 1);
      setOpen(false);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setBusy(undefined);
    }
  }

  const data = list?.data;
  const blocked =
    data?.operation != null
      ? `Finish the ${data.operation} first.`
      : data && data.changedFiles > 0
        ? `${data.changedFiles} file${data.changedFiles === 1 ? ' has' : 's have'} uncommitted changes. Commit or stash them yourself to switch.`
        : null;
  // orch.id's own checkout: shown, never switched from the dashboard.
  if (checkout.switchable === false)
    return (
      <span className={`checkout-branch${warn ? ' warn' : ''}`} title={title} aria-label={title}>
        <Icon name="branch" size={14} />
        {label && <span className="checkout-label">{label}</span>}
        <code>{text}</code>
      </span>
    );
  return (
    <div className="branch-switcher" ref={root}>
      <button
        type="button"
        className={`checkout-branch${warn ? ' warn' : ''}`}
        title={`${title} Click to switch branches.`}
        aria-label={`${title} Switch branches`}
        aria-expanded={open}
        aria-haspopup="listbox"
        onClick={() => {
          setOpen((value) => !value);
          setError(undefined);
        }}
      >
        <Icon name="branch" size={14} />
        {label && <span className="checkout-label">{label}</span>}
        <code>{text}</code>
        <Icon name="down" size={11} />
      </button>
      {open && (
        <div className="branch-menu" role="dialog" aria-label="Switch branch">
          <div className="branch-menu-head">Switch your checkout to</div>
          {list?.error && <p className="branch-menu-note error">{list.error}</p>}
          {!data && !list?.error && <p className="branch-menu-note">Loading branches…</p>}
          {blocked && <p className="branch-menu-note">{blocked}</p>}
          {error && <p className="branch-menu-note error">{error}</p>}
          {data && (
            <ul role="listbox" aria-label="Local branches">
              {data.branches.map((item) => {
                const disabled =
                  item.current ||
                  item.checkedOutElsewhere ||
                  blocked !== null ||
                  busy !== undefined;
                return (
                  <li key={item.name}>
                    <button
                      type="button"
                      role="option"
                      aria-selected={item.current}
                      disabled={disabled}
                      title={
                        item.checkedOutElsewhere
                          ? `${item.name} is checked out in a task worktree`
                          : item.current
                            ? 'Checked out'
                            : `Check out ${item.name}`
                      }
                      onClick={() => {
                        void switchTo(item.name);
                      }}
                    >
                      {item.current ? <Icon name="check" size={13} /> : <span className="spacer" />}
                      <code>{item.name}</code>
                      {item.isTask && <small>task</small>}
                      {item.checkedOutElsewhere && <small>in worktree</small>}
                      {busy === item.name && <small>switching…</small>}
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </div>
      )}
    </div>
  );
}
