import { z } from 'zod';

import type { ModelUsage } from '../core/agent/usage.js';

/** USD per million tokens. Cache writes have a 5-minute and a 1-hour rate. */
export const ModelPriceSchema = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cacheWrite5m: z.number().nonnegative(),
  cacheWrite1h: z.number().nonnegative(),
  cacheRead: z.number().nonnegative(),
});
export type ModelPrice = z.output<typeof ModelPriceSchema>;

/** Prices from a base input/output rate and a cache-read rate (writes: 1.25x and 2x input). */
function price(input: number, output: number, cacheRead: number): ModelPrice {
  return { input, output, cacheWrite5m: input * 1.25, cacheWrite1h: input * 2, cacheRead };
}

/**
 * First-party Anthropic API list prices per million tokens (December 2026). Keys are
 * model id prefixes; the longest matching prefix wins, so dated or suffixed ids such as
 * `claude-haiku-4-5-20251001` or `claude-opus-4-7[1m]` match their family. Cloud
 * providers (Bedrock, Vertex) price separately: override in `pricing.models`.
 */
export const DEFAULT_MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  'claude-fable-5-2': price(8, 40, 0.2),
  'claude-mythos-5-2': price(8, 40, 0.2),
  'claude-fable-5-1': price(10, 50, 0.25),
  'claude-mythos-5-1': price(10, 50, 0.25),
  'claude-fable-5': price(10, 50, 1),
  'claude-mythos-5': price(10, 50, 1),
  'claude-opus-5-5': price(4, 20, 0.2),
  'claude-opus-5': price(5, 25, 0.5),
  'claude-opus-4-8': price(5, 25, 0.5),
  'claude-opus-4-7': price(5, 25, 0.5),
  'claude-opus-4-6': price(5, 25, 0.5),
  'claude-opus-4-5': price(5, 25, 0.5),
  'claude-sonnet-5-5': price(2, 10, 0.1),
  'claude-sonnet-5': price(2, 10, 0.2),
  'claude-sonnet-4': price(3, 15, 0.3),
  // Prompts up to 100K tokens; longer prompts bill at $0.50 / $2.50.
  'claude-haiku-5-5': price(0.1, 0.5, 0.01),
  'claude-haiku-4-5': price(1, 5, 0.1),
};

export const PricingConfigSchema = z.strictObject({
  /** Extra or replacement prices by model id prefix, merged over the defaults. */
  models: z.record(z.string().min(1).max(120), ModelPriceSchema).default({}),
  /**
   * Relative difference between a provider-reported cost and the cost calculated from
   * its token counts above which the calculated figure is shown first, with a warning.
   */
  divergenceThreshold: z.number().positive().max(10).default(0.2),
});
export type PricingConfig = z.output<typeof PricingConfigSchema>;

export class PricingTable {
  readonly #prices: [string, ModelPrice][];

  constructor(readonly config: PricingConfig = PricingConfigSchema.parse({})) {
    this.#prices = Object.entries({ ...DEFAULT_MODEL_PRICES, ...config.models }).sort(
      ([a], [b]) => b.length - a.length,
    );
  }

  get divergenceThreshold(): number {
    return this.config.divergenceThreshold;
  }

  /** The price for a model id, by longest matching prefix; undefined if unknown. */
  lookup(model: string): { key: string; price: ModelPrice } | undefined {
    const id = model.toLowerCase();
    for (const [key, price] of this.#prices) if (id.startsWith(key)) return { key, price };
    return undefined;
  }

  /**
   * Cost from token counts. `usd` prices cache writes at the 5-minute rate (the API
   * default); `usd1h` at the 1-hour rate, which some clients use. The two bound the
   * real cost when the cache duration is unknown. Undefined for unknown models.
   */
  calculate(usage: ModelUsage): { usd: number; usd1h: number; key: string } | undefined {
    const found = this.lookup(usage.model);
    if (!found) return undefined;
    const p = found.price;
    const base =
      usage.inputTokens * p.input +
      usage.outputTokens * p.output +
      usage.cacheReadInputTokens * p.cacheRead;
    const writes = usage.cacheCreationInputTokens;
    // With the 1-hour share known, the cost is exact: both figures are the same.
    if (usage.cacheCreation1hInputTokens !== undefined) {
      const oneHour = Math.min(writes, usage.cacheCreation1hInputTokens);
      const usd = (base + (writes - oneHour) * p.cacheWrite5m + oneHour * p.cacheWrite1h) / 1e6;
      return { key: found.key, usd, usd1h: usd };
    }
    return {
      key: found.key,
      usd: (base + writes * p.cacheWrite5m) / 1e6,
      usd1h: (base + writes * p.cacheWrite1h) / 1e6,
    };
  }
}

export interface CostCheck {
  /** The figure to show first: the reported cost, unless it disagrees with the calculation. */
  readonly primaryUsd: number | null;
  readonly reportedUsd: number | null;
  readonly calculatedUsd: number | null;
  /** Calculated with 1-hour cache writes; with `calculatedUsd`, the plausible range. */
  readonly calculatedUsd1h: number | null;
  /** Relative distance from the reported cost to the nearest end of the calculated range. */
  readonly divergence: number | null;
  readonly diverges: boolean;
}

/**
 * Compares a reported cost with the calculated one. A reported cost between the 5-minute
 * and 1-hour cache-write calculations is consistent (divergence 0); outside it, the
 * divergence is measured from the nearer end. When it exceeds the threshold, the
 * calculated (5-minute) cost becomes the primary figure.
 */
export function checkCost(
  reportedUsd: number | undefined,
  calculated: { usd: number; usd1h: number } | undefined,
  threshold: number,
): CostCheck {
  const reported = reportedUsd ?? null;
  if (!calculated)
    return {
      primaryUsd: reported,
      reportedUsd: reported,
      calculatedUsd: null,
      calculatedUsd1h: null,
      divergence: null,
      diverges: false,
    };
  let divergence: number | null = null;
  if (reported !== null) {
    const low = Math.min(calculated.usd, calculated.usd1h);
    const high = Math.max(calculated.usd, calculated.usd1h);
    if (reported >= low && reported <= high) divergence = 0;
    else {
      const nearest = reported < low ? low : high;
      divergence =
        nearest === 0 ? (reported === 0 ? 0 : Infinity) : Math.abs(reported - nearest) / nearest;
    }
  }
  const diverges = divergence !== null && divergence > threshold;
  return {
    primaryUsd: reported === null || diverges ? calculated.usd : reported,
    reportedUsd: reported,
    calculatedUsd: calculated.usd,
    calculatedUsd1h: calculated.usd1h,
    divergence,
    diverges,
  };
}
