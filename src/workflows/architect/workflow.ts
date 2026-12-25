import type { ReasoningEffort } from '../../core/agent/request.js';
import { DEFAULT_ARCHITECT_REVISIONS } from '../../config/settings.js';
import { ContextBuilder } from '../../context/builder.js';
import type { AgentRole, ContextItem } from '../../context/types.js';
import type { ProjectKnowledgeStore } from '../../context/knowledge.js';
import type { ProjectMemoryManager } from '../../memory/store.js';
import type { GitClient } from '../../workspace/git.js';
import { defineWorkflow } from '../define.js';
import { projectContextSources } from '../feature/context.js';
import { stepsFor } from '../steps.js';
import {
  END,
  WorkflowError,
  type AgentPrompt,
  type StepContext,
  type WorkflowContext,
} from '../workflow.js';
import { proposalMarkdown } from './format.js';
import {
  ARCHITECT_CONTEXT_MAX,
  ARCHITECT_DECISION_MAX,
  ARCHITECT_STEP_MAX,
  ARCHITECT_SUMMARY_MAX,
  ArchitectInputSchema,
  ArchitectResultSchema,
  ArchitectureProposalSchema,
  CritiqueDecisionSchema,
  CritiqueSchema,
  type ArchitectInput,
  type Critique,
} from './schemas.js';

export const ARCHITECT_WORKFLOW_ID = 'architecture-proposal';
export const MAX_REVISIONS_LIMIT = 5;

export interface ArchitectWorkflowOptions {
  /** Provider per role. Defaults: architect `claude-code`, critic `codex`. */
  readonly agents?: Partial<Record<'architect' | 'critic', string>>;
  readonly models?: Partial<Record<'architect' | 'critic', string>>;
  readonly efforts?: Partial<Record<'architect' | 'critic', ReasoningEffort>>;
  readonly timeouts?: Partial<Record<'architect' | 'critic', number>>;
  /** Optional revisions after critique. Default 0, max 5. */
  readonly maxRevisions?: number;
  readonly context?: {
    readonly builder?: ContextBuilder;
    readonly git?: GitClient;
    readonly knowledge?: ProjectKnowledgeStore;
    readonly memory?: ProjectMemoryManager;
    readonly maxTaskRecords?: number;
  };
}

/**
 * propose (architect) → critique (independent critic, fresh session) →
 * decide (deterministic) → revise (architect) → critique … within
 * `maxRevisions`. Every agent step is read-only: the workflow produces a
 * document, never code changes. The critic sees the requirements, the
 * repository and the current proposal only; never the architect's
 * conversation or an earlier critique.
 */
