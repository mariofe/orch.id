import { createHash } from 'node:crypto';

import { z } from 'zod';

import type { RecordStore } from '../persistence/record-store.js';

export const CooldownSchema = z.strictObject({
  providerId: z.string().min(1),
  /**
   * The model that hit the limit, or absent for the provider's default model.
   * Limits can be per model (an Opus allowance used up, Sonnet still fine).
   */
  model: z.string().optional(),
  /** ISO time until which routing skips the provider. */
  until: z.string(),
  reason: z.string(),
  recordedAt: z.string(),
});
export type Cooldown = z.output<typeof CooldownSchema>;

/** Record id for a provider (and model): store ids cannot hold model names verbatim. */
export function cooldownKey(providerId: string, model?: string | null): string {
  if (model === undefined || model === null) return providerId;
  const hash = createHash('sha256').update(model).digest('hex').slice(0, 12);
  return `${providerId}.model-${hash}`;
}

/**
 * Providers (or models of a provider) that recently hit a rate limit or ran
 * out of credits. Routing skips them until the cooldown passes (they are still
 * used when no other candidate is left). Shared by every process through the
 * state directory.
 */
export class RateLimitCooldowns {
  constructor(
    private readonly store: RecordStore<Cooldown>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record(
    providerId: string,
    durationMs: number,
    reason: string,
    model?: string | null,
  ): Promise<void> {
    if (durationMs <= 0) return;
    const now = this.now();
    const until = new Date(now.getTime() + durationMs);
    const existing = await this.active(providerId, model);
    if (existing && Date.parse(existing.until) >= until.getTime()) return;
    await this.store.put(cooldownKey(providerId, model), {
      providerId,
      ...(model !== undefined && model !== null && { model }),
      until: until.toISOString(),
      reason,
      recordedAt: now.toISOString(),
    });
  }

  /** The cooldown of the provider (with this model, or its default) if it has not expired. */
  async active(providerId: string, model?: string | null): Promise<Cooldown | undefined> {
    const record = await this.store.get(cooldownKey(providerId, model)).catch(() => undefined);
    if (!record || Date.parse(record.data.until) <= this.now().getTime()) return undefined;
    return record.data;
  }

  async list(): Promise<Cooldown[]> {
    const now = this.now().getTime();
    return (await this.store.list())
      .map((r) => r.data)
      .filter((c) => Date.parse(c.until) > now)
      .sort((a, b) => a.providerId.localeCompare(b.providerId));
  }

  async clear(providerId: string, model?: string | null): Promise<boolean> {
    return this.store.delete(cooldownKey(providerId, model));
  }
}
