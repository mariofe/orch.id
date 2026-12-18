import { z } from 'zod';

import { ContextSanitizer, isSensitivePath } from '../context/sanitize.js';
import { ValidationCommandListSchema } from '../validation/commands.js';
import {
  DECISION_STATUSES,
  DecisionIdSchema,
  EntryIdSchema,
  MEMORY_PATHS,
  MEMORY_SECTIONS,
  MemoryError,
  MemorySourceSchema,
  RelativePathSchema,
  SECTION_DOCUMENT,
  SECTION_ID_PREFIX,
  SECTION_TITLES,
  TaskRecordSchema,
  taskRecordPath,
  type Decision,
  type MemoryEntry,
  type MemorySection,
  type MemorySource,
  type ProjectMemory,
  type TaskRecord,
} from './model.js';

const Section = z.enum(MEMORY_SECTIONS);
const Paths = z.array(RelativePathSchema).max(20);
const Reason = z.string().min(1).max(500);

export const MemoryTargetSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('entry'), section: Section, id: EntryIdSchema }),
  z.strictObject({ kind: z.literal('decision'), id: DecisionIdSchema }),
]);
export type MemoryTarget = z.output<typeof MemoryTargetSchema>;

/**
 * One structured change. Updates are lists of these: memory is never
 * rewritten wholesale, so every change can be reviewed and applied exactly.
 */
export const MemoryOperationSchema = z.discriminatedUnion('op', [
  z.strictObject({
    op: z.literal('add-entry'),
    section: Section,
    text: z.string().min(1).max(1000),
    paths: Paths.default([]),
  }),
  z.strictObject({
    op: z.literal('update-entry'),
    section: Section,
    id: EntryIdSchema,
    text: z.string().min(1).max(1000).optional(),
    paths: Paths.optional(),
  }),
  z.strictObject({
    op: z.literal('remove-entry'),
    section: Section,
    id: EntryIdSchema,
    reason: Reason,
  }),
  /** Marks information as outdated: kept for review, no longer authoritative. */
  z.strictObject({ op: z.literal('mark-stale'), target: MemoryTargetSchema, reason: Reason }),
  /** Confirms an entry or decision against the current commit (clears `stale`). */
  z.strictObject({ op: z.literal('confirm'), target: MemoryTargetSchema }),
  z.strictObject({
    op: z.literal('add-decision'),
    title: z.string().min(1).max(200),
    decision: z.string().min(1).max(2000),
    rationale: z.string().min(1).max(2000),
    status: z.enum(['proposed', 'accepted']).default('proposed'),
    paths: Paths.default([]),
  }),
  z.strictObject({
    op: z.literal('set-decision-status'),
    id: DecisionIdSchema,
    status: z.enum(DECISION_STATUSES),
    reason: Reason,
    supersededBy: DecisionIdSchema.optional(),
  }),
  /** Adds a completed task's summary. Task records are never overwritten. */
  z.strictObject({
    op: z.literal('record-task'),
    task: TaskRecordSchema.omit({ version: true, source: true }),
  }),
  /** Creates `.harness/config.json` if there is none. Running the commands still needs authorization. */
  z.strictObject({
    op: z.literal('create-config'),
    validation: z.strictObject({
      commands: ValidationCommandListSchema,
      failFast: z.boolean().default(false),
    }),
  }),
]);
export type MemoryOperation = z.output<typeof MemoryOperationSchema>;
export type MemoryOperationInput = z.input<typeof MemoryOperationSchema>;

export const MemoryUpdateSchema = z.strictObject({
  id: z.string().min(1).max(100),
  summary: z.string().min(1).max(500),
  source: MemorySourceSchema,
  createdAt: z.string().min(1),
  /**
   * sha256 of each file the update changes, as it was when proposed (`null`:
   * the file must not exist). Applying refuses if any differs, so an update
   * never overwrites changes made after it was proposed.
   */
  base: z.record(z.string(), z.string().nullable()),
  operations: z.array(MemoryOperationSchema).min(1).max(200),
});
export type MemoryUpdate = z.output<typeof MemoryUpdateSchema>;

export interface ApplyOptions {
  readonly now: Date;
  /** Current commit: recorded as `verifiedAt` for entries with evidence paths. */
  readonly head?: string;
  readonly source: MemorySource;
  readonly sanitizer?: ContextSanitizer;
}

export interface AppliedOperations {
  readonly memory: ProjectMemory;
  /** Repository-relative files that change. */
  readonly touched: ReadonlySet<string>;
  /** Content of a new `.harness/config.json` (create-config). */
  readonly config?: string;
}

