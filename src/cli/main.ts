#!/usr/bin/env node
import { CommanderError } from 'commander';

import { HarnessError } from '../core/errors.js';
import { createProgram, defaultContainerFactory } from './program.js';
import { readPackageVersion } from './version.js';

const io = {
  out: (text: string) => process.stdout.write(text),
  err: (text: string) => process.stderr.write(text),
};

const program = createProgram({
  version: readPackageVersion(),
  io,
  createContainer: defaultContainerFactory,
}).exitOverride();

try {
  await program.parseAsync(process.argv);
} catch (error) {
  if (error instanceof CommanderError) {
    process.exitCode = error.exitCode;
  } else if (error instanceof HarnessError) {
    io.err(`error [${error.code}]: ${error.message}\n`);
    process.exitCode = 1;
  } else {
    io.err(
      `unexpected error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
    );
    process.exitCode = 1;
  }
}
