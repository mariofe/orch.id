import type { TaskHandoff } from '../src/dashboard/types.js';

/** Quotes a word for a POSIX shell when it needs it. */
export function shellWord(value: string): string {
  return /^[\w@%+=:,./-]+$/.test(value) ? value : `'${value.replaceAll("'", `'\\''`)}'`;
}

export interface HandoffCommand {
  label: string;
  command: string;
  note?: string;
}

/** Commands for the person to run in their own terminal; the dashboard runs none of them. */
export function handoffCommands(h: TaskHandoff): HandoffCommand[] {
  if (!h.branchExists) return [];
  const git = `git -C ${shellWord(h.repositoryRoot)}`;
  const branch = shellWord(h.branch);
  const commands: HandoffCommand[] = [];
  const where = h.projectCheckout ? h.repositoryRoot : h.worktreeExists ? h.worktreePath : null;
  if (where !== null)
    commands.push({
      label: h.projectCheckout ? 'Open the project checkout' : 'Open the worktree',
      command: `cd ${shellWord(where)}`,
    });
  // The harness never commits: a task's work is open changes in its folder.
  if (where !== null && (h.uncommittedFiles ?? 0) > 0)
    commands.push({
      label: 'See the open changes',
      command: `git -C ${shellWord(where)} status --short`,
      note: 'Review and commit them yourself, for example in your IDE.',
    });
  if ((h.commitsAhead ?? 0) > 0)
    commands.push({
      label: 'Review the commits',
      command: `${git} log --oneline ${h.baseCommit.slice(0, 12)}..${branch}`,
    });
  // Nothing to merge or push without commits beyond the base.
  if (h.existingBranch || h.commitsAhead === 0) return commands;
  if (
    h.checkedOutBranch !== null &&
    !h.checkedOutIsTask &&
    h.checkedOutBranch !== h.branch &&
    h.status !== 'merged'
  )
    commands.push({
      label: `Merge into ${h.checkedOutBranch}`,
      command: `${git} merge --ff-only ${branch}`,
      note: `Fast-forward only: Git refuses if ${h.checkedOutBranch} has moved on since the task started. Then merge or rebase as you usually would.`,
    });
  const remote =
    h.upstream?.split('/')[0] ?? (h.remotes.includes('origin') ? 'origin' : h.remotes[0]);
  if (remote !== undefined)
    commands.push({
      label: h.upstream ? `Push to ${h.upstream}` : `Push to ${remote}`,
      command: `${git} push ${h.upstream ? '' : '-u '}${shellWord(remote)} ${branch}`,
    });
  return commands;
}