export function createArchitectWorkflow(options: ArchitectWorkflowOptions = {}) {
  const maxRevisions = options.maxRevisions ?? DEFAULT_ARCHITECT_REVISIONS;
  if (!Number.isInteger(maxRevisions) || maxRevisions < 0 || maxRevisions > MAX_REVISIONS_LIMIT) {
    throw new WorkflowError(
      'INVALID_DEFINITION',
      `maxRevisions must be an integer from 0 to ${String(MAX_REVISIONS_LIMIT)}`,
    );
  }
  const agents = { architect: 'claude-code', critic: 'codex', ...options.agents };
  const builder = options.context?.builder ?? new ContextBuilder();
  const memoryCache = new Map<string, Promise<ContextItem[]>>();
  const model = (role: 'architect' | 'critic') => {
    const value = options.models?.[role];
    const effort = options.efforts?.[role];
    return {
      ...(value !== undefined && { model: value }),
      ...(effort !== undefined && { effort }),
    };
  };
  const timeout = (role: 'architect' | 'critic') => {
    const value = options.timeouts?.[role];
    return value === undefined ? {} : { timeoutMs: value };
  };

  const step = stepsFor(ArchitectInputSchema);
  const PROPOSE = { id: 'propose', outputSchema: ArchitectureProposalSchema };
  const REVISE = { id: 'revise', outputSchema: ArchitectureProposalSchema };
  const CRITIQUE = { id: 'critique', outputSchema: CritiqueSchema };
  const currentProposal = (ctx: WorkflowContext<ArchitectInput>) =>
    ctx.output(REVISE) ?? ctx.output(PROPOSE);

  const prompt =
    (role: AgentRole, stage: 'propose' | 'critique' | 'revise') =>
    async (ctx: StepContext<ArchitectInput>): Promise<AgentPrompt> => {
      const fieldLimits = [
        `Keep summary non-empty and at most ${ARCHITECT_SUMMARY_MAX} characters.`,
      ];
      if (stage === 'critique') {
        fieldLimits.push(
          'Use one or two short sentences for the review summary. Keep specific findings in concerns and group repeats.',
        );
      } else {
        fieldLimits.push(
          'By default, aim for a 2–3 sentence summary, up to 3 key decisions, and up to 4 short steps. Include fewer when the task is small.',
          `Keep context non-empty and at most ${ARCHITECT_CONTEXT_MAX} characters. Aim for two sentences about the current setup and its key constraint.`,
          'Give each fact once. Put the goal in the summary, choices and reasons in decisions, and order of work in steps. Use an empty alternatives array unless one other option is worth comparing.',
          `Keep each decision and each rationale at most ${ARCHITECT_DECISION_MAX} characters, and each step at most ${ARCHITECT_STEP_MAX} characters. These are hard limits. Aim for one short sentence per field.`,
        );
        if (stage === 'revise')
          fieldLimits.push(
            'Replace the affected text directly. Keep the final proposal short and self-contained.',
          );
      }
      const items: ContextItem[] = [
        {
          id: 'architect:output-limits',
          category: 'role-instructions',
          source: 'harness',
          origin: 'harness',
          required: true,
          content: fieldLimits.join('\n'),
        },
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
      const proposal = currentProposal(ctx);
      if (proposal) {
        items.push({
          id: 'proposal:current',
          category: 'task-progress',
          source: ctx.output(REVISE) ? 'step:revise' : 'step:propose',
          origin: 'agent:architect',
          required: stage !== 'propose',
          content: proposalMarkdown(proposal).join('\n'),
        });
      }
      const critique = ctx.output(CRITIQUE);
      if (critique && role === 'architect') {
        items.push({
          id: 'critique:latest',
          category: 'execution-results',
          source: 'step:critique',
          origin: 'agent:critic',
          required: true,
          content: formatCritique(critique),
        });
      }
      const built = await builder.build({
        role,
        stage,
        taskId: ctx.runId,
        session: { mode: 'fresh' },
        items,
        sources: projectContextSources(
          { ...options.context, memoryCache },
          {
            directory: ctx.workingDirectory,
            ...(ctx.workingDirectory !== undefined && {
              repositoryRoot: ctx.workingDirectory,
              baseCommit: ctx.input.baseCommit,
            }),
          },
        ),
      });
      return { text: built.text, context: built.manifest };
    };

  const propose = step.agent({
    id: 'propose',
    description: 'Architect drafts a proposal (read-only)',
    agent: agents.architect,
    ...model('architect'),
    ...timeout('architect'),
    mode: 'read-only',
    output: ArchitectureProposalSchema,
    prompt: prompt('architect', 'propose'),
    next: 'critique',
  });

  const critique = step.agent({
    id: 'critique',
    description: 'Independent critic reviews the proposal (fresh session, read-only)',
    agent: agents.critic,
    ...model('critic'),
    ...timeout('critic'),
    mode: 'read-only',
    output: CritiqueSchema,
    maxVisits: maxRevisions + 1,
    // No sessionFrom: every critique starts fresh.
    prompt: prompt('critic', 'critique'),
    next: 'decide',
  });

  const decide = step.tool({
    id: 'decide',
    description: 'Deterministic: accept, revise, or stop when revisions are used up',
    output: CritiqueDecisionSchema,
    maxVisits: maxRevisions + 1,
    run: (ctx) => {
      const latest = ctx.require(critique);
      const blockingConcerns = latest.concerns.filter((c) => c.severity !== 'minor').length;
      if (latest.verdict === 'sound') return { outcome: 'accepted' as const, blockingConcerns };
      return ctx.visits('revise') < maxRevisions
        ? { outcome: 'revise' as const, blockingConcerns }
        : { outcome: 'revisions-exhausted' as const, blockingConcerns };
    },
    // Without revisions there is no revise step (decide never answers 'revise').
    next:
      maxRevisions > 0
        ? [
            { to: 'revise', label: 'concerns to address', when: (d) => d.outcome === 'revise' },
            { to: END, label: 'done', when: () => true },
          ]
        : END,
  });

  const revise = step.agent({
    id: 'revise',
    description: 'Architect revises the proposal to address the critique (read-only)',
    agent: agents.architect,
    ...model('architect'),
    ...timeout('architect'),
    mode: 'read-only',
    output: ArchitectureProposalSchema,
    maxVisits: Math.max(1, maxRevisions),
    prompt: prompt('architect', 'revise'),
    next: 'critique',
  });

  return defineWorkflow({
    id: ARCHITECT_WORKFLOW_ID,
    description: 'Architecture proposal, independent critique and optional revisions (read-only)',
    input: ArchitectInputSchema,
    output: ArchitectResultSchema,
    steps: [propose, critique, decide, ...(maxRevisions > 0 ? [revise] : [])],
    maxStepExecutions: 1 + (maxRevisions + 1) * 2 + maxRevisions,
    result: (ctx) => {
      const decision = ctx.require(decide);
      return {
        proposal: currentProposal(ctx),
        critique: ctx.require(critique),
        accepted: decision.outcome === 'accepted',
        revisions: ctx.visits('revise'),
        baseCommit: ctx.input.baseCommit,
      };
    },
  });
}

function formatCritique(c: Critique): string {
  return [
    `Verdict: ${c.verdict}. ${c.summary}`,
    ...c.concerns.map(
      (x) =>
        `- [${x.severity}] ${x.topic}: ${x.description}${x.suggestion ? ` Suggestion: ${x.suggestion}` : ''}`,
    ),
  ].join('\n');
}
