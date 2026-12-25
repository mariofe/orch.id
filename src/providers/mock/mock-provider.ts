import { abortErrorInfo, abortStatus, sleep } from '../../core/agent/abort.js';
import { AgentExecutionError, type AgentErrorInfo } from '../../core/agent/errors.js';
import type { AgentProviderEvent } from '../../core/agent/events.js';
import type {
  AgentCapabilities,
  AgentProvider,
  AgentRunContext,
  ProviderHealth,
} from '../../core/agent/provider.js';
import { REASONING_EFFORTS, type AgentRequest } from '../../core/agent/request.js';
import type { AgentResponse, TokenUsage } from '../../core/agent/response.js';

/** Scripted outcome of one mock call. Every field is optional. */
export interface MockReply {
  /** Final text output. Defaults to an echo of the prompt. */
  readonly output?: string;
  readonly structuredOutput?: unknown;
  /** Makes the call fail with this error (status `failed`). */
  readonly error?: AgentErrorInfo;
  readonly exitCode?: number;
  readonly usage?: TokenUsage;
  /**
   * Session id to report. Default: the request's `sessionId`, or a generated
   * `mock-session-N`. `null` reports none (to test missing-session handling).
   */
  readonly sessionId?: string | null;
  /** Simulated latency; honours cancellation and timeouts. */
  readonly delayMs?: number;
  /** Extra events emitted before the final output (when streaming is enabled). */
  readonly events?: readonly AgentProviderEvent[];
  /** Makes `run` reject with this value, to test provider crashes. */
  readonly throws?: unknown;
  /** Keep running after abort, to test providers that ignore cancellation. */
  readonly ignoreAbort?: boolean;
}

export interface MockCallInfo {
  /** Zero-based index of this call. */
  readonly index: number;
  readonly outputJsonSchema?: Record<string, unknown>;
}

export type MockReplyHandler = (
  request: AgentRequest,
  call: MockCallInfo,
) => MockReply | Promise<MockReply>;

export interface MockCall extends MockCallInfo {
  readonly request: AgentRequest;
}

export interface MockAgentProviderOptions {
  readonly id?: string;
  readonly displayName?: string;
  /** Overrides on top of "supports everything". */
  readonly capabilities?: Partial<AgentCapabilities>;
  /** A queue consumed one per call, or a function computing each reply. */
  readonly replies?: readonly MockReply[] | MockReplyHandler;
  /** Used when the queue is empty. Without it, an empty queue fails the call. */
  readonly fallbackReply?: MockReply;
  /** Gives the mock a health check (`checkHealth`) returning this; without it, it has none. */
  readonly health?:
    | Partial<Omit<ProviderHealth, 'providerId'>>
    | (() => Partial<Omit<ProviderHealth, 'providerId'>>);
}

const ALL_CAPABILITIES: AgentCapabilities = {
  modelSelection: true,
  sessionResume: true,
  structuredOutput: true,
  writeMode: true,
  streaming: true,
  tokenUsage: true,
  reasoningEfforts: REASONING_EFFORTS,
};

/**
 * Deterministic in-memory provider for testing orchestration without spawning
 * CLIs or spending tokens. Records every call in `calls`.
 */
