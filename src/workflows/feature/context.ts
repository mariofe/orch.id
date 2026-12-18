import type { ContextBuilder, ContextSource } from '../../context/builder.js';
import { knowledgeItems, type ProjectKnowledgeStore } from '../../context/knowledge.js';
import { RepositoryContextSource } from '../../context/repository.js';
import { memoryContextItems } from '../../memory/context.js';
import { readInstructionStatements } from '../../memory/instructions.js';
import { detectStaleMemory } from '../../memory/staleness.js';
import type { ProjectMemoryManager } from '../../memory/store.js';
import {
  decideCompaction,
  estimateSessionTokens,
  type CompactionConfig,
} from '../../context/compaction.js';
import type { AgentRole, CompactionRecord, ContextItem } from '../../context/types.js';
import type { AgentCapabilities } from '../../core/agent/provider.js';
import { ValidationRunReportSchema, type ValidationRunReport } from '../../validation/runner.js';
import type { GitClient } from '../../workspace/git.js';
import type { AgentPrompt, StepContext, StepRef } from '../workflow.js';
import { buildCompactionSummary, renderCompactionSummary } from './compaction.js';
import { formatPlan, formatReviewFeedback, formatValidationForCorrection } from './prompts.js';
import {
  ChangeSnapshotSchema,
  CorrectionRequestSchema,
  ImplementationPlanSchema,
  ReviewSchema,
  type FeatureInput,
} from './schemas.js';
import { z } from 'zod';

const ref = <T>(id: string, outputSchema: z.ZodType<T>): StepRef<T> => ({ id, outputSchema });
const PLAN = ref('plan', ImplementationPlanSchema);
const VALIDATE = ref('validate', ValidationRunReportSchema);
const SNAPSHOT = ref('snapshot', ChangeSnapshotSchema);
const REVIEW = ref('review', ReviewSchema);
const CORRECTION = ref('prepare-correction', CorrectionRequestSchema);
const IMPLEMENT = ref('implement', z.string());
const CORRECT = ref('correct', z.string());

export interface FeatureContextDependencies {
  readonly builder: ContextBuilder;
  /** For on-demand repository state; without it only workflow-provided state is used. */
  readonly git?: GitClient;
  readonly knowledge?: ProjectKnowledgeStore;
  /** Corrector continues the implementation session when possible. */
  readonly continueImplementationSession: boolean;
  /** Project memory from the repository's `.harness/`, read at the base commit (needs `git`). */
  readonly memory?: ProjectMemoryManager;
  readonly maxTaskRecords?: number;
  /** Memory items per base commit, so one run reads memory once. */
  readonly memoryCache?: Map<string, Promise<ContextItem[]>>;
  /** When to replace a continued session with a compacted summary. */
  readonly compaction?: CompactionConfig;
  /** Capabilities of a registered provider (for its context window and session support). */
  readonly capabilities?: (providerId: string) => AgentCapabilities | undefined;
  /** Where to read project memory when the run has no workspace (e.g. `review`). */
  readonly memoryTarget?: { readonly repositoryRoot: string; readonly baseCommit: string };
  /** Additional items offered to a role (the role profile still selects). */
  readonly extraItems?: (role: AgentRole) => ContextItem[];
}

/**
 * On-demand repository state of `directory`, plus project memory and notes
 * of the repository read at `baseCommit` (so edits in a worktree never count).
 */
