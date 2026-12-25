import { createHash } from 'node:crypto';

import { AgentExecutionError } from '../core/agent/errors.js';
import type { AgentProviderEvent } from '../core/agent/events.js';
import { executeAgent } from '../core/agent/execute.js';
import type {
  AgentCapabilities,
  AgentProvider,
  AgentRunContext,
  ProviderHealth,
} from '../core/agent/provider.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import type { AgentRequest } from '../core/agent/request.js';
import type { AgentResponse, TokenUsage } from '../core/agent/response.js';
import type { Logger } from '../core/logger.js';
import type { FallbackCode } from './config.js';
import type { RateLimitCooldowns } from './cooldowns.js';

export interface FallbackCandidate {
  readonly providerId: string;
  /** Model for this provider; null = the provider's configured default. */
  readonly model: string | null;
}

/** Deterministic id for a chain, so a resumed run finds the same agent. */
export function fallbackProviderId(
  chain: readonly FallbackCandidate[],
  fallbackOn: readonly FallbackCode[],
): string {
  const hash = createHash('sha256')
    .update(JSON.stringify({ chain, fallbackOn: [...fallbackOn].sort() }))
    .digest('hex')
    .slice(0, 10);
  return `fallback-${hash}`;
}

const SEPARATOR = ':';

/** Session ids are tagged with the provider that owns them. */
export function encodeSession(providerId: string, sessionId: string): string {
  return `${providerId}${SEPARATOR}${sessionId}`;
}

export function decodeSession(
  value: string,
): { providerId: string; sessionId: string } | undefined {
  const index = value.indexOf(SEPARATOR);
  if (index <= 0) return undefined;
  return { providerId: value.slice(0, index), sessionId: value.slice(index + 1) };
}

/**
 * Runs an agent request on the first candidate in a chain, and on the next
 * one when a provider fails with one of `fallbackOn` (rate limits, provider
 * or model unavailable, authentication). Other failures, including timeouts,
 * are returned as they are: the agent may already have changed files, and a
 * second agent would compound that.
 *
 * - It advertises only capabilities every candidate has (fail closed), and no
 *   model selection: each candidate carries its own model.
 * - A continued session always goes to the provider that owns it; session ids
 *   are tagged with it (`codex:…`). No fallback happens mid-session.
 * - Rate-limited providers get a cooldown that routing respects; candidates
 *   cooling down are tried last.
 * - Each switch is reported as a `diagnostic` event (level `warn`).
 */
export class FallbackAgentProvider implements AgentProvider {
  readonly id: string;
  readonly displayName: string;
  readonly capabilities: AgentCapabilities;

  constructor(
    private readonly options: {
      readonly chain: readonly FallbackCandidate[];
      readonly agents: AgentRegistry;
      readonly fallbackOn: readonly FallbackCode[];
      readonly cooldowns?: RateLimitCooldowns;
      readonly cooldownMs?: number;
      readonly logger?: Logger;
    },
  ) {
    if (options.chain.length === 0) throw new Error('A fallback chain needs a candidate');
    this.id = fallbackProviderId(options.chain, options.fallbackOn);
    this.displayName = `Fallback ${options.chain.map((c) => (c.model === null ? c.providerId : `${c.providerId}:${c.model}`)).join(' → ')}`;
    const providers = options.chain.map((c) => options.agents.get(c.providerId));
    const all = (f: (caps: AgentCapabilities) => boolean) =>
      providers.every((p) => f(p.capabilities));
    const windows = providers
      .map((p) => p.capabilities.contextWindowTokens)
      .filter((w): w is number => w !== undefined);
    this.capabilities = {
      modelSelection: false,
      sessionResume: all((c) => c.sessionResume),
      structuredOutput: all((c) => c.structuredOutput),
      writeMode: all((c) => c.writeMode),
      streaming: providers.some((p) => p.capabilities.streaming),
      tokenUsage: all((c) => c.tokenUsage),
      // An effort goes to whichever candidate runs, so only levels all of them take.
      reasoningEfforts: (providers[0]?.capabilities.reasoningEfforts ?? []).filter((effort) =>
        all((c) => c.reasoningEfforts?.includes(effort) === true),
      ),
      ...(windows.length > 0 && { contextWindowTokens: Math.min(...windows) }),
    };
  }

  get chain(): readonly FallbackCandidate[] {
    return this.options.chain;
  }