export class MockAgentProvider implements AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;
  readonly #handler: MockReplyHandler | undefined;
  readonly #queue: MockReply[];
  readonly #fallback: MockReply | undefined;
  readonly #calls: MockCall[] = [];
  #sessionCounter = 0;
  /** Present only when the `health` option is given. */
  readonly checkHealth?: () => Promise<ProviderHealth>;
  /** Number of health checks performed. */
  healthChecks = 0;

  constructor(options: MockAgentProviderOptions = {}) {
    this.id = options.id ?? 'mock';
    this.displayName = options.displayName ?? 'Mock agent';
    this.capabilities = { ...ALL_CAPABILITIES, ...options.capabilities };
    const replies = options.replies;
    this.#handler = typeof replies === 'function' ? replies : undefined;
    this.#queue = Array.isArray(replies) ? [...(replies as readonly MockReply[])] : [];
    this.#fallback = options.fallbackReply ?? (replies === undefined ? {} : undefined);
    const health = options.health;
    if (health !== undefined) {
      this.checkHealth = () => {
        this.healthChecks += 1;
        const h = typeof health === 'function' ? health() : health;
        const available = h.available ?? true;
        return Promise.resolve({
          providerId: this.id,
          installed: h.installed ?? true,
          authenticated: h.authenticated ?? available,
          available,
          problems: h.problems ?? (available ? [] : ['mock: unavailable']),
          ...(h.version !== undefined && { version: h.version }),
        });
      };
    }
  }

  get calls(): readonly MockCall[] {
    return this.#calls;
  }

  get lastCall(): MockCall | undefined {
    return this.#calls.at(-1);
  }

  /** Appends replies to the queue. */
  enqueue(...replies: MockReply[]): this {
    this.#queue.push(...replies);
    return this;
  }

  /** Clears recorded calls, the reply queue and the session counter. */
  reset(): void {
    this.#calls.length = 0;
    this.#queue.length = 0;
    this.#sessionCounter = 0;
  }

  async run(request: AgentRequest, context: AgentRunContext): Promise<AgentResponse> {
    const startedAt = performance.now();
    const call: MockCall = {
      index: this.#calls.length,
      request,
      ...(context.outputJsonSchema && { outputJsonSchema: context.outputJsonSchema }),
    };
    this.#calls.push(call);

    const reply = await this.#nextReply(request, call);
    // Deliberately rethrows whatever the test scripted, including non-Error values.
    // eslint-disable-next-line @typescript-eslint/only-throw-error
    if (reply.throws !== undefined) throw reply.throws;

    const durationMs = () => Math.round(performance.now() - startedAt);
    const sessionId = this.#sessionIdFor(request, reply);
    const emit = (event: AgentProviderEvent) => {
      if (this.capabilities.streaming) context.emit(event);
    };

    if (sessionId !== undefined && sessionId !== request.sessionId) {
      emit({ type: 'session', sessionId });
    }
    for (const event of reply.events ?? []) emit(event);

    if (reply.delayMs !== undefined && reply.delayMs > 0) {
      try {
        await sleep(reply.delayMs, reply.ignoreAbort ? undefined : context.signal);
      } catch {
        return {
          providerId: this.id,
          status: abortStatus(context.signal),
          output: '',
          durationMs: durationMs(),
          error: abortErrorInfo(context.signal),
          ...(sessionId !== undefined && { sessionId }),
        };
      }
    }

    const output = reply.output ?? `mock response: ${request.prompt}`;
    if (output.length > 0) emit({ type: 'text', text: output });
    const usage = this.capabilities.tokenUsage ? reply.usage : undefined;
    if (usage) emit({ type: 'usage', usage });

    const common = {
      providerId: this.id,
      output,
      durationMs: durationMs(),
      ...(sessionId !== undefined && { sessionId }),
      ...(usage && { usage }),
      ...(reply.exitCode !== undefined && { exitCode: reply.exitCode }),
    };
    if (reply.error) return { ...common, status: 'failed', error: reply.error };
    return {
      ...common,
      status: 'succeeded',
      ...(reply.structuredOutput !== undefined && { structuredOutput: reply.structuredOutput }),
    };
  }

  async #nextReply(request: AgentRequest, call: MockCallInfo): Promise<MockReply> {
    if (this.#handler) return this.#handler(request, call);
    const next = this.#queue.shift() ?? this.#fallback;
    if (!next) {
      throw new AgentExecutionError(
        'PROVIDER_FAILURE',
        `MockAgentProvider "${this.id}": no reply queued for call #${call.index}`,
      );
    }
    return next;
  }

  #sessionIdFor(request: AgentRequest, reply: MockReply): string | undefined {
    if (!this.capabilities.sessionResume || reply.sessionId === null) return undefined;
    if (reply.sessionId !== undefined) return reply.sessionId;
    if (request.sessionId !== undefined) return request.sessionId;
    this.#sessionCounter += 1;
    return `mock-session-${this.#sessionCounter}`;
  }
}
