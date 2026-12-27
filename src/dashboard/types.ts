import type { WorkflowKind, WorkflowRole, WorkflowSettings } from '../config/settings.js';
import type { ProviderHealth } from '../core/agent/provider.js';
import type { ReasoningEffort } from '../core/agent/request.js';

/** What each effort is for, and the suggestion per phase (`config/efforts.ts`). */
export interface EffortGuide {
  levels: { value: ReasoningEffort; label: string; hint: string }[];
  recommended: Record<WorkflowRole, ReasoningEffort>;
  reasons: Record<WorkflowRole, string>;
  quickEdit: ReasoningEffort;
}
import type { BenchmarkReport } from '../evaluation/report.js';
import type { MemoryOperationInput, MemoryUpdate } from '../memory/updates.js';
import type { LoadedMemory, MemoryPreview } from '../memory/store.js';
import type { RunCostReport } from '../costs/report.js';
import type { BudgetUsage } from '../orchestration/budget.js';
import type { StepAttemptRecord, WorkflowRunState } from '../persistence/run-store.js';
import type { LocalSkill } from '../skills/local.js';
import type { ValidationApprovalRequest } from '../validation/authorization.js';
import type { ArchitectOutcome } from '../workflows/architect/outcome.js';
import type { DevelopmentOutcome } from '../workflows/feature/outcome.js';
import type { ArchitectureProposal, Critique } from '../workflows/architect/schemas.js';
import type { ArchivedOutput, FeatureTaskState } from '../workflows/feature/task-state.js';
import type { ProjectCheck, TaskSummary } from '../workflows/tasks.js';
import type { ChangeSummary, FileChange } from '../workspace/changes.js';

export type { DirectoryEntry, DirectoryListing, RepositorySearch } from './directories.js';
export type { ModelCostLine, RunCostReport } from '../costs/report.js';

export interface Project {
  id: string;
  name: string;
  root: string;
  /** The orch.id checkout this dashboard runs from: shown, but never changed by the dashboard. */
  harness?: boolean | undefined;
}

export type DashboardSkill = LocalSkill;

export interface TaskRequest {
  projectId: string;
  title?: string | undefined;
  requirements: string;
  workflow: WorkflowKind | 'auto';
  base?: string | undefined;
  projectCheckout?: boolean | undefined;
  stayOnBranch?: boolean | undefined;
  settings: {
    agents?: Partial<Record<string, string>> | undefined;
    models?: Partial<Record<string, string>> | undefined;
    efforts?: Partial<Record<string, ReasoningEffort>> | undefined;
  };
}

export interface TaskRow extends Omit<TaskSummary, 'holder'> {
  projectId: string;
  error?: string | undefined;
}

export type Decision = 'approve' | 'reject' | 'defer';

export interface DecisionRequest {
  id: string;
  kind: 'validation' | 'workflow';
  title: string;
  summary: string;
  commands?: ValidationApprovalRequest['commands'];
  details?: Record<string, unknown> | undefined;
}

export interface LogLine {
  id: number;
  time: string;
  step: string;
  source: string;
  text: string;
  level: 'info' | 'output' | 'warn' | 'tool';
}

export interface TaskDetail {
  row: TaskRow;
  requirements: string;
  task: Omit<FeatureTaskState, 'sessions' | 'archived'> | null;
  run:
    | (Pick<
        WorkflowRunState,
        'createdAt' | 'finishedAt' | 'outputs' | 'output' | 'transitions' | 'error'
      > & {
        attempts: readonly (StepAttemptRecord & { providerLabel?: string })[];
      })
    | null;
  logs: LogLine[];
  agentLabels?: Record<string, string>;
  architecture?: {
    proposal: ArchitectureProposal;
    critique: Critique | null;
    accepted: boolean | null;
    /** The final solution and an implementation prompt; null until the run has finished. */
    outcome: ArchitectOutcome | null;
  };
  /** For feature, fix and quick tasks: which result is final, in one sentence. */
  outcome: DevelopmentOutcome | null;
  /** The review's last line: what its verdict means for the changes. */
  reviewConclusion: string | null;
  archiveCount: number;
  decision: DecisionRequest | null;
  stages: NonNullable<NonNullable<WorkflowRunState['definition']>['steps']>;
  usage: BudgetUsage;
  /** Run and session costs, checked against the pricing table; null before the run starts. */
  costs: RunCostReport | null;
  agents: AgentMetrics[];
}

export interface AgentMetrics {
  id: string;
  label?: string;
  calls: number;
  durationMs: number;
  tokens: number;
  measured: number;
  context: {
    windowTokens: number | null;
    remainingTokens: number | null;
    measuredAt: string | null;
  };
}

export interface Metrics extends BudgetUsage {
  runs: number;
  completed: number;
  passed: number;
  medianDurationMs: number | null;
  byProvider: AgentMetrics[];
}

export interface Overview {
  projects: Project[];
  roles: Readonly<Record<WorkflowKind, readonly WorkflowRole[]>>;
  tasks: TaskRow[];
  metrics: Metrics;
  providers: {
    id: string;
    name: string;
    models?: readonly string[] | undefined;
    /** Reasoning efforts it accepts (none: it can't be set). */
    efforts: readonly ReasoningEffort[];
    health?: ProviderHealth;
  }[];
  effortGuide: EffortGuide;
}

