#!/usr/bin/env node
import { createInterface } from 'node:readline/promises';

import { CommanderError } from 'commander';

import { HarnessError } from '../core/errors.js';
import { createProgram, defaultContainerFactory } from './program.js';
import { CliExit, EXIT } from './shared.js';
import { readPackageVersion } from './version.js';

const interactive = process.stdin.isTTY && process.stderr.isTTY;

const io = {
  out: (text: string) => process.stdout.write(text),
  err: (text: string) => process.stderr.write(text),
  interactive,
  confirm: async (question: string): Promise<boolean> => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      const answer = await rl.question(`${question} [y/N] `);
      return /^y(es)?$/i.test(answer.trim());
    } finally {
      rl.close();
    }
  },
};

// Ctrl-C stops the running task safely: agents and commands are terminated,
// the worktree and the checkpoint are kept. A second Ctrl-C exits at once.
const controller = new AbortController();
process.on('SIGINT', () => {
  if (controller.signal.aborted) process.exit(EXIT.canceled);
  io.err('\nStopping… (press Ctrl-C again to exit immediately)\n');
  controller.abort(new Error('Interrupted (Ctrl-C)'));
});

const program = createProgram({
  version: readPackageVersion(),
  io,
  createContainer: defaultContainerFactory,
  signal: controller.signal,
}).exitOverride();

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CliExit) {
    process.exitCode = error.exitCode;
  } else if (error instanceof CommanderError) {
    process.exitCode = error.exitCode === 0 ? 0 : EXIT.usage;
  } else if (error instanceof HarnessError) {
    io.err(`error [${error.code}]: ${error.message}\n`);
    process.exitCode = error.code === 'INVALID_OPTION' ? EXIT.usage : EXIT.failed;
  } else {
    io.err(
      `unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = EXIT.failed;
  }
}