/**
 * Applies operations to an in-memory copy. Pure: no I/O. Throws
 * `INVALID_MEMORY_UPDATE` listing every problem (unknown ids, secrets, code,
 * transcripts, sensitive paths, duplicate task records, …); nothing is
 * applied partially.
 */
export function applyOperations(
  memory: ProjectMemory,
  operations: readonly MemoryOperationInput[],
  options: ApplyOptions,
): AppliedOperations {
  const sanitizer = options.sanitizer ?? new ContextSanitizer();
  const now = options.now.toISOString();
  const problems: string[] = [];
  const touched = new Set<string>();
  const entries = Object.fromEntries(
    MEMORY_SECTIONS.map((s) => [s, memory.entries[s].map((e) => ({ ...e }))]),
  ) as Record<MemorySection, MemoryEntry[]>;
  const decisions: Decision[] = memory.decisions.map((d) => ({ ...d }));
  const tasks: TaskRecord[] = [...memory.tasks];
  let hasConfig = memory.hasConfig;
  let config: string | undefined;

  const touchSection = (section: MemorySection) =>
    touched.add(MEMORY_PATHS[SECTION_DOCUMENT[section]]);
  const findEntry = (section: MemorySection, id: string, label: string) => {
    const entry = entries[section].find((e) => e.id === id);
    if (!entry) problems.push(`${label}: no entry "${id}" under ${SECTION_TITLES[section]}`);
    return entry;
  };
  const findDecision = (id: string, label: string) => {
    const decision = decisions.find((d) => d.id === id);
    if (!decision) problems.push(`${label}: no decision ${id}`);
    return decision;
  };
  const check = (label: string, text: string, multiline = false) => {
    for (const problem of contentProblems(text, sanitizer, multiline))
      problems.push(`${label}: ${problem}`);
  };
  const checkPaths = (label: string, paths: readonly string[]) => {
    for (const p of paths)
      if (isSensitivePath(p)) problems.push(`${label}: "${p}" is a sensitive file`);
  };

  operations.forEach((input, index) => {
    const parsed = MemoryOperationSchema.safeParse(input);
    const label = `operation ${String(index + 1)}`;
    if (!parsed.success) {
      problems.push(`${label}: ${z.prettifyError(parsed.error).replace(/\n/g, ' ')}`);
      return;
    }
    const op = parsed.data;
    switch (op.op) {
      case 'add-entry': {
        check(label, op.text);
        checkPaths(label, op.paths);
        const text = collapse(op.text);
        if (entries[op.section].some((e) => normalize(e.text) === normalize(text))) {
          problems.push(
            `${label}: the same entry already exists under ${SECTION_TITLES[op.section]}`,
          );
          return;
        }
        entries[op.section].push({
          id: nextId(
            SECTION_ID_PREFIX[op.section],
            entries[op.section].map((e) => e.id),
          ),
          text,
          paths: op.paths,
          ...(op.paths.length > 0 && options.head !== undefined && { verifiedAt: options.head }),
          recordedAt: now,
        });
        touchSection(op.section);
        return;
      }
      case 'update-entry': {
        const entry = findEntry(op.section, op.id, label);
        if (!entry) return;
        if (op.text !== undefined) {
          check(label, op.text);
          entry.text = collapse(op.text);
        }
        if (op.paths !== undefined) {
          checkPaths(label, op.paths);
          entry.paths = op.paths;
        }
        entry.recordedAt = now;
        if (entry.paths.length > 0 && options.head !== undefined) entry.verifiedAt = options.head;
        delete entry.stale;
        touchSection(op.section);
        return;
      }
      case 'remove-entry': {
        if (!findEntry(op.section, op.id, label)) return;
        entries[op.section] = entries[op.section].filter((e) => e.id !== op.id);
        touchSection(op.section);
        return;
      }
      case 'mark-stale':
      case 'confirm': {
        const item =
          op.target.kind === 'entry'
            ? findEntry(op.target.section, op.target.id, label)
            : findDecision(op.target.id, label);
        if (!item) return;
        if (op.op === 'mark-stale') {
          check(label, op.reason);
          item.stale = { reason: collapse(op.reason), detectedAt: now };
        } else {
          if (options.head === undefined) {
            problems.push(`${label}: confirming needs the current commit`);
            return;
          }
          delete item.stale;
          item.verifiedAt = options.head;
        }
        if (op.target.kind === 'entry') touchSection(op.target.section);
        else {
          (item as Decision).updatedAt = now;
          touched.add(MEMORY_PATHS.decisions);
        }
        return;
      }
      case 'add-decision': {
        check(label, `${op.title}\n${op.decision}\n${op.rationale}`, true);
        checkPaths(label, op.paths);
        decisions.push({
          id: nextId(
            'ADR',
            decisions.map((d) => d.id),
          ),
          title: collapse(op.title),
          decision: op.decision.trim(),
          rationale: op.rationale.trim(),
          status: op.status,
          source: options.source,
          createdAt: now,
          updatedAt: now,
          paths: op.paths,
          ...(op.paths.length > 0 && options.head !== undefined && { verifiedAt: options.head }),
        });
        touched.add(MEMORY_PATHS.decisions);
        return;
      }
      case 'set-decision-status': {
        const decision = findDecision(op.id, label);
        if (!decision) return;
        check(label, op.reason);
        if (op.status === 'superseded') {
          if (op.supersededBy === undefined) {
            problems.push(`${label}: a superseded decision needs supersededBy`);
            return;
          }
          if (op.supersededBy === op.id || !decisions.some((d) => d.id === op.supersededBy)) {
            problems.push(
              `${label}: supersededBy ${op.supersededBy} is not another existing decision`,
            );
            return;
          }
          decision.supersededBy = op.supersededBy;
        } else if (op.supersededBy !== undefined) {
          problems.push(`${label}: supersededBy only applies to status "superseded"`);
          return;
        }
        decision.status = op.status;
        decision.statusReason = collapse(op.reason);
        decision.updatedAt = now;
        touched.add(MEMORY_PATHS.decisions);
        return;
      }
      case 'record-task': {
        check(label, `${op.task.title}\n${op.task.summary}`, true);
        checkPaths(label, op.task.files);
        if (tasks.some((t) => t.taskId === op.task.taskId)) {
          problems.push(
            `${label}: task "${op.task.taskId}" is already recorded (records are never overwritten)`,
          );
          return;
        }
        tasks.push(TaskRecordSchema.parse({ version: 1, ...op.task, source: options.source }));
        touched.add(taskRecordPath(op.task.taskId));
        return;
      }
      case 'create-config': {
        if (hasConfig) {
          problems.push(`${label}: ${MEMORY_PATHS.config} already exists; it is not overwritten`);
          return;
        }
        hasConfig = true;
        config = configFileContent(op);
        touched.add(MEMORY_PATHS.config);
        return;
      }
    }
  });

  if (problems.length > 0) {
    throw new MemoryError(
      'INVALID_MEMORY_UPDATE',
      `The memory update is invalid:\n- ${problems.join('\n- ')}`,
      problems,
    );
  }
  return {
    memory: { entries, extra: memory.extra, decisions, tasks, hasConfig },
    touched,
    ...(config !== undefined && { config }),
  };
}

