import { readFileSync } from 'node:fs';

import { z } from 'zod';

/** Reads the package version; works from both `src/cli` and `dist/cli`. */
export function readPackageVersion(): string {
  const raw: unknown = JSON.parse(
    readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
  );
  return z.object({ version: z.string() }).parse(raw).version;
}
