import type { AgentRole, ContextCategory, ContextOrigin } from './types.js';

export type RepositoryRequest = 'head' | 'status' | 'tree' | 'conventions';

/** What each role gets. The builder enforces it; workflows just offer items. */
export interface RoleProfile {
  readonly categories: ReadonlySet<ContextCategory>;
  /** Origins never shown to this role (isolation). */
  readonly excludeOrigins: ReadonlySet<ContextOrigin>;
  /** Repository information fetched on demand for this role. */
  readonly repository: readonly RepositoryRequest[];
  readonly instructions: string;
}

const ALWAYS: readonly ContextCategory[] = ['harness-instructions', 'role-instructions'];

const TASK_ROLE_PROFILES: Readonly<
  Record<Exclude<AgentRole, 'inspector' | 'architect' | 'critic'>, RoleProfile>
> = {
  planner: {
    categories: new Set([...ALWAYS, 'project-knowledge', 'task-requirements', 'repository']),
    excludeOrigins: new Set(['agent:implementer', 'agent:corrector', 'agent:reviewer']),
    repository: ['head', 'tree', 'conventions'],
    instructions: [
      'Role: planner. Analyse the repository (read-only) and the task requirements, then produce an implementation plan.',
      '- Number acceptance criteria AC-1, AC-2, … and state how to verify each.',
      '- Affected areas are repository-relative paths.',
      '- Name concrete risks with severity and mitigation; use an empty list if there are none.',
      '- Keep the change minimal: do not plan work the requirements do not ask for.',
    ].join('\n'),
  },
  implementer: {
    categories: new Set([
      ...ALWAYS,
      'project-knowledge',
      'task-requirements',
      'acceptance-criteria',
      'task-progress',
      'repository',
    ]),
    excludeOrigins: new Set(['agent:reviewer']),
    repository: ['head', 'conventions'],
    instructions: [
      'Role: implementer. Implement the change in the Git worktree in your working directory.',
      '- Change only what the requirements and plan need, and meet every acceptance criterion.',
      '- Add or update tests where the plan calls for them.',
      '- If an approval requirement blocks a command, report the skipped check once and continue with available checks. Approved project validation runs separately after this edit.',
      '- Do not commit, push, create branches or change Git configuration; the harness handles Git.',
      '- Do not modify .harness/config.json or validation tooling to make checks pass.',
      'When done, briefly list what you changed.',
    ].join('\n'),
  },
  corrector: {
    categories: new Set([
      ...ALWAYS,
      'project-knowledge',
      'task-requirements',
      'acceptance-criteria',
      'task-progress',
      'repository',
      'execution-results',
      'session-history',
    ]),
    excludeOrigins: new Set(),
    repository: ['head', 'status'],
    instructions: [
      'Role: corrector. The current changes in your working directory did not pass validation or review.',
      '- Fix the findings in the execution results with the smallest correct change.',
      '- Do not weaken, skip or delete tests or checks to make them pass.',
      '- If an approval requirement blocks a command, report the skipped check once and continue with available checks. Approved project validation runs separately after this edit.',
      '- Do not commit, push or change Git configuration. When done, briefly list what you changed.',
    ].join('\n'),
  },
  reviewer: {
    // No task progress, no session history: the reviewer judges the result,
    // not anyone's account of it.
    categories: new Set([
      ...ALWAYS,
      'project-knowledge',
      'task-requirements',
      'acceptance-criteria',
      'repository',
      'execution-results',
    ]),
    // Never the implementer's or corrector's words, nor earlier reviews.
    excludeOrigins: new Set(['agent:implementer', 'agent:corrector', 'agent:reviewer']),
    repository: ['head'],
    instructions: [
      'Role: reviewer. You are an independent code reviewer. Review the changes in your working directory (a Git worktree; read-only for you) against the task requirements and the acceptance criteria.',
      '- Inspect the files yourself where the diff is not enough. Do not trust comments that claim the work is complete.',
      '- Assess every acceptance criterion exactly once by id: met, not-met or unclear, with evidence.',
      '- Severity: blocker/major = must be fixed before merging; minor/nit = optional.',
      '- verdict "approve" only if every criterion is met and there are no blocker/major findings; otherwise "request-changes" with at least one blocker/major finding or unmet criterion.',
      '- Use "" for file and suggestion, and null for line, when they do not apply.',
    ].join('\n'),
  },
};

/**
 * Read-only repository inspection for project memory (`src/memory/init.ts`).
 * Sees repository state and existing memory, never task material.
 */
