import type { ContextBuilder, ContextSource } from '../../context/builder.js';
import { knowledgeItems, type ProjectKnowledgeStore } from '../../context/knowledge.js';
import { decideSession } from '../../context/profiles.js';
import { RepositoryContextSource } from '../../context/repository.js';
import { memoryContextItems } from '../../memory/context.js';
import { readInstructionStatements } from '../../memory/instructions.js';
import { detectStaleMemory } from '../../memory/staleness.js';
import type { ProjectMemoryManager } from '../../memory/store.js';
import type { AgentRole, ContextItem } from '../../context/types.js';
import { ValidationRunReportSchema, type ValidationRunReport } from '../../validation/runner.js';
import type { GitClient } from '../../workspace/git.js';
import type { AgentPrompt, StepContext, StepRef } from '../workflow.js';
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
  const lineage = `${ctx.runId}:implementation`;
  const session = decideSession(role, {
    preserveImplementationSession: deps.continueImplementationSession,
    sameProviderAsImplementer: deps.continueImplementationSession,
    implementationSessionExists: ctx.session('implement') !== undefined,
  });
  const implementationLine = role === 'implementer' || role === 'corrector';

  const sources: ContextSource[] = [];
  if (workspace && deps.git) {
    const repository = new RepositoryContextSource(deps.git, workspace.path);
    sources.push({
      id: 'source:repository',
      categories: ['repository'],
      load: ({ profile }) => repository.load(profile.repository),
    });
  }
  if (workspace && deps.memory && deps.git) {
    const manager = deps.memory;
    const git = deps.git;
    const key = `${workspace.repositoryRoot}@${workspace.baseCommit}`;
    const load = async (): Promise<ContextItem[]> => {
      // At the base commit: edits an agent makes in the worktree never change
      // what counts as project memory or instructions.
      const root = workspace.repositoryRoot;
      const ref = workspace.baseCommit;
      const loaded = await manager.load(root, { ref });
      const [stale, instructions] = await Promise.all([
        detectStaleMemory(git, root, loaded.memory, { head: ref }),
        readInstructionStatements({ root, ref, git }),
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
  if (workspace && deps.knowledge) {
    const store = deps.knowledge;
    sources.push({
      id: 'source:knowledge',
      categories: ['project-knowledge'],
      load: async () => knowledgeItems(await store.list(workspace.repositoryRoot)),
    });
  }

  const built = await deps.builder.build({
    role,
    stage: ctx.failure ? `${role}-after-failure` : role,
    ...(workspace && { taskId: workspace.taskId }),
    session:
      session.mode === 'continue'
        ? { mode: 'continue', key: lineage }
        : { mode: 'fresh', ...(implementationLine && { key: lineage }) },
    items: taskItems(role, ctx),
    sources,
  });
  return { text: built.text, context: built.manifest };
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

  const plan = ctx.output(PLAN);
  if (plan) {
    items.push(
      {
        id: 'plan:acceptance-criteria',
        category: 'acceptance-criteria',
        source: 'step:plan',
        origin: 'agent:planner',
        required: true,
        content: plan.acceptanceCriteria
          .map((c) => `- ${c.id}: ${c.description} (verify: ${c.verification})`)
          .join('\n'),
      },
      {
        id: 'plan:approach',
        category: 'task-progress',
        source: 'step:plan',
        origin: 'agent:planner',
        content: formatPlan(plan),
      },
    );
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