export function projectContextSources(
  deps: Pick<
    FeatureContextDependencies,
    'git' | 'knowledge' | 'memory' | 'maxTaskRecords' | 'memoryCache'
  >,
  target: {
    readonly directory: string | undefined;
    readonly repositoryRoot?: string;
    readonly baseCommit?: string;
  },
): ContextSource[] {
  const sources: ContextSource[] = [];
  const { directory, repositoryRoot, baseCommit } = target;
  if (directory !== undefined && deps.git) {
    const repository = new RepositoryContextSource(deps.git, directory);
    sources.push({
      id: 'source:repository',
      categories: ['repository'],
      load: ({ profile }) => repository.load(profile.repository),
    });
  }
  if (repositoryRoot !== undefined && baseCommit !== undefined && deps.memory && deps.git) {
    const manager = deps.memory;
    const git = deps.git;
    const key = `${repositoryRoot}@${baseCommit}`;
    const load = async (): Promise<ContextItem[]> => {
      const loaded = await manager.load(repositoryRoot, { ref: baseCommit });
      const [stale, instructions] = await Promise.all([
        detectStaleMemory(git, repositoryRoot, loaded.memory, { head: baseCommit }),
        readInstructionStatements({ root: repositoryRoot, ref: baseCommit, git }),
      ]);
      return memoryContextItems(loaded, {
        stale,
        instructions,
        ...(deps.maxTaskRecords !== undefined && { maxTasks: deps.maxTaskRecords }),
      });
    };
    sources.push({
      id: 'source:project-memory',
      categories: ['project-knowledge'],
      load: () => {
        if (!deps.memoryCache) return load();
        let cached = deps.memoryCache.get(key);
        if (!cached) {
          cached = load();
          deps.memoryCache.set(key, cached);
        }
        return cached;
      },
    });
  }
  if (repositoryRoot !== undefined && deps.knowledge) {
    const store = deps.knowledge;
    sources.push({
      id: 'source:knowledge',
      categories: ['project-knowledge'],
      load: async () => knowledgeItems(await store.list(repositoryRoot)),
    });
  }
  return sources;
}

/** Steps whose turns form the implementation session lineage. */
const LINEAGE_STEPS = ['implement', 'correct'] as const;

interface SessionPlan {
  readonly mode: 'fresh' | 'continue';
  /** Step whose session is continued. */
  readonly from?: string;
  readonly compaction?: CompactionRecord;
}

/**
 * Independent work starts fresh. A correction continues the latest session
 * of the implementation lineage (the last correction's, else the
 * implementation's) when allowed and the session exists, unless that session
 * has outgrown the compaction limit: then it starts fresh with a compacted
 * summary, and the old conversation is left behind.
 */
function planSession(
  role: AgentRole,
  ctx: StepContext<FeatureInput>,
  deps: FeatureContextDependencies,
): SessionPlan {
  if (role !== 'corrector' || !deps.continueImplementationSession) return { mode: 'fresh' };
  const from = ctx.session('correct')
    ? 'correct'
    : ctx.session('implement')
      ? 'implement'
      : undefined;
  const head = from === undefined ? undefined : ctx.session(from);
  if (from === undefined || !head) return { mode: 'fresh' };
  const capabilities = deps.capabilities?.(head.providerId);
  if (!deps.compaction || !capabilities) return { mode: 'continue', from };
  const estimate = estimateSessionTokens(ctx.attempts(), {
    steps: LINEAGE_STEPS,
    providerId: head.providerId,
  });
  const decision = decideCompaction({
    providerId: head.providerId,
    capabilities,
    sessionTokens: estimate.tokens,
    config: deps.compaction,
  });
  if (!decision.compact) return { mode: 'continue', from };
  return {
    mode: 'fresh',
    compaction: {
      reason: decision.reason,
      sessionTokens: decision.sessionTokens,
      limit: decision.limit,
      previousSession: { providerId: head.providerId, sessionId: head.sessionId },
    },
  };
}

/**
 * Builds a feature-workflow prompt through the ContextBuilder. Every role is
 * offered the same pool of task items; the role profile decides what it sees
 * (e.g. the reviewer never gets implementer or corrector output, task progress
 * or session history).
 */
