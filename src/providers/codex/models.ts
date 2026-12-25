import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { z } from 'zod';

import type { ModelOption } from '../shared/model-options.js';
import { CODEX_REASONING_EFFORTS } from './args.js';

const CacheSchema = z.looseObject({
  models: z.array(
    z.looseObject({
      slug: z.string().min(1).max(100),
      display_name: z.string().max(100).nullish(),
      description: z.string().max(300).nullish(),
      visibility: z.string().nullish(),
      priority: z.number().nullish(),
      default_reasoning_level: z.string().max(40).nullish(),
      supported_reasoning_levels: z
        .array(z.looseObject({ effort: z.string().max(40) }))
        .max(20)
        .nullish(),
    }),
  ),
});

/** Where the Codex CLI keeps its model list: `$CODEX_HOME/models_cache.json`. */
export function codexModelsCachePath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(env['CODEX_HOME'] ?? path.join(os.homedir(), '.codex'), 'models_cache.json');
}

/**
 * The models the Codex CLI lists for this account, from the cache it keeps
 * (refreshed whenever Codex runs). Hidden models are left out. Reads one file,
 * only these fields; an absent or unreadable cache gives an empty list.
 */
export async function readCodexModelOptions(
  file: string = codexModelsCachePath(),
): Promise<ModelOption[]> {
  const parsed = CacheSchema.safeParse(
    await readFile(file, 'utf8')
      .then((text) => JSON.parse(text) as unknown)
      .catch(() => undefined),
  );
  if (!parsed.success) return [];
  return parsed.data.models
    .filter((m) => m.visibility !== 'hide')
    .sort((a, b) => (a.priority ?? Infinity) - (b.priority ?? Infinity))
    .slice(0, 50)
    .map((m) => {
      // Only levels the harness can pass on; `ultra` and `persistent` are left out.
      const efforts = (m.supported_reasoning_levels ?? [])
        .map((level) => level.effort)
        .filter((effort) => (CODEX_REASONING_EFFORTS as readonly string[]).includes(effort));
      return {
        value: m.slug,
        label: m.display_name ?? m.slug,
        description: m.description ?? '',
        ...(efforts.length > 0 && { efforts }),
        ...(m.default_reasoning_level && { defaultEffort: m.default_reasoning_level }),
      };
    });
}
