import type { AgentProviderEvent } from './events.js';
import type { AgentRequest, ReasoningEffort } from './request.js';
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
  /** Reasoning efforts `request.effort` may take; absent means none can be set. */
  readonly reasoningEfforts?: readonly ReasoningEffort[];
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
  /**
   * Context window of the provider's default model, in tokens, if the
   * adapter knows it. Usually it depends on the model, so the harness config
   * (`context.compaction.contextWindows`) takes precedence.
   */
  readonly contextWindowTokens?: number;
}

/** Result of a provider's self-check (`harness doctor`). */
export interface ProviderHealth {
  readonly providerId: string;
  readonly installed: boolean;
  readonly version?: string;
  /** `undefined` when authentication cannot be verified without running the agent. */
  readonly authenticated: boolean | undefined;
  /** Non-sensitive description of the credential kind, e.g. `claude.ai`, `chatgpt`, `api-key`. */
  readonly authMethod?: string;
  /** Installed, compatible and (where verifiable) authenticated. */
  readonly available: boolean;
  /** Human-readable reasons why the provider is not (fully) available. */
  readonly problems: readonly string[];
}

export interface ProviderUsageWindow {
  readonly bucket: string;
  readonly remainingPercent: number;
  readonly windowMinutes: number | null;
  /** Unix epoch seconds, when supplied. */
  readonly resetsAt: number | null;
  /** Reset time rendered by a provider that reports a local time string. */
  readonly resetLabel?: string;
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
  /** Used by `executeAgent` when neither the request nor the caller sets a timeout. */
  readonly defaultTimeoutMs?: number | undefined;
  run(request: AgentRequest, context: AgentRunContext): Promise<AgentResponse>;
  /** Checks installation, compatibility and authentication without spending tokens. */
  checkHealth?(signal?: AbortSignal): Promise<ProviderHealth>;
  /** Account-level usage limits, when offered by the CLI without starting an agent. */
  readUsageLimits?(signal?: AbortSignal): Promise<readonly ProviderUsageWindow[]>;
}