/** The models agents run with, read from the user's config file on each request. */
export interface ModelSettings {
  /** The global config file, `~`-relative when under the home folder. */
  configFile: string;
  exists: boolean;
  /** Why the file could not be used (invalid JSON or settings), redacted. */
  error: string | null;
  /** The file sets other models than the running dashboard uses. */
  restartNeeded: boolean;
  /**
   * Each provider's default model (null = the CLI's own default) and the models
   * offered for it (Claude Code's names; Codex's list from its own cache).
   */
  providers: {
    id: string;
    name: string;
    model: string | null;
    /** Default reasoning effort (null = the CLI's or model's default). */
    effort: ReasoningEffort | null;
    /** Reasoning efforts it accepts. */
    efforts: readonly ReasoningEffort[];
    options: {
      value: string;
      label: string;
      description: string;
      /** Efforts this model accepts, when the CLI lists them. */
      efforts?: ReasoningEffort[];
      defaultEffort?: string;
    }[];
  }[];
  /**
   * Shell commands write-mode Claude Code may run (Claude Code permission rules), and
   * ready-made sets of them. Codex runs commands inside its sandbox without these.
   */
  commands: {
    rules: string[];
    presets: { id: string; label: string; hint: string; rules: string[] }[];
  };
  effortGuide: EffortGuide;
  /** Models set for a role (`workflows.defaults` or one workflow). */
  roleModels: { scope: string; role: string; model: string }[];
  phaseDefaults: Partial<
    Record<'defaults' | WorkflowKind, Pick<WorkflowSettings, 'agents' | 'models' | 'efforts'>>
  >;
  /** Problems worth a warning: no file, or a provider without a model. */
  warnings: string[];
}

export interface MemoryRequest {
  summary: string;
  operations: MemoryOperationInput[];
}

export interface MemoryProposal {
  update: MemoryUpdate;
  preview: MemoryPreview;
}

export type { ArchivedOutput, BenchmarkReport, LoadedMemory, ProjectCheck, WorkflowKind };
/** What a project's own checkout has checked out. */
export interface ProjectCheckout {
  /** Null when HEAD is detached (or the folder is gone). */
  branch: string | null;
  /** Short commit id of HEAD; null for an empty repository. */
  commit: string | null;
  /** The branch is a task branch (project-checkout mode), not one of the person's own. */
  isTask: boolean;
  /** False for orch.id's own checkout, which the dashboard never switches. */
  switchable?: boolean | undefined;
}

/** A task branch's local Git state, for continuing in the person's own tools. */
export interface TaskHandoff {
  branch: string;
  branchExists: boolean;
  worktreePath: string;
  worktreeExists: boolean;
  repositoryRoot: string;
  baseCommit: string;
  /** The task ran in the project checkout, on a new branch, instead of a worktree. */
  projectCheckout: boolean;
  existingBranch?: boolean;
  status: 'active' | 'succeeded' | 'failed' | 'canceled' | 'merged' | 'removed';
  mergedInto: string | null;
  /** Commits on the branch since the base; null when the branch is gone. */
  commitsAhead: number | null;
  /** Changed or untracked files in the worktree that are not committed. */
  uncommittedFiles: number | null;
  /** Names of configured remotes (read from config, never contacted). */
  remotes: string[];
  upstream: string | null;
  /** The branch checked out in the project's own checkout. */
  checkedOutBranch: string | null;
  /** False when the worktree has something other than the task branch checked out (e.g. detached). */
  worktreeOnBranch: boolean;
  /** The checked-out branch is a task branch (from project-checkout mode), not the person's own. */
  checkedOutIsTask: boolean;
}

export interface TaskDiff {
  changes: {
    files: readonly (Pick<FileChange, 'path' | 'additions' | 'deletions'> & { status: string })[];
    summary: Pick<ChangeSummary, 'filesChanged' | 'additions' | 'deletions'>;
  };
  diff: string;
  truncated: boolean;
}

/** A local branch of a project, for the branch switcher. */
export interface ProjectBranch {
  name: string;
  commit: string;
  committedAt: string | null;
  current: boolean;
  /** Checked out in a task's worktree, so Git won't switch to it in the project. */
  checkedOutElsewhere: boolean;
  isTask: boolean;
}

export interface ProjectBranches {
  checkout: ProjectCheckout;
  branches: ProjectBranch[];
  /** Staged, modified or conflicted files; switching is refused while there are any. */
  changedFiles: number;
  operation: string | null;
}

export interface QuickEditStart {
  projectId: string;
  providerId: string;
  /** Null or absent: the provider's default model. */
  model?: string | null | undefined;
  /** Null or absent: the provider's default reasoning effort. */
  effort?: ReasoningEffort | null | undefined;
  prompt: string;
  /** Continue this quick-edit conversation (same project and agent). */
  conversationId?: string | undefined;
}

export interface QuickEditTurn {
  id: number;
  prompt: string;
  status: 'running' | 'succeeded' | 'failed' | 'timed-out' | 'canceled';
  startedAt: string;
  finishedAt: string | null;
  /** Branch checked out when the edit ran. */
  branch: string | null;
  logs: LogLine[];
  output: string;
  error: string | null;
  /** Files the edit changed, or null when Git couldn't tell. */
  changes: { path: string; previousPath?: string | undefined; status: string }[] | null;
  costUsd: number | null;
  durationMs: number | null;
}

export interface QuickEditConversation {
  id: string;
  projectId: string;
  providerId: string;
  model: string | null;
  /** The agent kept a session, so the next request continues the conversation. */
  continues: boolean;
  running: boolean;
  turns: QuickEditTurn[];
}
