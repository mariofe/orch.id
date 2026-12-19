import { PassThrough } from 'node:stream';

import { z } from 'zod';

import type { ProviderUsageWindow } from '../../core/agent/provider.js';
import type { ProcessRunner } from '../../infrastructure/process/process-runner.js';

const WindowSchema = z.object({
  usedPercent: z.number().nonnegative(),
  windowDurationMins: z.number().int().positive().nullish(),
  resetsAt: z.number().int().nonnegative().max(8_640_000_000_000).nullish(),
});
const BucketSchema = z.object({
  limitId: z.string().nullish(),
  limitName: z.string().nullish(),
  primary: WindowSchema.nullish(),
  secondary: WindowSchema.nullish(),
});
const ReplySchema = z.object({ id: z.number(), result: z.unknown().optional() });
const UsageSchema = z.object({
  rateLimits: BucketSchema,
  rateLimitsByLimitId: z.record(z.string(), BucketSchema).nullish(),
});

function usageWindows(payload: unknown): ProviderUsageWindow[] {
  const result = UsageSchema.safeParse(payload);
  if (!result.success) return [];
  const { rateLimits, rateLimitsByLimitId } = result.data;
  const buckets = Object.entries(rateLimitsByLimitId ?? {});
  return (
    buckets.length ? buckets : [[rateLimits.limitId ?? 'codex', rateLimits] as const]
  ).flatMap(([id, bucket]) =>
    [bucket.primary, bucket.secondary].flatMap((window) =>
      window
        ? [
            {
              bucket: bucket.limitName ?? id,
              remainingPercent: Math.max(0, 100 - window.usedPercent),
              windowMinutes: window.windowDurationMins ?? null,
              resetsAt: window.resetsAt ?? null,
            },
          ]
        : [],
    ),
  );
}

/** Reads the same account quota windows as the status panel, through JSON-RPC over stdio. */
export async function readCodexUsageLimits(
  runner: ProcessRunner,
  executable: string,
  signal?: AbortSignal,
): Promise<readonly ProviderUsageWindow[]> {
  const input = new PassThrough();
  const send = (message: object) => {
    input.write(`${JSON.stringify(message)}\n`);
  };
  let initialized = false;
  let windows: ProviderUsageWindow[] = [];
  send({
    method: 'initialize',
    id: 1,
    params: { clientInfo: { name: 'orch-ai', version: '0.1.0' } },
  });

  try {
    await runner.run({
      command: executable,
      args: ['app-server', '--listen', 'stdio://'],
      cwd: process.cwd(),
      input,
      timeoutMs: 8_000,
      ...(signal && { signal }),
      onStdoutLine: (line) => {
        let raw: unknown;
        try {
          raw = JSON.parse(line);
        } catch {
          return;
        }
        const { data: reply } = ReplySchema.safeParse(raw);
        if (!reply || input.writableEnded) return;
        if (reply.id === 1 && !initialized) {
          if (reply.result === undefined) {
            input.end();
            return;
          }
          initialized = true;
          send({ method: 'initialized' });
          send({ method: 'account/rateLimits/read', id: 2 });
        }
        if (reply.id === 2 && initialized) {
          windows = usageWindows(reply.result);
          input.end();
        }
      },
    });
    return windows;
  } finally {
    input.destroy();
  }
}
