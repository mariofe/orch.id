import type { ProjectCheckout } from '../src/dashboard/types.js';
import { Icon, useResource } from './ui.js';

/** The branch the person has checked out in a project, read from Git on each refresh. */
export function CheckoutBranch({
  projectId,
  revision,
  label,
}: {
  projectId: string;
  revision: number;
  label?: string;
}) {
  const checkout = useResource<ProjectCheckout>(
    `/projects/${encodeURIComponent(projectId)}/checkout`,
    revision,
  )?.data;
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
  return (
    <span className={`checkout-branch${warn ? ' warn' : ''}`} title={title} aria-label={title}>
      <Icon name="branch" size={14} />
      {label && <span className="checkout-label">{label}</span>}
      <code>{text}</code>
    </span>
  );
}
