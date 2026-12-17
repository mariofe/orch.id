import path from 'node:path';

import { z } from 'zod';

export const VALIDATION_KINDS = [
  'typecheck',
  'lint',
  'unit-test',
  'integration-test',
  'build',
  'custom',
] as const;
export type ValidationKind = (typeof VALIDATION_KINDS)[number];

export const MAX_COMMAND_TIMEOUT_MS = 60 * 60 * 1000;
export const DEFAULT_COMMAND_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * One validation command. `run` is an argv array executed WITHOUT a shell:
 * no pipes, globbing, `&&` or variable expansion. Wrap complex logic in a
 * project script and call that.
 */
export const ValidationCommandSchema = z.strictObject({
  id: z.string().regex(/^[a-z][a-z0-9-]{0,63}$/, 'must be lowercase kebab-case'),
  kind: z.enum(VALIDATION_KINDS).default('custom'),
  run: z
    .array(z.string().min(1))
    .min(1)
    .refine((argv) => path.isAbsolute(argv[0] ?? '') || !/\s/.test(argv[0] ?? ''), {
      error:
        'run[0] must be an executable, not a shell command line; split arguments into the array',
    }),
  /** Directory relative to the workspace root. Must stay inside it. */
  cwd: z
    .string()
    .min(1)
    .refine((dir) => !path.isAbsolute(dir) && !dir.split(/[\\/]/).includes('..'), {
      error: 'must be a relative path inside the workspace',
    })
    .optional(),
  timeoutMs: z.number().int().positive().max(MAX_COMMAND_TIMEOUT_MS).optional(),
  /** Extra environment variables. */
  env: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
  description: z.string().optional(),
});
export type ValidationCommand = z.output<typeof ValidationCommandSchema>;
export type ValidationCommandInput = z.input<typeof ValidationCommandSchema>;

export const ValidationCommandListSchema = z
  .array(ValidationCommandSchema)
  .superRefine((commands, ctx) => {
    const seen = new Set<string>();
    for (const [i, command] of commands.entries()) {
      if (seen.has(command.id)) {
        ctx.addIssue({ code: 'custom', path: [i, 'id'], message: `duplicate id "${command.id}"` });
      }
      seen.add(command.id);
    }
  });

/** Display form of a command, for humans (never executed as a string). */
export function formatCommand(command: Pick<ValidationCommand, 'run'>): string {
  return command.run
    .map((arg) => (/^[\w@%+=:,./-]+$/.test(arg) ? arg : JSON.stringify(arg)))
    .join(' ');
}