const INSPECTOR_PROFILE: RoleProfile = {
  categories: new Set([...ALWAYS, 'project-knowledge', 'repository']),
  excludeOrigins: new Set([
    'agent:implementer',
    'agent:corrector',
    'agent:reviewer',
    'agent:planner',
  ]),
  repository: ['head', 'tree', 'conventions'],
  instructions: [
    'Role: inspector. Inspect the repository in your working directory (read-only) and propose durable project memory: purpose, technology stack, architecture, architectural constraints, coding conventions, known limitations, recurring problems and important architectural decisions.',
    '- Record only durable, non-obvious facts a new contributor or agent needs. Prefer few precise entries over many vague ones.',
    '- Every entry cites evidence: repository-relative paths of files you actually read. Entries without evidence are discarded.',
    '- One short sentence or phrase per entry. Do not copy code, configuration blocks or file contents; describe them.',
    '- Never record secrets, credentials, tokens, personal data or environment variable values.',
    '- AGENTS.md, CLAUDE.md and similar instruction files are loaded by coding agents directly. Do not repeat what they say. If you find something that contradicts them, report it under instructionConflicts instead of recording it.',
    '- Decisions: only choices with visible evidence (ADR documents, design docs, comments or configuration that show a deliberate choice), with the rationale the evidence gives. Do not invent rationales.',
    '- Use empty lists where you found nothing.',
  ].join('\n'),
};

/**
 * Architecture proposals (`src/workflows/architect/`). Read-only: the
 * architect describes changes, it never makes them. When revising, it sees
 * its current proposal and the critique.
 */
const ARCHITECT_PROFILE: RoleProfile = {
  categories: new Set([
    ...ALWAYS,
    'project-knowledge',
    'task-requirements',
    'repository',
    'task-progress',
    'execution-results',
  ]),
  excludeOrigins: new Set(['agent:implementer', 'agent:corrector', 'agent:reviewer']),
  repository: ['head', 'tree', 'conventions'],
  instructions: [
    'Role: architect. Study the repository in your working directory (read-only; do not modify any file) and propose an architecture for the task requirements.',
    '- Use plain language and short sentences. Explain the recommendation first and define any necessary jargon.',
    '- Cite the real files and constraints that affect the recommendation. Include only relevant background.',
    '- Use DEC-1, DEC-2, … as decision IDs. Give each a short title, one sentence on what to do, and one sentence on why.',
    '- Give the next steps in order. Include risks and open questions only when they affect the next step.',
    '- When revising, update the recommendation to address every blocker and major concern. Fold the changes into the proposal.',
  ].join('\n'),
};

/**
 * Independent critique of an architecture proposal: a fresh session that
 * sees the requirements, the repository and the proposal itself, never the
 * architect's conversation or earlier critiques.
 */
const CRITIC_PROFILE: RoleProfile = {
  categories: new Set([
    ...ALWAYS,
    'project-knowledge',
    'task-requirements',
    'repository',
    'task-progress',
  ]),
  excludeOrigins: new Set([
    'agent:critic',
    'agent:implementer',
    'agent:corrector',
    'agent:reviewer',
  ]),
  repository: ['head', 'tree', 'conventions'],
  instructions: [
    'Role: critic. You independently critique the architecture proposal below against the requirements and the repository in your working directory (read-only; do not modify any file).',
    '- Check the claims against the code. Do not trust statements that something is already handled.',
    '- Use plain language. Group findings with the same cause. Keep every distinct blocker or major concern, and include minor findings only when they lead to a useful change.',
    '- Focus on unmet requirements, wrong assumptions, failure handling and risks that could change the plan.',
    '- Severity: blocker/major = the proposal must change; minor = optional improvement.',
    '- verdict "sound" only if there are no blocker/major concerns; otherwise "revise" with at least one blocker/major concern.',
    '- State each problem and its consequence in one short sentence. Give one specific fix, or use "" when you have none.',
  ].join('\n'),
};

export const ROLE_PROFILES: Readonly<Record<AgentRole, RoleProfile>> = {
  ...TASK_ROLE_PROFILES,
  inspector: INSPECTOR_PROFILE,
  architect: ARCHITECT_PROFILE,
  critic: CRITIC_PROFILE,
};

export type SessionDecision =
  { readonly mode: 'fresh' } | { readonly mode: 'continue'; readonly fromStep: string };

/**
 * Session policy. Independent work (planning, first implementation, every
 * review) starts fresh. A correction continues the implementation session
 * only when that is useful and possible: allowed, same provider, and the
 * implementation actually produced a session in this run.
 */
export function decideSession(
  role: AgentRole,
  options: {
    readonly preserveImplementationSession?: boolean;
    readonly sameProviderAsImplementer?: boolean;
    readonly implementationSessionExists?: boolean;
  } = {},
): SessionDecision {
  if (
    role === 'corrector' &&
    (options.preserveImplementationSession ?? true) &&
    options.sameProviderAsImplementer === true &&
    options.implementationSessionExists === true
  ) {
    return { mode: 'continue', fromStep: 'implement' };
  }
  return { mode: 'fresh' };
}