/**
 * Why a text must not be stored: secrets, code, conversation transcripts.
 * Memory holds short durable facts, never copies of code or conversations.
 */
export function contentProblems(
  text: string,
  sanitizer: ContextSanitizer,
  multiline = false,
): string[] {
  const problems: string[] = [];
  if (sanitizer.sanitize(text).redactions > 0 || text.includes('[REDACTED]')) {
    problems.push('contains what looks like a secret or credential');
  }
  if (/```|~~~/.test(text))
    problems.push('contains a code block; describe the code instead of copying it');
  const lines = text.split(/\r?\n/);
  if (!multiline && lines.filter((l) => l.trim() !== '').length > 3) {
    problems.push('is longer than a short entry (more than 3 lines)');
  }
  const codeLike = lines.filter((l) =>
    /^\s*(import|export|function|const|let|var|class|def|return|public|private|#include)\b|[;{}]\s*$|=>\s*\{?\s*$/.test(
      l,
    ),
  ).length;
  if (codeLike >= 3) problems.push('looks like copied code; describe the code instead');
  const turns = lines.filter((l) =>
    /^\s*(user|assistant|human|system|ai|claude|codex)\s*:/i.test(l),
  ).length;
  if (turns >= 2)
    problems.push('looks like a conversation transcript; store a short summary instead');
  return problems;
}

function nextId(prefix: string, existing: readonly string[]): string {
  const pattern = new RegExp(`^${prefix}-(\\d+)$`);
  let max = 0;
  for (const id of existing) {
    const n = Number(pattern.exec(id)?.[1] ?? 0);
    if (n > max) max = n;
  }
  return `${prefix}-${String(max + 1)}`;
}

function collapse(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function normalize(text: string): string {
  return collapse(text)
    .toLowerCase()
    .replace(/[.!]+$/, '');
}

/** For callers that build the `create-config` file content. */
export function configFileContent(op: Extract<MemoryOperation, { op: 'create-config' }>): string {
  return `${JSON.stringify({ validation: op.validation }, null, 2)}\n`;
}
