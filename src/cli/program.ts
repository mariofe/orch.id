import { Command } from 'commander';

import { loadConfig } from '../config/config.js';
import { createContainer, type Container } from '../container.js';
import { registerBenchCommand } from './commands/bench.js';
import { registerDoctorCommand } from './commands/doctor.js';
import {
  registerCancelCommand,
  registerDiffCommand,
  registerInitCommand,
  registerResumeCommand,
  registerStatusCommand,
} from './commands/manage.js';
import { registerProvidersCommand } from './commands/providers.js';
import {
  registerArchitectCommand,
  registerDevelopmentCommand,
  registerReviewCommand,
  registerRouteCommand,
  registerRunCommand,
} from './commands/run.js';
import type { CliIO, CommandContext } from './shared.js';

export type { CliIO } from './shared.js';

export interface ProgramDependencies {
  readonly version: string;
  readonly io: CliIO;
  /** Builds the container lazily, after global options are parsed. */
  readonly createContainer: (options: GlobalOptions) => Promise<Container>;
  /** Aborted on Ctrl-C (SIGINT): running tasks stop safely. */
  readonly signal?: AbortSignal;
  /** Default repository directory. Default: `process.cwd()`. */
  readonly cwd?: string;
}

export interface GlobalOptions {
  readonly config?: string;
}

export const defaultContainerFactory = async (options: GlobalOptions): Promise<Container> =>
  createContainer(
    await loadConfig(options.config === undefined ? {} : { configPath: options.config }),
  );

const EXAMPLES = `
Examples:
  $ harness init                                   set up validation commands and project memory
  $ harness run "Fix the crash on empty carts"     classify, pick the workflow and providers, run it
  $ harness route "Add CSV export" --json          dry run: what run would choose, and why
  $ harness bench run suite.json -n 5              compare strategies on benchmark tasks
  $ harness quick "Fix the typo in the README"     one agent, one commit on a task branch
  $ harness fix "Dates are off by one in reports"  implement, validate, correct (bounded)
  $ harness feature "Add CSV export" --provider codex
  $ harness review --base main                     read-only review of your changes
  $ harness architect "Introduce a plugin system" -o plugins.md
  $ harness status                                 active and completed tasks
  $ harness diff <task>  /  resume <task>  /  cancel <task>

Configuration (later wins): ~/.codexclaude-harness/config.json (or $HARNESS_HOME), --config <file>,
the repository's .harness/config.json ("workflows"), then command-line flags.`;

export function createProgram(deps: ProgramDependencies): Command {
  const program = new Command()
    .name('harness')
    .description('orch.ai orchestrates external coding agents (Codex CLI, Claude Code CLI).')
    .version(deps.version)
    .option('-c, --config <path>', 'path to harness config file')
    .showHelpAfterError()
    // Throw instead of exiting; set before the commands so they inherit it.
    // main.ts maps the error to an exit code (usage errors: 2).
    .exitOverride()
    .addHelpText('after', EXAMPLES)
    .configureOutput({
      writeOut: deps.io.out,
      writeErr: deps.io.err,
    });

  let container: Promise<Container> | undefined;
  const ctx: CommandContext = {
    io: deps.io,
    getContainer: () => (container ??= deps.createContainer(program.opts<GlobalOptions>())),
    cwd: deps.cwd ?? process.cwd(),
    ...(deps.signal && { signal: deps.signal }),
  };

  registerInitCommand(program, ctx);
  registerRunCommand(program, ctx);
  registerDevelopmentCommand(program, ctx, 'quick');
  registerDevelopmentCommand(program, ctx, 'fix');
  registerDevelopmentCommand(program, ctx, 'feature');
  registerReviewCommand(program, ctx);
  registerArchitectCommand(program, ctx);
  registerStatusCommand(program, ctx);
  registerResumeCommand(program, ctx);
  registerCancelCommand(program, ctx);
  registerDiffCommand(program, ctx);
  registerRouteCommand(program, ctx);
  registerBenchCommand(program, ctx);
  registerDoctorCommand(program, ctx);
  registerProvidersCommand(program, ctx);

  return program;
}
