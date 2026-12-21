import path from 'node:path';

import type { Command } from 'commander';

import { GLOBAL_CONFIG_FILE } from '../../config/config.js';

import { ROLES_OF, resolveWorkflowSettings, WORKFLOW_KINDS } from '../../config/settings.js';
import type { ProviderHealth } from '../../core/agent/provider.js';
import { HarnessError } from '../../core/errors.js';
import type { ProjectCheck } from '../../workflows/tasks.js';
import { printJson, type CommandContext } from '../shared.js';

/**
 * `harness doctor`: checks that each provider CLI is installed, supports the
 * flags the adapters use, and is signed in, then checks the repository's
 * configuration (project config, validation commands, workflow settings).
 * Runs only cheap metadata commands; it never sends a prompt or spends
 * tokens. Exits non-zero when a checked provider is unavailable or the
 * project configuration is broken.
 */
export function registerDoctorCommand(program: Command, ctx: CommandContext): void {
  program
    .command('doctor')
    .description(
      'Check provider CLIs (installed, compatible, signed in) and the project configuration',
    )
    .option('--json', 'output as JSON')
    .option('-p, --provider <id>', 'check only this provider')
    .option('-r, --repo <dir>', 'repository to check (default: current directory)')
    .option('--no-project', 'skip the project checks')
    .option(
      '--trust-validation',
      "trust the repository's committed validation commands shown here (they run code from the repository)",
    )
    .action(
      async (options: {
        json?: boolean;
        provider?: string;
        repo?: string;
        project: boolean;
        trustValidation?: boolean;
      }) => {
        const container = await ctx.getContainer();
        const { agents } = container;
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
        const project = options.project
          ? await container.taskService.inspectProject(options.repo ?? ctx.cwd, {
              ...(options.trustValidation === true && { trust: true }),
            })
          : undefined;

        const settingsProblems: string[] = [];
        const roles: Record<string, Record<string, string>> = {};
        if (project?.repository) {
          for (const kind of WORKFLOW_KINDS) {
            try {
              const resolved = resolveWorkflowSettings(kind, [
                { name: 'config', settings: container.config.workflows },
                { name: 'project', settings: project.settings ?? undefined },
              ]);
              roles[kind] = {};
              for (const role of ROLES_OF[kind]) {
                const id = resolved.agents[role] ?? '?';
                roles[kind][role] = id;
                if (!agents.has(id))
                  settingsProblems.push(`${kind}.${role} uses unknown provider "${id}"`);
              }
            } catch (error) {
              settingsProblems.push(error instanceof Error ? error.message : String(error));
            }
          }
        }

        const cooldowns = await container.cooldowns.list();
        const configFile = path.join(container.home, GLOBAL_CONFIG_FILE);
        const configured: Partial<Record<string, { model?: string | undefined }>> =
          container.config.providers;
        const models = providers
          .filter((p) => !p.id.startsWith('fallback-'))
          .map((p) => ({ providerId: p.id, model: configured[p.id]?.model ?? null }));
        if (options.json) {
          printJson(ctx.io, {
            providers: results,
            models,
            cooldowns,
            ...(project && { project: { ...project, roles, settingsProblems } }),
            config: { home: container.home },
          });
        } else {
          for (const health of results) ctx.io.out(formatHealth(health));
          ctx.io.out(
            `Models  ${models.map((m) => `${m.providerId} ${m.model ?? '(CLI default)'}`).join(' · ')}   [${configFile}]\n`,
          );
          for (const m of models.filter((x) => x.model === null)) {
            ctx.io.out(
              `     ! ${m.providerId} has no model set and runs on its CLI's default, often the most expensive one: set providers.${m.providerId}.model\n`,
            );
          }
          for (const c of cooldowns) {
            ctx.io.out(
              `     ${c.providerId}${c.model === undefined ? '' : ` (${c.model})`} is rate-limited or out of credits: routing skips it until ${c.until}\n`,
            );
          }
          if (project) ctx.io.out(formatProject(project, roles, settingsProblems));
        }

        const unavailable = results.filter((r) => !r.available).map((r) => r.providerId);
        if (unavailable.length > 0) {
          throw new HarnessError(
            'PROVIDERS_UNAVAILABLE',
            `Unavailable provider(s): ${unavailable.join(', ')}`,
          );
        }
        const broken = [...(project?.problems ?? []), ...settingsProblems];
        if (project?.repository && broken.length > 0) {
          throw new HarnessError('PROJECT_CONFIG_INVALID', broken.join('; '));
        }
      },
    );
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

function formatProject(
  project: ProjectCheck,
  roles: Record<string, Record<string, string>>,
  settingsProblems: readonly string[],
): string {
  const lines = ['', 'Project'];
  if (!project.repository) {
    lines.push(...project.problems.map((p) => `  - ${p}`));
    return `${lines.join('\n')}\n`;
  }
  lines.push(`  Repository   ${project.repository}`);
  lines.push(`  Config       ${project.projectConfig ?? 'none (.harness/config.json)'}`);
  if (project.validation) {
    lines.push(
      `  Validation   ${project.validation.trusted ? 'trusted' : 'NOT trusted yet (you will be asked, or use --trust-validation)'} from ${project.validation.source}`,
      ...project.validation.commands.map(
        (c) => `    ${c.id.padEnd(10)} ${c.kind.padEnd(16)} ${c.display}`,
      ),
    );
  }
  if (project.memory) {
    lines.push(
      `  Memory       ${project.memory.hasMemory ? 'present' : 'none yet (harness init)'}`,
    );
  }
  for (const [kind, assignment] of Object.entries(roles)) {
    lines.push(
      `  ${kind.padEnd(12)} ${Object.entries(assignment)
        .map(([role, id]) => `${role}=${id}`)
        .join(', ')}`,
    );
  }
  for (const problem of [...project.problems, ...settingsProblems]) lines.push(`  FAIL ${problem}`);
  for (const note of project.notes) lines.push(`  note: ${note}`);
  return `${lines.join('\n')}\n`;
}
