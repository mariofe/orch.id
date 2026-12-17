/**
 * Workflows describe *what* to do (e.g. plan → implement → review) as data
 * plus small step functions; the orchestrator decides *how* to execute them.
 * Provisional shape — refine with the first concrete workflow.
 */
export interface WorkflowDefinition {
  /** Stable identifier, persisted in run records. */
  readonly id: string;
  readonly description: string;
}
