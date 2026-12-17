import type { AgentProviderEvent } from './events.js';
import type { AgentRequest } from './request.js';
import type { AgentResponse } from './response.js';

/**
 * What a provider supports. `executeAgent` rejects requests that need a
 * capability the provider lacks, so adapters never silently ignore a request
 * field (fail closed).
 */
export interface AgentCapabilities {
  /** Honours `request.model`. */
  readonly modelSelection: boolean;
  /** If set, only these model names are accepted. */
  readonly models?: readonly string[];
  /** Returns session ids and honours `request.sessionId`. */
  readonly sessionResume: boolean;
  /** Honours `request.outputSchema` and returns `structuredOutput`. */
  readonly structuredOutput: boolean;
  /** Supports `mode: 'write'`. */
  readonly writeMode: boolean;
  /** Emits progress events while running. */
  readonly streaming: boolean;
  /** Reports token usage. */
  readonly tokenUsage: boolean;
}

export interface AgentRunContext {
  /**
   * Combined cancellation signal (caller signal + timeout). Providers must
   * observe this one, not `request.signal`. Use `abortStatus(signal)` to tell a
   * timeout from a cancellation.
   */
  readonly signal: AbortSignal;
  /** JSON Schema derived from `request.outputSchema`, ready to hand to a CLI. */
  readonly outputJsonSchema?: Record<string, unknown>;
  emit(event: AgentProviderEvent): void;
}

/**
 * Port implemented by every provider adapter. Call it through `executeAgent`,
 * which validates the request, enforces capabilities and timeouts, and
 * normalises the response. Providers may throw; `executeAgent` turns that into
 * a failed response.
 */
export interface AgentProvider {
  /** Stable lowercase identifier used in config and records, e.g. `claude-code`. */
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  run(request: AgentRequest, context: AgentRunContext): Promise<AgentResponse>;
}
