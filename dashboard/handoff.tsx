import { useState } from 'react';

import type { TaskHandoff } from '../src/dashboard/types.js';
import { type HandoffCommand, handoffCommands } from './handoff-commands.js';
import { Icon, Notice } from './ui.js';

export function Handoff({ handoff: h }: { handoff: TaskHandoff }) {
  const commands = handoffCommands(h);
  return (
    <section className="card handoff" aria-labelledby="handoff-title">
      <div className="section-heading">
        <div>
          <h2 id="handoff-title">Continue in your Git tools</h2>
          <p>
            Commands to copy and run yourself. The dashboard never pushes, pulls or switches
            branches.
          </p>
        </div>
      </div>
      <div className="handoff-body">
        <dl className="meta-list">
          <div>
            <dt>Branch</dt>
            <dd>
              <code>{h.branch}</code>
            </dd>
          </div>
          <div>
            <dt>{h.projectCheckout ? 'Checked out in' : 'Worktree'}</dt>
            <dd>
              <code>{h.projectCheckout ? h.repositoryRoot : h.worktreePath}</code>
              {!h.projectCheckout && !h.worktreeExists && <small> (removed)</small>}
            </dd>
          </div>
          {h.commitsAhead !== null && (
            <div>
              <dt>Commits since base</dt>
              <dd>{h.commitsAhead}</dd>
            </div>
          )}
          {h.uncommittedFiles !== null && (
            <div>
              <dt>Uncommitted files</dt>
              <dd>{h.uncommittedFiles}</dd>
            </div>
          )}
          <div>
            <dt>Upstream</dt>
            <dd>{h.upstream ?? (h.remotes.length > 0 ? 'Not set' : 'No remote configured')}</dd>
          </div>
          {h.mergedInto !== null && (
            <div>
              <dt>Merged into</dt>
              <dd>
                <code>{h.mergedInto}</code>
              </dd>
            </div>
          )}
        </dl>
        {!h.branchExists && <Notice>The task branch no longer exists in the repository.</Notice>}
        {h.uncommittedFiles !== null && h.uncommittedFiles > 0 && (
          <Notice tone="info">
            {h.uncommittedFiles === 1
              ? '1 changed file is'
              : `${String(h.uncommittedFiles)} changed files are`}{' '}
            open in the {h.projectCheckout ? 'project folder' : 'worktree'} and not committed (the
            harness commits each round, so these came later). Open{' '}
            {h.projectCheckout ? 'the project' : 'the worktree folder'} in your IDE to review and
            commit them. Merging or pushing the branch leaves them out until then.
          </Notice>
        )}
        {h.commitsAhead === 0 && !(h.uncommittedFiles !== null && h.uncommittedFiles > 0) && (
          <Notice tone="info">
            The branch has no commits beyond the base: nothing to push or merge.
          </Notice>
        )}
        {h.checkedOutBranch === h.branch && (
          <Notice tone="info">
            This branch is checked out in your project. Switch back to your own branch yourself when
            you’re done with it.
          </Notice>
        )}
        {!h.worktreeOnBranch && (
          <Notice tone="info">
            The worktree no longer has <code>{h.branch}</code> checked out (it may be detached), so
            files there are not on the branch. The branch itself is unchanged.
          </Notice>
        )}
        {h.checkedOutIsTask && h.checkedOutBranch !== h.branch && (
          <Notice tone="info">
            Your project has another task’s branch checked out (<code>{h.checkedOutBranch}</code>).
            Switch to your own branch before merging this one.
          </Notice>
        )}
        {commands.length > 0 && (
          <ul className="handoff-commands">
            {commands.map((c) => (
              <CommandRow key={c.label} {...c} />
            ))}
          </ul>
        )}
      </div>
    </section>
  );
}

function CommandRow({ label, command, note }: HandoffCommand) {
  const [copied, setCopied] = useState(false);
  return (
    <li>
      <span className="handoff-label">{label}</span>
      <div className="handoff-command">
        <code>{command}</code>
        <button
          type="button"
          className="button"
          aria-label={`Copy: ${label}`}
          onClick={() => {
            void navigator.clipboard.writeText(command).then(
              () => {
                setCopied(true);
                setTimeout(() => {
                  setCopied(false);
                }, 1500);
              },
              () => {
                setCopied(false);
              },
            );
          }}
        >
          <Icon name="copy" size={14} /> {copied ? 'Copied' : 'Copy'}
        </button>
      </div>
      {note && <small>{note}</small>}
    </li>
  );
}
