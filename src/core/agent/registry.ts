import { z } from 'zod';

import { HarnessError } from '../errors.js';
import type { AgentProvider } from './provider.js';

export const ProviderIdSchema = z
  .string()
  .regex(/^[a-z][a-z0-9-]*$/, 'Provider id must be lowercase letters, digits and dashes');

export interface RegisterOptions {
  /** Replace an existing provider with the same id instead of throwing. */
  readonly replace?: boolean;
}

/**
 * Providers available at runtime, keyed by id. Providers can be added and
 * removed at any time, e.g. by plugins or by tests swapping in a mock.
 */
export class AgentRegistry {
  readonly #providers = new Map<string, AgentProvider>();

  constructor(providers: Iterable<AgentProvider> = []) {
    for (const provider of providers) this.register(provider);
  }

  register(provider: AgentProvider, options: RegisterOptions = {}): this {
    const id = ProviderIdSchema.safeParse(provider.id);
    if (!id.success) {
      throw new HarnessError(
        'PROVIDER_INVALID_ID',
        `Invalid provider id "${provider.id}": ${id.error.issues[0]?.message ?? 'invalid'}`,
      );
    }
    if (this.#providers.has(provider.id) && options.replace !== true) {
      throw new HarnessError(
        'PROVIDER_DUPLICATE',
        `Provider "${provider.id}" is already registered`,
      );
    }
    this.#providers.set(provider.id, provider);
    return this;
  }

  /** Returns whether a provider was removed. */
  unregister(id: string): boolean {
    return this.#providers.delete(id);
  }

  has(id: string): boolean {
    return this.#providers.has(id);
  }

  /** Returns the provider or `undefined`. */
  find(id: string): AgentProvider | undefined {
    return this.#providers.get(id);
  }

  /** Returns the provider or throws `PROVIDER_NOT_FOUND`. */
  get(id: string): AgentProvider {
    const provider = this.#providers.get(id);
    if (!provider) {
      const known = [...this.#providers.keys()].join(', ') || 'none';
      throw new HarnessError(
        'PROVIDER_NOT_FOUND',
        `Unknown provider "${id}" (registered: ${known})`,
      );
    }
    return provider;
  }

  /** Providers in registration order. */
  list(): readonly AgentProvider[] {
    return [...this.#providers.values()];
  }

  ids(): readonly string[] {
    return [...this.#providers.keys()];
  }
}