export async function buildFeaturePrompt(
  role: AgentRole,
  ctx: StepContext<FeatureInput>,
  deps: FeatureContextDependencies,
): Promise<AgentPrompt> {
  const workspace = ctx.workspace;
  const session = planSession(role, ctx, deps);
  // Each compaction starts a new session lineage (and a new ledger key).
  const generation =
    ctx.attempts().filter((a) => a.context?.compaction !== undefined).length +
    (session.compaction ? 1 : 0);
  const lineage = `${ctx.runId}:implementation:${String(generation)}`;
  const implementationLine = role === 'implementer' || role === 'corrector';

  const sources = projectContextSources(deps, {
    directory: workspace?.path ?? ctx.workingDirectory,
    ...(workspace
      ? { repositoryRoot: workspace.repositoryRoot, baseCommit: workspace.baseCommit }
      : deps.memoryTarget && {
          repositoryRoot: deps.memoryTarget.repositoryRoot,
          baseCommit: deps.memoryTarget.baseCommit,
        }),
  });

  const built = await deps.builder.build({
    role,
    stage: ctx.failure ? `${role}-after-failure` : role,
    ...(workspace && { taskId: workspace.taskId }),
    session:
      session.mode === 'continue'
        ? { mode: 'continue', key: lineage }
        : { mode: 'fresh', ...(implementationLine && { key: lineage }) },
    items: [
      ...taskItems(role, ctx),
      ...(deps.extraItems?.(role) ?? []),
      // A correction without its earlier conversation gets the compacted summary.
      ...(role === 'corrector' && session.mode === 'fresh' ? [compactedSummaryItem(ctx)] : []),
    ],
    sources,
    ...(session.compaction && { compaction: session.compaction }),
  });
  return {
    text: built.text,
    context: built.manifest,
    ...(role === 'corrector' && session.mode === 'fresh' && { freshSession: true }),
    ...(session.from !== undefined && { sessionFrom: session.from }),
  };
}

function compactedSummaryItem(ctx: StepContext<FeatureInput>): ContextItem {
  const plan = ctx.output(PLAN);
  const validation = ctx.output(VALIDATE);
  const review = ctx.output(REVIEW);
  const snapshot = ctx.output(SNAPSHOT);
  const correction = ctx.output(CORRECTION);
  const summary = buildCompactionSummary({
    ...(plan && { plan }),
    ...(validation && { validation }),
    ...(review && { review }),
    ...(snapshot && { snapshot }),
    ...(correction && { correction }),
    correctionsUsed: ctx.visits('correct'),
  });
  return {
    id: 'progress:compacted-summary',
    category: 'task-progress',
    source: 'harness:compaction',
    // Built from validated data, but it quotes agent and tool output: data, not instructions.
    origin: 'tool',
    priority: 20,
    truncatable: true,
    content: renderCompactionSummary(summary),
  };
}

