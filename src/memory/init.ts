import path from 'node:path';

import { z } from 'zod';

import { ContextBuilder } from '../context/builder.js';
import { RepositoryContextSource } from '../context/repository.js';
import { ContextSanitizer, isSensitivePath } from '../context/sanitize.js';
import type { ApprovalHandler } from '../orchestration/approvals.js';
import type { WorkflowEventListener } from '../orchestration/events.js';
import type { WorkflowEngine, WorkflowRunResult } from '../orchestration/orchestrator.js';
import { detectProject } from '../validation/detect.js';
import { defineWorkflow } from '../workflows/define.js';
import { stepsFor } from '../workflows/steps.js';
import { END, StepError } from '../workflows/workflow.js';
import { splitNul } from '../workspace/git.js';
import { detectRepository } from '../workspace/repository.js';
import { memoryContextItems } from './context.js';
import {
  compareWithInstructions,
  readInstructionStatements,
  type InstructionStatement,
} from './instructions.js';
import {
  MEMORY_SECTIONS,
  SECTION_TITLES,
  type MemorySection,
  type ProjectMemory,
} from './model.js';
import type { ProjectMemoryManager } from './store.js';
import { contentProblems, MemoryUpdateSchema, type MemoryOperationInput } from './updates.js';

// Agent-facing schema: portable (every property required, no string-length
// keywords; limits are refinements).
const Text = (max: number) =>
  z
    .string()
    .refine((s) => s.trim().length > 0 && s.length <= max, {
      error: `must be 1–${String(max)} characters`,
    })
    // Redacted on arrival, so secrets an agent emits are not kept in the run
    // state either; the redaction marker still makes the item rejected below.
    .transform((s) => new ContextSanitizer().sanitize(s).text);
const Evidence = z.array(z.string()).max(10);
const FactSchema = z.object({ text: Text(600), evidence: Evidence });

export const InitialMemoryProposalSchema = z.object({
  purpose: z.array(FactSchema).max(3),
  stack: z.array(FactSchema).max(20),
  architecture: z.array(FactSchema).max(15),
  constraints: z.array(FactSchema).max(20),
  conventions: z.array(FactSchema).max(30),
  limitations: z.array(FactSchema).max(15),
  recurringProblems: z.array(FactSchema).max(15),
  decisions: z
    .array(
      z.object({
        title: Text(200),
        decision: Text(1000),
        rationale: Text(1000),
        evidence: Evidence,
      }),
    )
    .max(20),
  /** Statements in AGENTS.md/CLAUDE.md that the repository appears to contradict. Shown for review; never stored. */
  instructionConflicts: z
    .array(z.object({ file: Text(200), statement: Text(500), note: Text(500) }))
    .max(20),
});
export type InitialMemoryProposal = z.output<typeof InitialMemoryProposalSchema>;

const PROPOSAL_SECTIONS: Readonly<Record<MemorySection, keyof InitialMemoryProposal>> = {
  purpose: 'purpose',
  stack: 'stack',
  architecture: 'architecture',
  constraints: 'constraints',
  conventions: 'conventions',
  limitations: 'limitations',
  'recurring-problems': 'recurringProblems',
};

export const DroppedItemSchema = z.object({
  section: z.string(),
  text: z.string(),
  reason: z.string(),
});
export type DroppedItem = z.output<typeof DroppedItemSchema>;

export interface NormalizedProposal {
  readonly operations: MemoryOperationInput[];
  readonly dropped: DroppedItem[];
  readonly conflicts: { file: string; statement: string; note: string }[];
}

/**
 * Turns the inspector's proposal into structured memory operations,
 * deterministically. Drops (with a reason) anything that:
 * - has no evidence among the repository's tracked files (or cites sensitive files),
 * - contains secrets, code or transcripts,
 * - repeats or contradicts AGENTS.md/CLAUDE.md (conflicts are reported for review),
 * - duplicates existing memory or another proposed item.
 */
