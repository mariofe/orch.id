import type { Command } from 'commander';

import type { ProviderHealth } from '../../core/agent/provider.js';
import { HarnessError } from '../../core/errors.js';
import type { CommandContext } from './providers.js';

/**
 * `harness doctor`: checks that each provider CLI is installed, supports the
 * flags the adapters use, and is signed in. Runs only cheap metadata commands
 * (`--version`, `--help`, auth status); it never sends a prompt or spends tokens.
 * Exits non-zero when any checked provider is unavailable.
 */
export function registerDoctorCommand(program: Command, ctx: CommandContext): void {
  program
    .command('doctor')
    .description('Check that the provider CLIs are installed, compatible and signed in')
    .option('--json', 'output as JSON')
    .option('-p, --provider <id>', 'check only this provider')
    .action(async (options: { json?: boolean; provider?: string }) => {
      const { agents } = await ctx.getContainer();
      const providers = options.provider ? [agents.get(options.provider)] : agents.list();

      const results: ProviderHealth[] = await Promise.all(
        providers.map(
          (provider) =>
            provider.checkHealth?.() ??
            Promise.resolve({
              providerId: provider.id,
              installed: true,
              authenticated: undefined,
              available: true,
              problems: [],
            }),
        ),
      );

      if (options.json) {
        ctx.io.out(`${JSON.stringify(results, null, 2)}\n`);
      } else {
        for (const health of results) ctx.io.out(formatHealth(health));
      }

      const unavailable = results.filter((r) => !r.available).map((r) => r.providerId);
      if (unavailable.length > 0) {
        throw new HarnessError(
          'PROVIDERS_UNAVAILABLE',
          `Unavailable provider(s): ${unavailable.join(', ')}`,
        );
      }
    });
}

export function formatHealth(health: ProviderHealth): string {
  const status = health.available ? 'OK  ' : 'FAIL';
  const version = health.installed ? `v${health.version ?? '?'}` : 'not installed';
  const auth =
    health.authenticated === undefined
      ? 'auth: unknown'
      : health.authenticated
        ? `auth: ${health.authMethod ?? 'signed in'}`
        : 'auth: not signed in';
  const lines = [`${status} ${health.providerId.padEnd(12)} ${version.padEnd(14)} ${auth}`];
  for (const problem of health.problems) lines.push(`       - ${problem}`);
  return `${lines.join('\n')}\n`;
}
