import type { AgentProvider, ProviderHealth } from '../core/agent/provider.js';
import type { AgentRegistry } from '../core/agent/registry.js';
import type { RateLimitCooldowns } from './cooldowns.js';

export type CandidateStatus =
  /** Its health check passed. */
  | 'available'
  /** Usable, but not verified (checks off, or the provider has no health check). */
  | 'unverified'
  /** Its health check failed (not installed, not signed in, incompatible). */
  | 'unavailable'
  /** Recently rate-limited; skipped until the cooldown ends. */
  | 'cooling-down'
  /** Lacks a capability the role needs (write mode, structured output, the model). */
  | 'unsupported'
  | 'unregistered';

export interface CandidateCheck {
  readonly providerId: string;
  readonly model: string | null;
  readonly status: CandidateStatus;
  readonly reason?: string;
}

export const USABLE: ReadonlySet<CandidateStatus> = new Set(['available', 'unverified']);

export interface RoleNeeds {
  readonly write: boolean;
  readonly structuredOutput: boolean;
}

/** Why a provider can't serve a role, or undefined if it can. Fail closed. */
export function capabilityProblem(
  provider: AgentProvider,
  needs: RoleNeeds,
  model: string | null,
): string | undefined {
  const caps = provider.capabilities;
  if (needs.write && !caps.writeMode) return 'no write mode';
  if (needs.structuredOutput && !caps.structuredOutput) return 'no structured output';
  if (model !== null) {
    if (!caps.modelSelection) return `cannot select model "${model}"`;
    if (caps.models && !caps.models.includes(model)) {
      return `model "${model}" is not one of ${caps.models.join(', ')}`;
    }
  }
  return undefined;
}

/**
 * Decides whether a provider can take a role right now: registered, capable,
 * not cooling down after a rate limit, and (optionally) healthy. Health
 * checks run the CLIs' version/auth commands only, never a prompt, and are
 * cached for `cacheMs`.
 */
export class ProviderAvailability {
  readonly #health = new Map<string, { at: number; health: Promise<ProviderHealth> }>();

  constructor(
    private readonly options: {
      readonly agents: AgentRegistry;
      readonly cooldowns?: RateLimitCooldowns;
      readonly cacheMs?: number;
      readonly now?: () => Date;
    },
  ) {}

  async check(
    providerId: string,
    needs: RoleNeeds,
    model: string | null,
    options: { health: boolean },
  ): Promise<CandidateCheck> {
    const base = { providerId, model };
    const provider = this.options.agents.find(providerId);
    if (!provider) return { ...base, status: 'unregistered', reason: 'not a registered provider' };
    const problem = capabilityProblem(provider, needs, model);
    if (problem !== undefined) return { ...base, status: 'unsupported', reason: problem };
    const cooldown = await this.options.cooldowns?.active(providerId, model);
    if (cooldown) {
      return {
        ...base,
        status: 'cooling-down',
        reason: `${cooldown.reason} (skipped until ${cooldown.until})`,
      };
    }
    if (!options.health || !provider.checkHealth) {
      return {
        ...base,
        status: 'unverified',
        reason: options.health ? 'no health check' : 'checks skipped',
      };
    }
    const health = await this.health(provider);
    if (!health.available) {
      return {
        ...base,
        status: 'unavailable',
        reason: health.problems.join('; ') || 'health check failed',
      };
    }
    return { ...base, status: 'available' };
  }

  health(provider: AgentProvider): Promise<ProviderHealth> {
    const now = (this.options.now ?? (() => new Date()))().getTime();
    const cached = this.#health.get(provider.id);
    if (cached && now - cached.at < (this.options.cacheMs ?? 60_000)) return cached.health;
    const health = (provider.checkHealth?.() ?? Promise.reject(new Error('no health check'))).catch(
      (error: unknown): ProviderHealth => ({
        providerId: provider.id,
        installed: false,
        authenticated: undefined,
        available: false,
        problems: [
          `health check failed: ${error instanceof Error ? error.message : String(error)}`,
        ],
      }),
    );
    this.#health.set(provider.id, { at: now, health });
    return health;
  }
}
