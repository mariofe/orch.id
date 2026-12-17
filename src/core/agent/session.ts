import type { z } from 'zod';

import { AgentExecutionError } from './errors.js';
import { executeAgent, type ExecuteAgentOptions } from './execute.js';
import type { AgentProvider } from './provider.js';
import type { AgentRequestInput } from './request.js';
import type { AgentResponse } from './response.js';

/** Request fields fixed for the whole session. */
export type AgentSessionDefaults = Omit<
  AgentRequestInput,
  'prompt' | 'sessionId' | 'outputSchema' | 'signal'
>;

/** Per-turn options. */
export interface AgentSessionTurnOptions<T = unknown> {
  readonly outputSchema?: z.ZodType<T>;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

/**
 * A multi-turn conversation with one provider. Tracks the provider's session
 * id so follow-up prompts continue the same conversation, and refuses to
 * silently start a fresh one once context has been established.
 */
export interface AgentSession {
  readonly providerId: string;
  /** Provider session id; undefined until the provider reports one. */
  readonly id: string | undefined;
  readonly turnCount: number;
  readonly busy: boolean;
  send<T = unknown>(
    prompt: string,
    options?: AgentSessionTurnOptions<T>,
  ): Promise<AgentResponse<T>>;
}

export interface CreateAgentSessionOptions {
  /** Resume an existing provider session. */
  readonly sessionId?: string;
  readonly execute?: ExecuteAgentOptions;
}

export function createAgentSession(
  provider: AgentProvider,
  defaults: AgentSessionDefaults,
  options: CreateAgentSessionOptions = {},
): AgentSession {
  if (!provider.capabilities.sessionResume) {
    throw new AgentExecutionError(
      'UNSUPPORTED_CAPABILITY',
      `Provider "${provider.id}" does not support sessions`,
    );
  }
  return new DefaultAgentSession(provider, defaults, options);
}

class DefaultAgentSession implements AgentSession {
  #id: string | undefined;
  #turnCount = 0;
  #busy = false;
  /** True once a turn succeeded: from then on, continuity is required. */
  #hasContext: boolean;

  constructor(
    private readonly provider: AgentProvider,
    private readonly defaults: AgentSessionDefaults,
    private readonly options: CreateAgentSessionOptions,
  ) {
    this.#id = options.sessionId;
    this.#hasContext = options.sessionId !== undefined;
  }

  get providerId(): string {
    return this.provider.id;
  }

  get id(): string | undefined {
    return this.#id;
  }

  get turnCount(): number {
    return this.#turnCount;
  }

  get busy(): boolean {
    return this.#busy;
  }

  async send<T = unknown>(
    prompt: string,
    turn: AgentSessionTurnOptions<T> = {},
  ): Promise<AgentResponse<T>> {
    if (this.#busy) {
      throw new AgentExecutionError('SESSION_BUSY', 'A turn is already running in this session');
    }
    if (this.#hasContext && this.#id === undefined) {
      throw new AgentExecutionError(
        'SESSION_UNAVAILABLE',
        'Provider did not return a session id; the conversation cannot be continued',
      );
    }

    this.#busy = true;
    try {
      const response = await executeAgent<T>(
        this.provider,
        {
          ...this.defaults,
          ...turn,
          prompt,
          ...(this.#id !== undefined && { sessionId: this.#id }),
        },
        this.options.execute,
      );
      this.#turnCount += 1;
      if (response.sessionId !== undefined) this.#id = response.sessionId;
      if (response.status === 'succeeded') this.#hasContext = true;
      return response;
    } finally {
      this.#busy = false;
    }
  }
}
