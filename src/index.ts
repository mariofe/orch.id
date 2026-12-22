// Public library surface. Keep this list deliberate: anything exported here is
// part of the API other tools may build on.
export * from './core/agent/index.js';
export * from './core/errors.js';
export * from './core/logger.js';
export * from './core/redact.js';
export * from './config/config.js';
export * from './container.js';
export * from './context/index.js';
export type * from './infrastructure/process/process-runner.js';
export {
  ExecaProcessRunner,
  ProcessSpawnError,
} from './infrastructure/process/execa-process-runner.js';
export * from './orchestration/approvals.js';
export type * from './orchestration/events.js';
export * from './orchestration/orchestrator.js';
export { TaskGraphError } from './orchestration/task-graph.js';
export type {
  GraphConflict,
  GraphFailure,
  GraphTask,
  GraphTaskResult,
  TaskGraphOptions,
  TaskGraphResult,
} from './orchestration/task-graph.js';
export * from './orchestration/state-machine.js';
export * from './persistence/run-store.js';
export * from './persistence/record-store.js';
export * from './persistence/atomic-file.js';
export * from './providers/claude-code/claude-code-provider.js';
export * from './providers/codex/codex-provider.js';
export * from './providers/mock/mock-provider.js';
export * from './workflows/define.js';
export * from './workflows/steps.js';
export * from './workflows/workflow.js';
export * from './workspace/changes.js';
export * from './workspace/git.js';
export type * from './workspace/lifecycle.js';
export * from './workspace/manager.js';
export * from './workspace/repository.js';
export * from './validation/index.js';
export * from './workflows/feature/index.js';
export * from './workflows/edit/quick-edit.js';
export * from './memory/index.js';
export * from './persistence/cancellation.js';
export * from './evaluation/index.js';
export * from './costs/index.js';
