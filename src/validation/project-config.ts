import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { WorkflowsSettingsSchema } from '../config/settings.js';
import { HarnessError } from '../core/errors.js';
import { ProjectRoutingSchema } from '../routing/config.js';
import type { GitClient } from '../workspace/git.js';
import { ValidationCommandListSchema, type ValidationCommand } from './commands.js';

/** Path of the project config inside a target repository. */
export const PROJECT_CONFIG_PATH = '.harness/config.json';

/**
 * `.harness/config.json` in a target repository. This is untrusted repository
 * content: loading it never authorizes anything (see `authorizeValidation`).
 */
export const ProjectConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  /**
   * Per-project workflow settings (providers per role, models, timeouts,
   * limits, validation selection). Read from the working tree; they layer
   * over the user's config and under command-line flags. They cannot name
   * executables, permissions or paths.
   */
  workflows: WorkflowsSettingsSchema.optional(),
  /** Keyword rules, per-category preferences and a budget that can only lower the global one. */
  routing: ProjectRoutingSchema.optional(),
  validation: z
    .strictObject({
      commands: ValidationCommandListSchema.default([]),
      /** Stop after the first failing command. Default false. */
      failFast: z.boolean().default(false),
    })
    .prefault({}),
});
export type ProjectConfig = z.output<typeof ProjectConfigSchema>;

export class ProjectConfigError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super('INVALID_PROJECT_CONFIG', message, options);
  }
}

export function parseProjectConfig(text: string, source: string): ProjectConfig {
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new ProjectConfigError(`${source} is not valid JSON`, { cause: error });
  }
  const parsed = ProjectConfigSchema.safeParse(json);
  if (!parsed.success) {
    throw new ProjectConfigError(`Invalid ${source}:\n${z.prettifyError(parsed.error)}`);
  }
  return parsed.data;
}

export interface LoadedProjectConfig {
  readonly config: ProjectConfig;
  /** Where it was read from, e.g. `HEAD:.harness/config.json` or a file path. */
  readonly source: string;
  readonly commands: readonly ValidationCommand[];
}

/**
 * Reads the project config from a commit (`ref`), so later edits in a task
 * worktree (by an agent, say) cannot change which commands run. Without
 * `ref`, reads the file from `directory`. Returns undefined if there is none.
 */
export async function loadProjectConfig(options: {
  directory: string;
  ref?: string;
  git?: GitClient;
}): Promise<LoadedProjectConfig | undefined> {
  let text: string;
  let source: string;
  if (options.ref !== undefined) {
    if (!options.git)
      throw new ProjectConfigError('Reading the config from a ref needs a GitClient');
    if (options.ref.startsWith('-')) throw new ProjectConfigError(`Invalid ref "${options.ref}"`);
    const object = `${options.ref}:${PROJECT_CONFIG_PATH}`;
    const result = await options.git.run(['cat-file', 'blob', object], {
      cwd: options.directory,
      allowFailure: true,
    });
    if (result.exitCode !== 0) {
      const exists = await options.git.succeeds(
        ['rev-parse', '--verify', '--quiet', `${options.ref}^{commit}`],
        options.directory,
      );
      if (!exists)
        throw new ProjectConfigError(`Ref "${options.ref}" does not resolve to a commit`);
      return undefined;
    }
    text = result.stdout;
    source = object;
  } else {
    const file = path.join(options.directory, PROJECT_CONFIG_PATH);
    if (!existsSync(file)) return undefined;
    text = await readFile(file, 'utf8');
    source = file;
  }
  const config = parseProjectConfig(text, source);
  return { config, source, commands: config.validation.commands };
}
