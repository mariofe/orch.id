import { z } from 'zod';

import type { RecordStore } from '../persistence/record-store.js';

export const CooldownSchema = z.strictObject({
  providerId: z.string().min(1),
  /** ISO time until which routing skips the provider. */
  until: z.string(),
  reason: z.string(),
  recordedAt: z.string(),
});
export type Cooldown = z.output<typeof CooldownSchema>;

/**
 * Providers that recently hit a rate limit. Routing skips them until the
 * cooldown passes (they are still used when no other candidate is left).
 * Shared by every process through the state directory.
 */
export class RateLimitCooldowns {
  constructor(
    private readonly store: RecordStore<Cooldown>,
    private readonly now: () => Date = () => new Date(),
  ) {}

  async record(providerId: string, durationMs: number, reason: string): Promise<void> {
    if (durationMs <= 0) return;
    const now = this.now();
    const until = new Date(now.getTime() + durationMs);
    const existing = await this.active(providerId);
    if (existing && Date.parse(existing.until) >= until.getTime()) return;
    await this.store.put(providerId, {
      providerId,
      until: until.toISOString(),
      reason,
      recordedAt: now.toISOString(),
    });
  }

  /** The provider's cooldown if it has not expired. */
  async active(providerId: string): Promise<Cooldown | undefined> {
    const record = await this.store.get(providerId).catch(() => undefined);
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

  async clear(providerId: string): Promise<boolean> {
    return this.store.delete(providerId);
  }
}
