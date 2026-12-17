import type { ContextProvider } from '../context/context-provider.js';
import type { Logger } from '../core/logger.js';
import type { RunStore } from '../persistence/run-store.js';
import type { AgentRegistry } from '../core/agent/registry.js';

/**
 * Orchestration executes workflows: it resolves providers, gathers context,
 * invokes agents step by step and records progress. It depends only on ports,
 * all passed in explicitly. Not implemented yet.
 */
export interface OrchestratorDependencies {
  readonly agents: AgentRegistry;
  readonly contextProviders: readonly ContextProvider[];
  readonly runStore: RunStore;
  readonly logger: Logger;
  readonly now: () => Date;
}
