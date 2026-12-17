import type { Command } from 'commander';

import type { Container } from '../../container.js';
import type { CliIO } from '../program.js';

export interface CommandContext {
  readonly io: CliIO;
  readonly getContainer: () => Promise<Container>;
}

export function registerProvidersCommand(program: Command, ctx: CommandContext): void {
  program
    .command('providers')
    .description('List registered agent providers')
    .option('--json', 'output as JSON')
    .action(async (options: { json?: boolean }) => {
      const { agents, config } = await ctx.getContainer();
      const rows = agents.list().map((p) => ({
        id: p.id,
        displayName: p.displayName,
        default: p.id === config.defaultProvider,
        capabilities: p.capabilities,
      }));

      if (options.json) {
        ctx.io.out(`${JSON.stringify(rows, null, 2)}\n`);
        return;
      }
      for (const row of rows) {
        ctx.io.out(`${row.id.padEnd(14)}${row.displayName}${row.default ? ' (default)' : ''}\n`);
      }
    });
}