  async run(request: AgentRequest, context: AgentRunContext): Promise<AgentResponse> {
    if (request.sessionId !== undefined) {
      const owner = decodeSession(request.sessionId);
      // The session stays with its provider; of its models, one not out of credits first.
      const candidate =
        owner && (await this.#order()).find((c) => c.providerId === owner.providerId);
      if (!owner || !candidate) {
        throw new AgentExecutionError(
          'SESSION_UNAVAILABLE',
          `Session "${request.sessionId}" does not belong to this fallback chain`,
        );
      }
      return this.#attempt(candidate, request, context, owner.sessionId);
    }

    const ordered = await this.#order();
    let usage: TokenUsage | undefined;
    for (const [index, candidate] of ordered.entries()) {
      const response = await this.#attempt(candidate, request, context, undefined);
      usage = addUsage(usage, response.usage);
      if (response.status !== 'failed') return withUsage(response, usage);
      const code = response.error.code;
      if (code === 'RATE_LIMITED') {
        await this.options.cooldowns
          ?.record(
            candidate.providerId,
            this.options.cooldownMs ?? 0,
            `rate limited or out of credits: ${response.error.message}`,
            candidate.model,
          )
          .catch(() => undefined);
      }
      const next = ordered[index + 1];
      const eligible = (this.options.fallbackOn as readonly string[]).includes(code);
      if (!next || !eligible || context.signal.aborted) return withUsage(response, usage);
      const label = (c: FallbackCandidate) =>
        `${c.providerId}${c.model === null ? '' : ` (${c.model})`}`;
      const message = `${label(candidate)} failed with ${code}; falling back to ${label(next)}`;
      this.options.logger?.warn(message);
      context.emit({ type: 'diagnostic', level: 'warn', message });
    }
    // Unreachable: the chain is never empty and the last candidate returns.
    throw new AgentExecutionError('PROVIDER_FAILURE', 'Fallback chain exhausted');
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    const results = await Promise.all(
      this.options.chain.map(async (c) => {
        const provider = this.options.agents.get(c.providerId);
        return provider.checkHealth
          ? provider.checkHealth(signal)
          : {
              providerId: c.providerId,
              installed: true,
              authenticated: undefined,
              available: true,
              problems: [],
            };
      }),
    );
    const available = results.some((r) => r.available);
    return {
      providerId: this.id,
      installed: results.some((r) => r.installed),
      authenticated: results.some((r) => r.authenticated === true) ? true : undefined,
      available,
      problems: results.flatMap((r) => r.problems.map((p) => `${r.providerId}: ${p}`)),
    };
  }

  /** Candidates cooling down move to the end, in chain order. */
  async #order(): Promise<FallbackCandidate[]> {
    const cooling = new Set<FallbackCandidate>();
    if (this.options.cooldowns) {
      for (const c of this.options.chain) {
        if (await this.options.cooldowns.active(c.providerId, c.model).catch(() => undefined)) {
          cooling.add(c);
        }
      }
    }
    return [
      ...this.options.chain.filter((c) => !cooling.has(c)),
      ...this.options.chain.filter((c) => cooling.has(c)),
    ];
  }

  async #attempt(
    candidate: FallbackCandidate,
    request: AgentRequest,
    context: AgentRunContext,
    sessionId: string | undefined,
  ): Promise<AgentResponse> {
    const provider = this.options.agents.get(candidate.providerId);
    const response = await executeAgent(
      provider,
      {
        prompt: request.prompt,
        workingDirectory: request.workingDirectory,
        mode: request.mode,
        signal: context.signal,
        ...(request.timeoutMs !== undefined && { timeoutMs: request.timeoutMs }),
        ...(candidate.model !== null && { model: candidate.model }),
        ...(request.effort !== undefined && { effort: request.effort }),
        ...(sessionId !== undefined && { sessionId }),
        ...(request.outputSchema !== undefined && { outputSchema: request.outputSchema }),
      },
      {
        onEvent: (event) => {
          const forwarded = providerEvent(event, candidate.providerId);
          if (forwarded) context.emit(forwarded);
        },
        ...(this.options.logger && { logger: this.options.logger }),
      },
    );
    return response.sessionId === undefined
      ? response
      : { ...response, sessionId: encodeSession(candidate.providerId, response.sessionId) };
  }
}

function providerEvent(
  event: { type: string } & Record<string, unknown>,
  providerId: string,
): AgentProviderEvent | undefined {
  switch (event.type) {
    case 'session':
      return {
        type: 'session',
        sessionId: encodeSession(providerId, String(event['sessionId'])),
        actualProviderId: providerId,
      };
    case 'text':
    case 'tool-call':
    case 'usage':
    case 'diagnostic': {
      const { providerId: _p, timestamp: _t, ...rest } = event;
      return { ...rest, actualProviderId: providerId } as AgentProviderEvent;
    }
    default:
      return undefined;
  }
}

function addUsage(a: TokenUsage | undefined, b: TokenUsage | undefined): TokenUsage | undefined {
  if (!a) return b;
  if (!b) return a;
  const cost =
    a.costUsd === undefined && b.costUsd === undefined
      ? undefined
      : (a.costUsd ?? 0) + (b.costUsd ?? 0);
  const cacheRead = (a.cacheReadInputTokens ?? 0) + (b.cacheReadInputTokens ?? 0);
  const cacheCreation = (a.cacheCreationInputTokens ?? 0) + (b.cacheCreationInputTokens ?? 0);
  const models = [...(a.models ?? []), ...(b.models ?? [])];
  // Each candidate ran its own fresh session, so their costs are separate calls and add up.
  // Only the last candidate's session continues; its reported totals are kept for attribution.
  return {
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    ...(cacheRead > 0 && { cacheReadInputTokens: cacheRead }),
    ...(cacheCreation > 0 && { cacheCreationInputTokens: cacheCreation }),
    ...(cost !== undefined && { costUsd: cost }),
    ...(models.length > 0 && { models }),
    ...(b.session && { session: b.session }),
    ...((b.billing ?? a.billing) && { billing: b.billing ?? a.billing }),
  };
}

function withUsage(response: AgentResponse, usage: TokenUsage | undefined): AgentResponse {
  if (!usage || usage === response.usage) return response;
  const { contextWindowTokens: _priorWindow, ...total } = usage;
  const last = response.usage;
  return {
    ...response,
    usage: {
      ...total,
      contextUsedTokens: last ? last.inputTokens + last.outputTokens : null,
      ...(last?.contextWindowTokens !== undefined && {
        contextWindowTokens: last.contextWindowTokens,
      }),
    },
  };
}