/** Everything known about the task, as context items. Selection is the builder's job. */
function taskItems(role: AgentRole, ctx: StepContext<FeatureInput>): ContextItem[] {
  const items: ContextItem[] = [
    {
      id: 'task:requirements',
      category: 'task-requirements',
      source: 'user:requirements',
      origin: 'user',
      required: true,
      content:
        ctx.input.title === undefined
          ? ctx.input.requirements
          : `${ctx.input.title}\n\n${ctx.input.requirements}`,
    },
  ];

  const given = ctx.input.acceptanceCriteria;
  if (given) {
    items.push({
      id: 'task:acceptance-criteria',
      category: 'acceptance-criteria',
      source: 'user:acceptance-criteria',
      origin: 'user',
      required: true,
      content: formatCriteria(given),
    });
  }
  const plan = ctx.output(PLAN);
  if (plan) {
    // Given criteria are authoritative; the planner's are shown only without them.
    if (!given) {
      items.push({
        id: 'plan:acceptance-criteria',
        category: 'acceptance-criteria',
        source: 'step:plan',
        origin: 'agent:planner',
        required: true,
        content: formatCriteria(plan.acceptanceCriteria),
      });
    }
    items.push({
      id: 'plan:approach',
      category: 'task-progress',
      source: 'step:plan',
      origin: 'agent:planner',
      content: formatPlan(plan),
    });
  }

  const correction = ctx.output(CORRECTION);
  const round = ctx.visits('validate');
  items.push({
    id: 'progress:status',
    category: 'task-progress',
    source: 'harness:progress',
    origin: 'harness',
    priority: 10,
    content:
      role === 'corrector' && correction
        ? `Correction attempt ${String(correction.attempt)} of ${String(correction.maxAttempts)}: the current changes did not pass ${correction.source === 'validation' ? 'validation' : 'independent review'}. The findings are under recent execution results.`
        : `Validation rounds so far: ${String(round)}. Corrections used: ${String(ctx.visits('correct'))}.`,
  });

  // The implementing agents' own accounts: historical, and never shown to reviewers.
  const report = ctx.output(CORRECT) ?? ctx.output(IMPLEMENT);
  if (report !== undefined && report.trim() !== '') {
    items.push({
      id: 'progress:implementation-report',
      category: 'task-progress',
      source: ctx.output(CORRECT) === undefined ? 'step:implement' : 'step:correct',
      origin: ctx.output(CORRECT) === undefined ? 'agent:implementer' : 'agent:corrector',
      authority: 'historical',
      subject: 'implementation-report',
      content: report,
    });
  }

  const validation = ctx.output(VALIDATE);
  if (validation) {
    items.push({
      id: 'result:validation',
      category: 'execution-results',
      source: 'step:validate',
      origin: 'tool',
      subject: 'validation:latest',
      content: validation.passed
        ? validationSummary(validation)
        : formatValidationForCorrection(validation),
    });
  }
  if (role === 'corrector' && correction) {
    const review = ctx.output(REVIEW);
    items.push({
      id: 'result:correction-findings',
      category: 'execution-results',
      source: 'step:prepare-correction',
      origin: correction.source === 'review' ? 'agent:reviewer' : 'tool',
      required: true,
      // For validation findings this equals the validation item and is deduplicated.
      content:
        correction.source === 'review' && review
          ? formatReviewFeedback(review)
          : correction.feedback,
    });
  }

  // The reviewer's subject: the committed changes, as Git reports them.
  const snapshot = ctx.output(SNAPSHOT);
  if (role === 'reviewer' && snapshot) {
    const files = snapshot.files
      .map(
        (f) =>
          `- ${f.path} (${f.status}, +${String(f.additions ?? '?')}/-${String(f.deletions ?? '?')})`,
      )
      .join('\n');
    items.push(
      {
        id: 'repo:changes',
        category: 'repository',
        source: 'git:diff --stat',
        origin: 'repository',
        subject: 'repo:changes',
        priority: 5,
        content: `${String(snapshot.summary.filesChanged)} files, +${String(snapshot.summary.additions)}/-${String(snapshot.summary.deletions)} at ${snapshot.commit.slice(0, 12)} against base ${snapshot.baseCommit.slice(0, 12)}:\n${files}`,
      },
      {
        id: 'repo:diff',
        category: 'repository',
        source: 'git:diff',
        origin: 'repository',
        subject: 'repo:diff',
        truncatable: true,
        content:
          snapshot.diff +
          (snapshot.diffTruncated ? '\n… diff truncated; read the files directly …' : ''),
      },
    );
  }
  return items;
}

function validationSummary(report: ValidationRunReport): string {
  return `All required checks passed:\n${report.results
    .map(
      (r) =>
        `- ${r.id} (${r.kind}): ${r.status}${r.exitCode === undefined ? '' : `, exit ${String(r.exitCode)}`}`,
    )
    .join('\n')}`;
}

function formatCriteria(
  criteria: readonly { id: string; description: string; verification: string }[],
): string {
  return criteria.map((c) => `- ${c.id}: ${c.description} (verify: ${c.verification})`).join('\n');
}