export function normalizeInitProposal(
  proposal: InitialMemoryProposal,
  context: {
    readonly trackedFiles: ReadonlySet<string>;
    readonly existing: ProjectMemory;
    readonly instructions: readonly InstructionStatement[];
    readonly sanitizer?: ContextSanitizer;
    readonly validationConfig?: MemoryOperationInput;
  },
): NormalizedProposal {
  const sanitizer = context.sanitizer ?? new ContextSanitizer();
  const operations: MemoryOperationInput[] = [];
  const dropped: DroppedItem[] = [];
  const conflicts = proposal.instructionConflicts.map((c) => ({
    file: c.file,
    statement: c.statement,
    note: c.note,
  }));
  // Existing memory and already accepted proposals act like statements to dedupe against.
  const known: InstructionStatement[] = MEMORY_SECTIONS.flatMap((s) =>
    context.existing.entries[s].map((e) => ({ file: 'memory', line: 0, text: e.text })),
  );
  const knownDecisions = context.existing.decisions.map((d) => ({
    file: 'memory',
    line: 0,
    text: d.title,
  }));

  const evidence = (paths: readonly string[]) => {
    const valid: string[] = [];
    for (const raw of paths) {
      const p = raw.trim().replace(/^\.\//, '').replace(/\/+$/, '');
      if (p === '' || path.isAbsolute(p) || p.split('/').includes('..') || isSensitivePath(p))
        continue;
      const tracked =
        context.trackedFiles.has(p) || [...context.trackedFiles].some((f) => f.startsWith(`${p}/`));
      if (tracked && !valid.includes(p)) valid.push(p);
    }
    return valid;
  };
  const screen = (
    section: string,
    text: string,
    paths: readonly string[],
    dedupeAgainst: InstructionStatement[],
    multiline = false,
  ) => {
    const problems = contentProblems(text, sanitizer, multiline);
    if (problems.length > 0) {
      dropped.push({ section, text: excerpt(text, sanitizer), reason: problems.join('; ') });
      return undefined;
    }
    const valid = evidence(paths);
    if (valid.length === 0) {
      dropped.push({
        section,
        text: excerpt(text, sanitizer),
        reason: 'no evidence among tracked repository files',
      });
      return undefined;
    }
    const overlap = compareWithInstructions(text, context.instructions);
    if (overlap?.kind === 'duplicate') {
      dropped.push({
        section,
        text: excerpt(text, sanitizer),
        reason: `already in ${overlap.statement.file}:${String(overlap.statement.line)}`,
      });
      return undefined;
    }
    if (overlap?.kind === 'conflict') {
      dropped.push({
        section,
        text: excerpt(text, sanitizer),
        reason: `contradicts ${overlap.statement.file}:${String(overlap.statement.line)}`,
      });
      conflicts.push({
        file: overlap.statement.file,
        statement: overlap.statement.text,
        note: `Proposed memory says: ${excerpt(text, sanitizer)}`,
      });
      return undefined;
    }
    if (compareWithInstructions(text, dedupeAgainst, 0.8)?.kind === 'duplicate') {
      dropped.push({
        section,
        text: excerpt(text, sanitizer),
        reason: 'duplicates existing or other proposed memory',
      });
      return undefined;
    }
    dedupeAgainst.push({ file: 'proposal', line: 0, text });
    return valid;
  };

  for (const section of MEMORY_SECTIONS) {
    for (const fact of proposal[PROPOSAL_SECTIONS[section]] as {
      text: string;
      evidence: string[];
    }[]) {
      const paths = screen(SECTION_TITLES[section], fact.text, fact.evidence, known);
      if (paths) operations.push({ op: 'add-entry', section, text: fact.text.trim(), paths });
    }
  }
  for (const decision of proposal.decisions) {
    const paths = screen(
      'Decisions',
      `${decision.title}\n${decision.decision}\n${decision.rationale}`,
      decision.evidence,
      knownDecisions,
      true,
    );
    if (paths) {
      operations.push({
        op: 'add-decision',
        title: decision.title.trim(),
        decision: decision.decision.trim(),
        rationale: decision.rationale.trim(),
        status: 'accepted',
        paths,
      });
    }
  }
  if (context.validationConfig && !context.existing.hasConfig)
    operations.push(context.validationConfig);
  return { operations, dropped, conflicts };
}

/** Short, sanitized quote for review material (dropped items may hold secrets). */
function excerpt(text: string, sanitizer: ContextSanitizer): string {
  const flat = sanitizer.sanitize(text).text.replace(/\s+/g, ' ').trim();
  return flat.length > 160 ? `${flat.slice(0, 157)}…` : flat;
}

// ---------------------------------------------------------------------------
// Workflow

export const ProjectInitInputSchema = z.object({ repository: z.string().min(1) });

const PreviewFileSchema = z.object({
  file: z.string(),
  before: z.string().nullable(),
  after: z.string(),
  diff: z.string(),
});
export const InitReviewMaterialSchema = z.object({
  update: MemoryUpdateSchema,
  preview: z.array(PreviewFileSchema),
  dropped: z.array(DroppedItemSchema),
  conflicts: z.array(z.object({ file: z.string(), statement: z.string(), note: z.string() })),
});

export const ProjectInitResultSchema = z.object({
  files: z.array(z.string()),
  updateId: z.string(),
  operations: z.number().int(),
  dropped: z.array(DroppedItemSchema),
  conflicts: z.array(z.object({ file: z.string(), statement: z.string(), note: z.string() })),
});
export type ProjectInitResult = z.output<typeof ProjectInitResultSchema>;

export interface ProjectInitWorkflowOptions {
  readonly manager: ProjectMemoryManager;
  /** Provider for the read-only inspector. Default `claude-code`. */
  readonly agent?: string;
  readonly model?: string;
  readonly contextBuilder?: ContextBuilder;
  readonly timeoutMs?: number;
  /** Propose `.harness/config.json` from detected commands if missing. Default true. */
  readonly proposeValidationConfig?: boolean;
}

/**
 * inspect (read-only agent) → normalize (deterministic) → review (human) →
 * apply (deterministic, compare-and-swap). Nothing is written before the
 * review approves the exact update shown.
 */
export function createProjectInitWorkflow(options: ProjectInitWorkflowOptions) {
  const step = stepsFor(ProjectInitInputSchema);
  const manager = options.manager;
  const git = manager.git;
  const builder = options.contextBuilder ?? new ContextBuilder();

  const inspect = step.agent({
    id: 'inspect',
    description: 'A read-only agent inspects the repository and proposes project memory',
    agent: options.agent ?? 'claude-code',
    ...(options.model !== undefined && { model: options.model }),
    mode: 'read-only',
    output: InitialMemoryProposalSchema,
    retry: { maxAttempts: 2 },
    timeoutMs: options.timeoutMs ?? 20 * 60_000,
    prompt: async (ctx) => {
      const root = ctx.input.repository;
      const existing = await manager.load(root);
      const repository = new RepositoryContextSource(git, root);
      const built = await builder.build({
        role: 'inspector',
        stage: 'project-init',
        taskId: `init:${ctx.runId}`,
        session: { mode: 'fresh' },
        items: memoryContextItems(existing, { maxTasks: 0 }),
        sources: [
          {
            id: 'source:repository',
            categories: ['repository'],
            load: ({ profile }) => repository.load(profile.repository),
          },
        ],
      });
      return { text: built.text, context: built.manifest };
    },
    next: 'normalize',
  });

  const normalize = step.tool({
    id: 'normalize',
    description:
      'Check evidence, remove secrets, code and duplicates of AGENTS.md/CLAUDE.md, build the update',
    output: InitReviewMaterialSchema,
    run: async (ctx) => {
      const root = ctx.input.repository;
      const existing = await manager.load(root);
      const tracked = new Set(splitNul(await git.output(['ls-files', '-z'], root)));
      const instructions = await readInstructionStatements({ root });
      let validationConfig: MemoryOperationInput | undefined;
      if ((options.proposeValidationConfig ?? true) && !existing.memory.hasConfig) {
        const detection = await detectProject(root);
        if (detection.suggestions.length > 0) {
          validationConfig = {
            op: 'create-config',
            validation: { commands: [...detection.suggestions], failFast: false },
          };
        }
      }
      const normalized = normalizeInitProposal(ctx.require(inspect), {
        trackedFiles: tracked,
        existing: existing.memory,
        instructions,
        ...(validationConfig && { validationConfig }),
      });
      if (normalized.operations.length === 0) {
        throw new StepError('The inspection produced no usable project memory', {
          retryable: false,
          details: { dropped: normalized.dropped, conflicts: normalized.conflicts },
        });
      }
      const update = await manager.propose(root, {
        summary: `Initial project memory (${String(normalized.operations.length)} items) proposed by a read-only inspection`,
        source: { kind: 'init', ref: `run:${ctx.runId}` },
        operations: normalized.operations,
      });
      const preview = await manager.preview(root, update);
      return {
        update,
        preview: [...preview.files],
        dropped: normalized.dropped,
        conflicts: normalized.conflicts,
      };
    },
    next: 'review',
  });

  const review = step.approval({
    id: 'review',
    description: 'A user reviews the proposed project memory before it becomes authoritative',
    request: (ctx) => {
      const material = ctx.require(normalize);
      return {
        title: `Approve initial project memory for ${ctx.input.repository}?`,
        summary: [
          material.update.summary,
          ...material.preview.map((f) => `${f.before === null ? 'create' : 'update'} ${f.file}`),
          material.dropped.length > 0
            ? `Left out: ${String(material.dropped.length)} item(s) (see details.dropped)`
            : 'Nothing was left out.',
          material.conflicts.length > 0
            ? `Possible conflicts with agent instruction files: ${String(material.conflicts.length)} (see details.conflicts; not stored)`
            : 'No conflicts with AGENTS.md/CLAUDE.md found.',
          'Nothing is written or committed before you approve. Approving writes only these files.',
        ].join('\n'),
        details: {
          update: material.update,
          files: material.preview,
          dropped: material.dropped,
          conflicts: material.conflicts,
        },
      };
    },
    next: 'apply',
  });

  const apply = step.tool({
    id: 'apply',
    description: 'Write exactly the approved update (refuses if the files changed meanwhile)',
    output: z.object({ files: z.array(z.string()) }),
    retry: { maxAttempts: 1 },
    run: async (ctx) => {
      const decision = ctx.require(review);
      const { update } = ctx.require(normalize);
      try {
        return await manager.apply(ctx.input.repository, update, {
          approve: () => decision.approved,
        });
      } catch (error) {
        throw new StepError(error instanceof Error ? error.message : String(error), {
          retryable: false,
        });
      }
    },
    next: END,
  });

  return defineWorkflow({
    id: 'project-init',
    description: 'Inspect a repository (read-only) and propose initial project memory for review',
    input: ProjectInitInputSchema,
    output: ProjectInitResultSchema,
    steps: [inspect, normalize, review, apply],
    maxStepExecutions: 10,
    result: (ctx) => {
      const material = ctx.require(normalize);
      return {
        files: ctx.require(apply).files,
        updateId: material.update.id,
        operations: material.update.operations.length,
        dropped: material.dropped,
        conflicts: material.conflicts,
      };
    },
  });
}

export interface ProjectInitDependencies {
  readonly engine: WorkflowEngine;
  readonly manager: ProjectMemoryManager;
  readonly contextBuilder?: ContextBuilder;
}

export interface ProjectInitOptions extends Omit<
  ProjectInitWorkflowOptions,
  'manager' | 'contextBuilder'
> {
  /** Any directory inside the repository. */
  readonly repository: string;
  /** Reviews the proposal. Without it the run ends rejected and nothing is written. */
  readonly approve?: ApprovalHandler;
  readonly signal?: AbortSignal;
  readonly onEvent?: WorkflowEventListener;
}

/** Runs the project initialization workflow in the repository (read-only agent). */
export async function runProjectInit(
  deps: ProjectInitDependencies,
  options: ProjectInitOptions,
): Promise<WorkflowRunResult<ProjectInitResult>> {
  const info = await detectRepository(deps.manager.git, options.repository);
  const workflow = createProjectInitWorkflow({
    manager: deps.manager,
    ...(deps.contextBuilder && { contextBuilder: deps.contextBuilder }),
    ...(options.agent !== undefined && { agent: options.agent }),
    ...(options.model !== undefined && { model: options.model }),
    ...(options.timeoutMs !== undefined && { timeoutMs: options.timeoutMs }),
    ...(options.proposeValidationConfig !== undefined && {
      proposeValidationConfig: options.proposeValidationConfig,
    }),
  });
  return deps.engine.run(
    workflow,
    { repository: info.root },
    {
      workingDirectory: info.root,
      ...(options.approve && { approvals: options.approve }),
      ...(options.signal && { signal: options.signal }),
      ...(options.onEvent && { onEvent: options.onEvent }),
    },
  );
}
