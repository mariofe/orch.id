import type { AgentExecutionMode } from './request.js';
import type { AgentResponse, TokenUsage } from './response.js';

/** Events a provider may emit while it runs. */
export type AgentProviderEvent = (
  | { readonly type: 'session'; readonly sessionId: string }
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'tool-call'; readonly toolName: string; readonly input?: unknown }
  | { readonly type: 'usage'; readonly usage: TokenUsage }
  | { readonly type: 'diagnostic'; readonly level: 'info' | 'warn'; readonly message: string }
) & {
  /** Concrete agent emitting an event through a routing wrapper. */
  readonly actualProviderId?: string;
};

/** Lifecycle events emitted by `executeAgent` itself. */
export type AgentLifecycleEvent =
  | {
      readonly type: 'started';
      readonly mode: AgentExecutionMode;
      readonly model?: string;
      readonly sessionId?: string;
    }
  | { readonly type: 'completed'; readonly response: AgentResponse };

export type AgentExecutionEvent = (AgentProviderEvent | AgentLifecycleEvent) & {
  readonly providerId: string;
  readonly timestamp: Date;
};

export type AgentExecutionEventListener = (event: AgentExecutionEvent) => void;
