import type { WorkflowKind, WorkflowRole } from '../config/settings.js';
import type { ProviderHealth } from '../core/agent/provider.js';
import type { BenchmarkReport } from '../evaluation/report.js';
import type { MemoryOperationInput, MemoryUpdate } from '../memory/updates.js';
import type { LoadedMemory, MemoryPreview } from '../memory/store.js';
import type { RunCostReport } from '../costs/report.js';
import type { BudgetUsage } from '../orchestration/budget.js';
import type { WorkflowRunState } from '../persistence/run-store.js';
import type { ValidationApprovalRequest } from '../validation/authorization.js';
import type { ArchivedOutput, FeatureTaskState } from '../workflows/feature/task-state.js';
import type { ProjectCheck, TaskSummary } from '../workflows/tasks.js';
import type { ChangeSummary, FileChange } from '../workspace/changes.js';

export type { DirectoryEntry, DirectoryListing, RepositorySearch } from './directories.js';
export type { ModelCostLine, RunCostReport } from '../costs/report.js';

export interface Project {
  id: string;
  name: string;
  root: string;
}

export interface TaskRequest {
  projectId: string;
  title?: string | undefined;
  requirements: string;
  workflow: WorkflowKind | 'auto';
  base?: string | undefined;
  settings: {
    agents?: Partial<Record<string, string>> | undefined;
    models?: Partial<Record<string, string>> | undefined;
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
  run: Pick<
    WorkflowRunState,
    'createdAt' | 'finishedAt' | 'attempts' | 'outputs' | 'output' | 'transitions' | 'error'
  > | null;
  logs: LogLine[];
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
    health?: ProviderHealth;
  }[];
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
export interface TaskDiff {
  changes: {
    files: readonly (Pick<FileChange, 'path' | 'additions' | 'deletions'> & { status: string })[];
    summary: Pick<ChangeSummary, 'filesChanged' | 'additions' | 'deletions'>;
  };
  diff: string;
  truncated: boolean;
}
