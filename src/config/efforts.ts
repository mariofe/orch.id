import type { ReasoningEffort } from '../core/agent/request.js';
import type { WorkflowRole } from './settings.js';

/**
 * What each reasoning effort is good for, for people choosing one. Higher
 * levels think longer: better on hard problems, but slower and more tokens
 * (on a subscription, more of the usage limit). Provider-independent: the same
 * advice for every CLI that accepts the level.
 */
export const EFFORT_GUIDE: Readonly<Record<ReasoningEffort, { label: string; hint: string }>> = {
  minimal: {
    label: 'Minimal',
    hint: 'Barely reasons. Mechanical edits only: renames, typos, formatting. Not every model has it.',
  },
  low: {
    label: 'Low',
    hint: 'Fast and cheap. Small, clear changes: a one-line fix, a copy change, a quick edit.',
  },
  medium: {
    label: 'Medium',
    hint: 'Balanced. Everyday implementation and bug fixes with a clear plan. A good default.',
  },
  high: {
    label: 'High',
    hint: 'Thinks things through. Planning, code review and tricky bugs, where a miss costs more than tokens.',
  },
  xhigh: {
    label: 'Extra high',
    hint: 'Very thorough. Architecture, hard debugging and large refactors. Noticeably slower and more tokens.',
  },
  max: {
    label: 'Max',
    hint: 'Deepest and most expensive. Only for the hardest problems, after High fell short.',
  },
};

/**
 * Suggested effort per phase: deeper where one call decides a lot (plans,
 * reviews, designs) and moderate where the work is spelled out (implementing a
 * plan, applying a review). A suggestion shown next to the choice, never
 * applied on its own.
 */
export const RECOMMENDED_EFFORTS: Readonly<Record<WorkflowRole, ReasoningEffort>> = {
  planner: 'high',
  implementer: 'medium',
  reviewer: 'high',
  corrector: 'medium',
  architect: 'high',
  critic: 'high',
};

/** Suggested effort for a quick edit: a small change the person typed. */
export const RECOMMENDED_QUICK_EDIT_EFFORT: ReasoningEffort = 'low';

/** Why the phase gets its suggestion, in one sentence. */
export const RECOMMENDATION_REASONS: Readonly<Record<WorkflowRole, string>> = {
  planner: 'The plan steers every later step, so it is worth thinking through.',
  implementer: 'The plan already says what to do; medium keeps the longest step affordable.',
  reviewer: 'A review has to catch what the implementation missed.',
  corrector: 'The findings say what to fix.',
  architect: 'A design decides a lot in one call; use Extra high for large systems.',
  critic: 'A critique has to find the weak points of the design.',
};
