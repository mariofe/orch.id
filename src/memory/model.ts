import path from 'node:path';

import { z } from 'zod';

import { HarnessError } from '../core/errors.js';

/**
 * Project memory lives in the managed repository, under `.harness/`, so it is
 * versioned and shared with the code. It is independent of any agent
 * conversation: only reviewed, structured updates change it.
 */
export const MEMORY_DIRECTORY = '.harness';
export const MEMORY_DOCUMENTS = ['project', 'architecture', 'conventions'] as const;
export type MemoryDocumentName = (typeof MEMORY_DOCUMENTS)[number];

export const MEMORY_PATHS = {
  project: '.harness/project.md',
  architecture: '.harness/architecture.md',
  conventions: '.harness/conventions.md',
  decisions: '.harness/decisions.json',
  config: '.harness/config.json',
} as const;
export const TASKS_DIRECTORY = '.harness/tasks';
export const taskRecordPath = (taskId: string): string => `${TASKS_DIRECTORY}/${taskId}.json`;

export const MEMORY_SECTIONS = [
  'purpose',
  'stack',
  'limitations',
  'recurring-problems',
  'architecture',
  'constraints',
  'conventions',
] as const;
export type MemorySection = (typeof MEMORY_SECTIONS)[number];

export const SECTION_DOCUMENT: Readonly<Record<MemorySection, MemoryDocumentName>> = {
  purpose: 'project',
  stack: 'project',
  limitations: 'project',
  'recurring-problems': 'project',
  architecture: 'architecture',
  constraints: 'architecture',
  conventions: 'conventions',
};

export const SECTION_TITLES: Readonly<Record<MemorySection, string>> = {
  purpose: 'Purpose',
  stack: 'Technology stack',
  limitations: 'Known limitations',
  'recurring-problems': 'Recurring problems',
  architecture: 'Overview',
  constraints: 'Architectural constraints',
  conventions: 'Coding conventions',
};

export const DOCUMENT_TITLES: Readonly<Record<MemoryDocumentName, string>> = {
  project: 'Project',
  architecture: 'Architecture',
  conventions: 'Conventions',
};

/** Prefix of generated entry ids (`stack-3`). */
export const SECTION_ID_PREFIX: Readonly<Record<MemorySection, string>> = {
  purpose: 'purpose',
  stack: 'stack',
  limitations: 'limit',
  'recurring-problems': 'problem',
  architecture: 'arch',
  constraints: 'constraint',
  conventions: 'conv',
};

/** Repository-relative path (evidence for an entry). */
export const RelativePathSchema = z
  .string()
  .min(1)
  .max(300)
  .refine(
    (p) =>
      !path.isAbsolute(p) &&
      !/^[A-Za-z]:/.test(p) &&
      !p.split(/[\\/]/).includes('..') &&
      !p.includes('\0'),
    { error: 'must be a repository-relative path inside the repository' },
  );

const CommitSchema = z.string().regex(/^[0-9a-f]{7,64}$/, { error: 'must be a commit SHA' });

export const StaleMarkSchema = z.strictObject({
  reason: z.string().min(1).max(500),
  detectedAt: z.string().min(1),
});
export type StaleMark = z.output<typeof StaleMarkSchema>;

export const EntryIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/, { error: 'must be lowercase kebab-case' });

export const MemoryEntrySchema = z.strictObject({
  id: EntryIdSchema,
  text: z.string().min(1).max(2000),
  /** Files the entry is based on; a change to them makes the entry stale. */
  paths: z.array(RelativePathSchema).max(20).default([]),
  /** Commit at which `paths` were last checked. */
  verifiedAt: CommitSchema.optional(),
  recordedAt: z.string().optional(),
  /** Set when the repository changed under the entry; it is then not authoritative. */
  stale: StaleMarkSchema.optional(),
});
export type MemoryEntry = z.output<typeof MemoryEntrySchema>;

export const MemorySourceSchema = z.strictObject({
  /** `agent` = proposed by an agent and approved by a user. */
  kind: z.enum(['user', 'agent', 'init', 'task', 'staleness']),
  /** E.g. a run id, task id or `agent:inspector`. */
  ref: z.string().min(1).max(200).optional(),
});
export type MemorySource = z.output<typeof MemorySourceSchema>;

export const DECISION_STATUSES = [
  'proposed',
  'accepted',
  'superseded',
  'deprecated',
  'rejected',
] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];
export const DecisionIdSchema = z
  .string()
  .regex(/^ADR-\d{1,5}$/, { error: 'must look like ADR-1' });

export const DecisionSchema = z.strictObject({
  id: DecisionIdSchema,
  title: z.string().min(1).max(200),
  decision: z.string().min(1).max(2000),
  rationale: z.string().min(1).max(2000),
  status: z.enum(DECISION_STATUSES),
  source: MemorySourceSchema,
  createdAt: z.string().min(1),
  updatedAt: z.string().min(1),
  statusReason: z.string().min(1).max(500).optional(),
  supersededBy: DecisionIdSchema.optional(),
  paths: z.array(RelativePathSchema).max(20).default([]),
  verifiedAt: CommitSchema.optional(),
  stale: StaleMarkSchema.optional(),
});
export type Decision = z.output<typeof DecisionSchema>;

export const DecisionsFileSchema = z.strictObject({
  version: z.literal(1),
  decisions: z.array(DecisionSchema),
});

export const TaskIdSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/, { error: 'must be a simple task id' });

/** A completed task's summary. Never a transcript, diff or code. */
export const TaskRecordSchema = z.strictObject({
  version: z.literal(1),
  taskId: TaskIdSchema,
  title: z.string().min(1).max(200),
  outcome: z.enum(['completed', 'failed', 'abandoned']),
  summary: z.string().min(1).max(2000),
  files: z.array(RelativePathSchema).max(200).default([]),
  branch: z.string().min(1).max(200).optional(),
  baseCommit: CommitSchema.optional(),
  commit: CommitSchema.optional(),
  completedAt: z.string().min(1),
  source: MemorySourceSchema,
});
export type TaskRecord = z.output<typeof TaskRecordSchema>;

/** A `## Heading` the harness does not manage, kept verbatim. */
export interface ExtraSection {
  readonly heading: string;
  readonly body: string;
}

export interface ProjectMemory {
  readonly entries: Readonly<Record<MemorySection, readonly MemoryEntry[]>>;
  readonly extra: Readonly<Record<MemoryDocumentName, readonly ExtraSection[]>>;
  readonly decisions: readonly Decision[];
  readonly tasks: readonly TaskRecord[];
  /** Whether `.harness/config.json` exists (it is owned by validation, see `project-config.ts`). */
  readonly hasConfig: boolean;
}

export function emptyMemory(): ProjectMemory {
  return {
    entries: Object.fromEntries(MEMORY_SECTIONS.map((s) => [s, []])) as unknown as Record<
      MemorySection,
      MemoryEntry[]
    >,
    extra: { project: [], architecture: [], conventions: [] },
    decisions: [],
    tasks: [],
    hasConfig: false,
  };
}

export type MemoryErrorCode =
  | 'INVALID_MEMORY'
  | 'INVALID_MEMORY_UPDATE'
  | 'MEMORY_CONFLICT'
  | 'MEMORY_UPDATE_REJECTED'
  | 'UNSAFE_MEMORY_PATH';

export class MemoryError extends HarnessError {
  constructor(
    code: MemoryErrorCode,
    message: string,
    readonly problems: readonly string[] = [],
    options?: ErrorOptions,
  ) {
    super(code, message, options);
  }
}
