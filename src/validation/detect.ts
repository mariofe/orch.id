import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import type { ValidationCommand } from './commands.js';

/**
 * Detects the project's toolchain from files only and SUGGESTS validation
 * commands. Nothing here executes anything: package.json scripts are
 * repository content, so suggestions must be authorized before they run.
 */

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'bun';
export type Ecosystem = 'node' | 'rust' | 'go';

export interface ProjectDetection {
  readonly directory: string;
  readonly ecosystems: readonly Ecosystem[];
  readonly packageManager?: {
    readonly name: PackageManager;
    readonly source: 'packageManager-field' | 'lockfile' | 'default';
    /** E.g. several lockfiles were found. */
    readonly note?: string;
  };
  readonly suggestions: readonly ValidationCommand[];
}

const PackageJsonSchema = z.looseObject({
  packageManager: z.string().optional(),
  scripts: z.record(z.string(), z.string()).optional(),
});

const LOCKFILES: readonly [string, PackageManager][] = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
];

const SCRIPT_CANDIDATES: readonly [ValidationCommand['kind'], readonly string[]][] = [
  ['typecheck', ['typecheck', 'type-check', 'check-types', 'types', 'tsc']],
  ['lint', ['lint', 'eslint']],
  ['unit-test', ['test:unit', 'unit', 'test']],
  ['integration-test', ['test:integration', 'test:int', 'integration', 'test:e2e', 'e2e']],
  ['build', ['build']],
];

const NPM_PLACEHOLDER_TEST = 'no test specified';

export async function detectProject(directory: string): Promise<ProjectDetection> {
  const has = (file: string) => existsSync(path.join(directory, file));
  const ecosystems: Ecosystem[] = [];
  const suggestions: ValidationCommand[] = [];
  let packageManager: ProjectDetection['packageManager'];

  if (has('package.json')) {
    ecosystems.push('node');
    let pkg: z.output<typeof PackageJsonSchema> = {};
    try {
      const parsed = PackageJsonSchema.safeParse(
        JSON.parse(await readFile(path.join(directory, 'package.json'), 'utf8')),
      );
      if (parsed.success) pkg = parsed.data;
    } catch {
      // Unparseable package.json: still detect the package manager from lockfiles.
    }
    packageManager = detectPackageManager(
      pkg.packageManager,
      LOCKFILES.filter(([f]) => has(f)),
    );
    suggestions.push(...nodeSuggestions(packageManager.name, pkg.scripts ?? {}, has));
  }
  if (has('Cargo.toml')) {
    ecosystems.push('rust');
    suggestions.push(
      cmd('cargo-check', 'typecheck', ['cargo', 'check', '--all-targets']),
      cmd('cargo-clippy', 'lint', ['cargo', 'clippy', '--all-targets', '--', '-D', 'warnings']),
      cmd('cargo-test', 'unit-test', ['cargo', 'test']),
      cmd('cargo-build', 'build', ['cargo', 'build', '--release']),
    );
  }
  if (has('go.mod')) {
    ecosystems.push('go');
    suggestions.push(
      cmd('go-vet', 'lint', ['go', 'vet', './...']),
      cmd('go-test', 'unit-test', ['go', 'test', './...']),
      cmd('go-build', 'build', ['go', 'build', './...']),
    );
  }
  return {
    directory,
    ecosystems,
    ...(packageManager && { packageManager }),
    suggestions: dedupeIds(suggestions),
  };
}

function detectPackageManager(
  field: string | undefined,
  lockfiles: readonly [string, PackageManager][],
): NonNullable<ProjectDetection['packageManager']> {
  const fromField = /^(npm|pnpm|yarn|bun)@/.exec(field ?? '')?.[1] as PackageManager | undefined;
  const distinct = [...new Set(lockfiles.map(([, pm]) => pm))];
  const note =
    distinct.length > 1
      ? `Several lockfiles found: ${lockfiles.map(([f]) => f).join(', ')}`
      : undefined;
  const withNote = <T extends object>(value: T) => ({
    ...value,
    ...(note !== undefined && { note }),
  });
  if (fromField) return withNote({ name: fromField, source: 'packageManager-field' as const });
  const first = distinct[0];
  if (first) return withNote({ name: first, source: 'lockfile' as const });
  return { name: 'npm', source: 'default' };
}

function nodeSuggestions(
  pm: PackageManager,
  scripts: Readonly<Record<string, string>>,
  has: (file: string) => boolean,
): ValidationCommand[] {
  const result: ValidationCommand[] = [];
  const usable = (name: string) => {
    const body = scripts[name];
    return body !== undefined && !(name === 'test' && body.includes(NPM_PLACEHOLDER_TEST));
  };
  const used = new Set<string>();
  for (const [kind, names] of SCRIPT_CANDIDATES) {
    const script = names.find((name) => usable(name) && !used.has(name));
    if (script === undefined) continue;
    used.add(script);
    result.push(cmd(kind, kind, [pm, 'run', script], `package.json script "${script}"`));
  }
  const kinds = new Set(result.map((c) => c.kind));
  if (!kinds.has('typecheck') && has('tsconfig.json')) {
    result.unshift(
      cmd('typecheck', 'typecheck', [...exec(pm), 'tsc', '--noEmit'], 'tsconfig.json found'),
    );
  }
  const eslintConfig = [
    'eslint.config.js',
    'eslint.config.mjs',
    'eslint.config.cjs',
    'eslint.config.ts',
    '.eslintrc.json',
    '.eslintrc.js',
    '.eslintrc.cjs',
    '.eslintrc.yml',
    '.eslintrc',
  ].find(has);
  if (!kinds.has('lint') && eslintConfig !== undefined) {
    result.push(cmd('lint', 'lint', [...exec(pm), 'eslint', '.'], `${eslintConfig} found`));
  }
  return result;
}

/** Runs a locally installed binary without downloading anything. */
function exec(pm: PackageManager): string[] {
  switch (pm) {
    case 'npm':
      return ['npm', 'exec', '--no', '--'];
    case 'pnpm':
      return ['pnpm', 'exec'];
    case 'yarn':
      return ['yarn', 'run'];
    case 'bun':
      return ['bun', 'x', '--no-install'];
  }
}

function cmd(
  id: string,
  kind: ValidationCommand['kind'],
  run: string[],
  description?: string,
): ValidationCommand {
  return { id, kind, run, ...(description !== undefined && { description }) };
}

function dedupeIds(commands: ValidationCommand[]): ValidationCommand[] {
  const seen = new Map<string, number>();
  return commands.map((c) => {
    const n = (seen.get(c.id) ?? 0) + 1;
    seen.set(c.id, n);
    return n === 1 ? c : { ...c, id: `${c.id}-${String(n)}` };
  });
}
