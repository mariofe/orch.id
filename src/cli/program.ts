import { Command } from 'commander';

import { loadConfig } from '../config/config.js';
import { createContainer, type Container } from '../container.js';
import { registerDoctorCommand } from './commands/doctor.js';
import { registerProvidersCommand } from './commands/providers.js';

export interface CliIO {
  /** Command output (stdout). */
  readonly out: (text: string) => void;
  /** Diagnostics (stderr). */
  readonly err: (text: string) => void;
}

export interface ProgramDependencies {
  readonly version: string;
  readonly io: CliIO;
  /** Builds the container lazily, after global options are parsed. */
  readonly createContainer: (options: GlobalOptions) => Promise<Container>;
}

export interface GlobalOptions {
  readonly config?: string;
}

export const defaultContainerFactory = async (options: GlobalOptions): Promise<Container> =>
  createContainer(
    await loadConfig(options.config === undefined ? {} : { configPath: options.config }),
  );

export function createProgram(deps: ProgramDependencies): Command {
  const program = new Command()
    .name('harness')
    .description('Orchestrates external coding agents (Codex CLI, Claude Code CLI).')
    .version(deps.version)
    .option('-c, --config <path>', 'path to harness config file')
    .showHelpAfterError()
    .configureOutput({
      writeOut: deps.io.out,
      writeErr: deps.io.err,
    });

  const getContainer = () => deps.createContainer(program.opts<GlobalOptions>());

  registerProvidersCommand(program, { io: deps.io, getContainer });
  registerDoctorCommand(program, { io: deps.io, getContainer });

  return program;
}
