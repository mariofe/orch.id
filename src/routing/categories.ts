import type { WorkflowKind, WorkflowRole } from '../config/settings.js';

/** What kind of work a request is. The category picks the workflow and a settings profile. */
export const TASK_CATEGORIES = [
  'simple-change',
  'bug-fix',
  'ui',
  'complex-feature',
  'architecture',
  'code-review',
  'test-generation',
] as const;
export type TaskCategory = (typeof TASK_CATEGORIES)[number];

export const CATEGORY_INFO: Readonly<
  Record<TaskCategory, { readonly description: string; readonly workflow: WorkflowKind }>
> = {
  'simple-change': {
    description: 'A small, local change: a rename, a typo, a constant, wording',
    workflow: 'quick',
  },
  'bug-fix': {
    description: 'Something behaves wrongly and must be fixed, with validation',
    workflow: 'fix',
  },
  ui: {
    description: 'User-interface work: components, layout, styling, interaction',
    workflow: 'feature',
  },
  'complex-feature': {
    description: 'New behaviour spanning several parts, needing a plan and an independent review',
    workflow: 'feature',
  },
  architecture: {
    description: 'A design or architecture proposal; no code changes',
    workflow: 'architect',
  },
  'code-review': {
    description: 'Review existing changes; no code changes',
    workflow: 'review',
  },
  'test-generation': {
    description: 'Write or extend tests, which must pass validation',
    workflow: 'fix',
  },
};

/** The category a workflow command stands for when nothing more specific matches. */
export const CATEGORY_FOR_KIND: Readonly<Record<WorkflowKind, TaskCategory>> = {
  quick: 'simple-change',
  fix: 'bug-fix',
  feature: 'complex-feature',
  review: 'code-review',
  architect: 'architecture',
};

export const READ_ONLY_KINDS: readonly WorkflowKind[] = ['review', 'architect'];

/**
 * Ties resolve to the category listed first: those whose workflows check
 * more (plan, validation, review) come before lighter ones.
 */
export const CATEGORY_PRECEDENCE: readonly TaskCategory[] = [
  'complex-feature',
  'ui',
  'bug-fix',
  'test-generation',
  'architecture',
  'code-review',
  'simple-change',
];

/** What each role needs from a provider. A fallback must meet the same needs. */
export const ROLE_NEEDS: Readonly<
  Record<WorkflowRole, { readonly write: boolean; readonly structuredOutput: boolean }>
> = {
  planner: { write: false, structuredOutput: true },
  implementer: { write: true, structuredOutput: false },
  corrector: { write: true, structuredOutput: false },
  reviewer: { write: false, structuredOutput: true },
  architect: { write: false, structuredOutput: true },
  critic: { write: false, structuredOutput: true },
};

export function isTaskCategory(value: string): value is TaskCategory {
  return (TASK_CATEGORIES as readonly string[]).includes(value);
}
