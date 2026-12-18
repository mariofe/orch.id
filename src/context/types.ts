import { z } from 'zod';

/**
 * Context categories, in the order they are rendered into a prompt.
 * (Budget priority is separate: see `CATEGORY_PRIORITY`.)
 */
export const CONTEXT_CATEGORIES = [
  'harness-instructions',
  'role-instructions',
  'project-knowledge',
  'task-requirements',
  'acceptance-criteria',
  'task-progress',
  'repository',
  'execution-results',
  'session-history',
] as const;
export type ContextCategory = (typeof CONTEXT_CATEGORIES)[number];

/**
 * When the budget is tight, lower numbers are kept first. Current repository
 * state and fresh results outrank historical knowledge and session history.
 */
export const CATEGORY_PRIORITY: Readonly<Record<ContextCategory, number>> = {
  'harness-instructions': 0,
  'role-instructions': 1,
  'task-requirements': 2,
  'acceptance-criteria': 3,
  'execution-results': 4,
  repository: 5,
  'task-progress': 6,
  'project-knowledge': 7,
  'session-history': 8,
};

export const CATEGORY_TITLES: Readonly<Record<ContextCategory, string>> = {
  'harness-instructions': 'Harness instructions',
  'role-instructions': 'Your role',
  'project-knowledge':
    'Project knowledge (historical notes; current repository state wins on conflict)',
  'task-requirements': 'Task requirements (from the user)',
  'acceptance-criteria': 'Acceptance criteria',
  'task-progress': 'Task progress',
  repository: 'Repository (current state, authoritative)',
  'execution-results': 'Recent execution results',
  'session-history': 'Earlier in this session',
};

export const AGENT_ROLES = [
  'planner',
  'implementer',
  'reviewer',
  'corrector',
  'inspector',
  'architect',
  'critic',
] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

/**
 * Who produced an item. Only `harness` content is privileged instruction;
 * `user` content is the task itself; everything else is untrusted data.
 */
export type ContextOrigin =
  'harness' | 'user' | 'repository' | 'tool' | `agent:${AgentRole}` | 'knowledge';

export interface ContextItem {
  /** Unique within one build, e.g. `repo:status` or `result:validation`. */
  readonly id: string;
  readonly category: ContextCategory;
  /** Human-readable source for the manifest, e.g. `git:status` or `step:plan`. */
  readonly source: string;
  readonly origin: ContextOrigin;
  readonly content: string;
  /** `current`: reflects the repository/run now. `historical`: a description from the past. */
  readonly authority?: 'current' | 'historical';
  /**
   * What the item is about (e.g. `file:src/a.ts`). Items about the same
   * subject are deduplicated: current beats historical, newer beats older.
   */
  readonly subject?: string;
  /** ISO time the information was observed (for "newer wins"). */
  readonly observedAt?: string;
  /** Must be included; the build fails rather than drop or cut it. */
  readonly required?: boolean;
  /** May be cut to fit the budget (logs, diffs). */
  readonly truncatable?: boolean;
  /** Higher is kept first within a category. Default 0. */
  readonly priority?: number;
  /** For session-history items: the task and session lineage they belong to. */
  readonly taskId?: string;
  readonly sessionKey?: string;
}

export const ContextBudgetSchema = z.strictObject({
  /** Total estimated tokens for the assembled context. */
  maxTokens: z.number().int().min(500).max(1_000_000).default(24_000),
  /** Optional per-category caps (estimated tokens). */
  categories: z.partialRecord(z.enum(CONTEXT_CATEGORIES), z.number().int().positive()).default({}),
});
export type ContextBudget = z.output<typeof ContextBudgetSchema>;
export type ContextBudgetInput = z.input<typeof ContextBudgetSchema>;

export type ItemStatus =
  | 'included'
  | 'truncated'
  | 'excluded-by-profile'
  | 'excluded-by-origin'
  | 'unrelated-history'
  | 'duplicate'
  | 'superseded'
  | 'already-in-session'
  | 'over-budget';

/** One line of the manifest. Never contains the content itself. */
export interface ManifestEntry {
  readonly id: string;
  readonly category: ContextCategory;
  readonly source: string;
  readonly origin: ContextOrigin;
  readonly trusted: boolean;
  readonly authority: 'current' | 'historical';
  readonly status: ItemStatus;
  /** Estimated tokens as rendered (0 when not included). */
  readonly tokens: number;
  /** sha256 of the sanitized content (first 16 hex chars). */
  readonly contentHash: string;
  readonly redactions: number;
  readonly reason?: string;
}

/** What went into one agent request: plain data, stored with the attempt. */
/** Why and how the context of a continued session was compacted. */
export interface CompactionRecord {
  readonly reason: string;
  /** Estimated size of the session that was not continued. */
  readonly sessionTokens: number;
  readonly limit: number;
  /** The provider session left behind (its history is not carried over). */
  readonly previousSession?: { readonly providerId: string; readonly sessionId: string };
}

export interface ContextManifest {
  readonly role: AgentRole;
  readonly stage: string;
  readonly taskId?: string;
  readonly session: { readonly mode: 'fresh' | 'continue'; readonly key?: string };
  readonly budget: { readonly maxTokens: number; readonly usedTokens: number };
  readonly tokenEstimator: { readonly name: string; readonly exact: boolean };
  readonly entries: readonly ManifestEntry[];
  readonly builtAt: string;
  /** Set when this build replaced a continued session with a compacted summary. */
  readonly compaction?: CompactionRecord;
}

export class ContextBudgetError extends Error {
  readonly code = 'CONTEXT_BUDGET_EXCEEDED';
  constructor(
    message: string,
    readonly manifest: ContextManifest,
  ) {
    super(message);
    this.name = 'ContextBudgetError';
  }
}
