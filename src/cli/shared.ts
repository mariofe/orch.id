import type { Command } from 'commander';

import {
  formatDuration,
  parseDuration,
  resolveWorkflowSettings,
  ROLES_OF,
  SettingsError,
  WORKFLOW_ROLES,
  WorkflowSettingsSchema,
  type ResolvedWorkflowSettings,
  type WorkflowKind,
  type WorkflowsSettings,
} from '../config/settings.js';
import type { Container } from '../container.js';
import { HarnessError } from '../core/errors.js';
import type { ApprovalHandler, ApprovalRequest } from '../orchestration/approvals.js';
import type { WorkflowEvent, WorkflowEventListener } from '../orchestration/events.js';
import type { ValidationApprover } from '../validation/authorization.js';
import { loadProjectConfig } from '../validation/project-config.js';
import { detectRepository } from '../workspace/repository.js';

export interface CliIO {
  /** Command output (stdout). */
  readonly out: (text: string) => void;
  /** Progress and diagnostics (stderr). */
  readonly err: (text: string) => void;
  /** A person is at a terminal and can answer questions. */
  readonly interactive?: boolean;
  /** Asks a yes/no question; only called when `interactive`. */
  readonly confirm?: (question: string) => Promise<boolean>;
}

export interface CommandContext {
  readonly io: CliIO;
  readonly getContainer: () => Promise<Container>;
  /** Aborted on Ctrl-C: runs stop safely (agents and commands killed, worktree kept). */
  readonly signal?: AbortSignal;
  /** Default repository directory. */
  readonly cwd: string;
}

/** Exit codes. */
export const EXIT = { ok: 0, failed: 1, usage: 2, paused: 3, canceled: 130 } as const;

/**
 * Ends a command with an exit code after it reported the outcome itself
 * (so `main` prints nothing more).
 */
export class CliExit extends Error {
  constructor(
    readonly exitCode: number,
    message = `exit ${String(exitCode)}`,
  ) {
    super(message);
    this.name = 'CliExit';
  }
}

export const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

export const integer =
  (name: string) =>
  (value: string): number => {
    if (!/^\d+$/.test(value))
      throw new HarnessError('INVALID_OPTION', `${name} must be a whole number, got "${value}"`);
    return Number(value);
  };

/** Flags shared by the commands that run agents. */
export interface ExecutionFlags {
  readonly repo?: string;
  readonly provider?: string;
  readonly agent?: string[];
  readonly model?: string[];
  readonly timeout?: string;
  readonly maxCorrections?: number;
  readonly maxRevisions?: number;
  readonly validate?: boolean;
  readonly only?: string;
  readonly failFast?: boolean;
  readonly validationTimeout?: string;
  readonly json?: boolean;
  readonly verbose?: boolean;
}

export function addAgentOptions(command: Command, kind: WorkflowKind): Command {
  const roles = ROLES_OF[kind].join(', ');
  command
    .option('-r, --repo <dir>', 'repository to work on (default: current directory)')
    .option('-p, --provider <id>', `provider for every role (${roles})`)
    .option('--agent <role=provider>', `provider for one role (${roles}); repeatable`, collect)
    .option(
      '-m, --model <[role=]model>',
      'model for every role, or for one role; repeatable',
      collect,
    )
    .option('-t, --timeout <duration>', 'time limit per agent step, e.g. 20m or 1h')
    .option('--json', 'print the result as JSON on stdout')
    .option('-v, --verbose', 'show agent activity (tool calls)');
  return command;
}

export function addValidationOptions(command: Command, kind: WorkflowKind): Command {
  if (kind === 'quick') {
    command.option(
      '--validate',
      'run the configured validation commands (off by default for quick)',
    );
  }
  return command
    .option('--only <ids>', 'run only these validation commands (comma-separated ids)')
    .option('--fail-fast', 'stop validation at the first failing command')
    .option('--validation-timeout <duration>', 'time limit for the whole validation step');
}

/** The execution layer: what this command line asks for, validated like any other layer. */
export function executionSettings(kind: WorkflowKind, flags: ExecutionFlags): WorkflowsSettings {
  const roles = ROLES_OF[kind];
  const agents: Record<string, string> = {};
  const models: Record<string, string> = {};
  const timeouts: Record<string, number> = {};
  if (flags.provider !== undefined) for (const role of roles) agents[role] = flags.provider;
  for (const entry of flags.agent ?? []) {
    const [role, provider] = splitAssignment(entry, '--agent');
    if (provider === undefined)
      throw usage(`--agent needs role=provider, e.g. --agent ${roles[0] ?? 'implementer'}=codex`);
    agents[checkRole(kind, role, '--agent')] = provider;
  }
  for (const entry of flags.model ?? []) {
    const [first, second] = splitAssignment(entry, '--model');
    if (second === undefined) for (const role of roles) models[role] = first;
    else models[checkRole(kind, first, '--model')] = second;
  }
  if (flags.timeout !== undefined) {
    const ms = duration(flags.timeout, '--timeout');
    for (const role of roles) timeouts[role] = ms;
  }
  if (flags.validationTimeout !== undefined) {
    timeouts['validation'] = duration(flags.validationTimeout, '--validation-timeout');
  }
  const only = flags.only
    ?.split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  const candidate = {
    ...(Object.keys(agents).length > 0 && { agents }),
    ...(Object.keys(models).length > 0 && { models }),
    ...(Object.keys(timeouts).length > 0 && { timeouts }),
    ...(flags.maxCorrections !== undefined && { maxCorrections: flags.maxCorrections }),
    ...(flags.maxRevisions !== undefined && { maxRevisions: flags.maxRevisions }),
    ...((flags.validate !== undefined || only !== undefined || flags.failFast !== undefined) && {
      validation: {
        ...(flags.validate !== undefined && { run: flags.validate }),
        ...(only !== undefined && { only }),
        ...(flags.failFast !== undefined && { failFast: flags.failFast }),
      },
    }),
  };
  const parsed = WorkflowSettingsSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw usage(
      `Invalid option ${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid value'}`,
    );
  }
  return { [kind]: parsed.data };
}

/**
 * Global config < project `.harness/config.json` (working tree) < flags.
 * Returns the repository root as well.
 */
export async function resolveSettings(
  container: Container,
  kind: WorkflowKind,
  directory: string,
  flags: ExecutionFlags,
): Promise<{ root: string; settings: ResolvedWorkflowSettings; projectFile?: string }> {
  const { root } = await detectRepository(container.git, directory);
  const project = await loadProjectConfig({ directory: root });
  const execution = executionSettings(kind, flags);
  try {
    const settings = resolveWorkflowSettings(kind, [
      { name: 'config', settings: container.config.workflows },
      { name: 'project', settings: project?.config.workflows },
      { name: 'execution', settings: execution },
    ]);
    for (const role of ROLES_OF[kind]) {
      const provider = settings.agents[role];
      if (provider !== undefined && !container.agents.has(provider)) {
        throw usage(
          `Unknown provider "${provider}" for ${role} (from ${settings.origins[`agents.${role}`] ?? '?'} settings). Available: ${container.agents.ids().join(', ')}`,
        );
      }
    }
    return { root, settings, ...(project && { projectFile: project.source }) };
  } catch (error) {
    if (error instanceof SettingsError) throw usage(error.message);
    throw error;
  }
}

function splitAssignment(entry: string, flag: string): [string, string | undefined] {
  const index = entry.indexOf('=');
  if (index === -1) return [entry, undefined];
  const key = entry.slice(0, index).trim();
  const value = entry.slice(index + 1).trim();
  if (key === '' || value === '') throw usage(`${flag} expects role=value, got "${entry}"`);
  return [key, value];
}

function checkRole(kind: WorkflowKind, role: string, flag: string): string {
  if (
    !(WORKFLOW_ROLES as readonly string[]).includes(role) ||
    !ROLES_OF[kind].includes(role as never)
  ) {
    throw usage(
      `${flag}: "${role}" is not a role of ${kind} (roles: ${ROLES_OF[kind].join(', ')})`,
    );
  }
  return role;
}

function duration(text: string, flag: string): number {
  try {
    return parseDuration(text);
  } catch (error) {
    throw usage(`${flag}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function usage(message: string): HarnessError {
  return new HarnessError('INVALID_OPTION', message);
}

/** Describes which provider/model each role uses, and where that came from. */
export function describeSettings(settings: ResolvedWorkflowSettings): string[] {
  return ROLES_OF[settings.kind].map((role) => {
    const agent = settings.agents[role] ?? '?';
    const model = settings.models[role];
    const timeout = settings.timeouts[role];
    const origin = settings.origins[`agents.${role}`] ?? 'default';
    return `${role.padEnd(12)}${agent}${model === undefined ? '' : ` (${model})`}${timeout === undefined ? '' : `, ${formatDuration(timeout)}`}${origin === 'default' ? '' : `  [${origin}]`}`;
  });
}

/**
 * Human approval at the terminal. `preApproved` is an explicit `--approve`
 * given after the person saw what is being approved (resume). Without a
 * terminal the decision is deferred: the run pauses and can be resumed.
 */
export function terminalApproval(
  io: CliIO,
  options: { preApproved?: boolean; whenNonInteractive: 'defer' | 'reject' },
): ApprovalHandler {
  return async (request: ApprovalRequest) => {
    io.err(`\n${request.title}\n${indent(request.summary)}\n`);
    if (options.preApproved === true) {
      io.err('Approved with --approve.\n');
      return { approved: true, approver: 'cli:--approve' };
    }
    if (io.interactive === true && io.confirm) {
      const approved = await io.confirm('Approve?');
      return approved
        ? { approved: true, approver: 'cli:terminal' }
        : { approved: false, approver: 'cli:terminal', comment: 'rejected at the terminal' };
    }
    return options.whenNonInteractive === 'defer'
      ? { approved: false, deferred: true, comment: 'no interactive terminal' }
      : { approved: false, comment: 'no interactive terminal to ask for approval' };
  };
}

/** Asks before running repository validation commands that are not trusted yet. */
export function terminalValidationApprover(io: CliIO): ValidationApprover {
  return async (request) => {
    io.err(
      `\nThe repository's validation commands (${request.origin ?? request.source}) are not trusted yet:\n${request.commands
        .map((c) => `  ${c.id}: ${c.display}`)
        .join('\n')}\nThey run code from the repository on your machine.\n`,
    );
    if (io.interactive !== true || !io.confirm) {
      io.err(
        'No interactive terminal: not approved. Approve them with: harness doctor --trust-validation\n',
      );
      return false;
    }
    return io.confirm('Trust and run these commands?');
  };
}

/** Progress on stderr: one line per step start and end. */
export function progressReporter(
  io: CliIO,
  options: { verbose?: boolean } = {},
): WorkflowEventListener {
  const started = new Map<string, number>();
  return (event: WorkflowEvent) => {
    switch (event.type) {
      case 'workspace-created':
        io.err(`Worktree ${event.workspace.path} on ${event.workspace.branch}\n`);
        for (const warning of event.warnings) io.err(`  ! ${warning}\n`);
        return;
      case 'run-resumed':
        io.err(
          `Resuming at ${event.stepId}${event.started ? ' (restarting the interrupted step)' : ''}\n`,
        );
        return;
      case 'step-started': {
        started.set(event.stepId, Date.now());
        const extra = [
          ...(event.visit > 1 ? [`round ${String(event.visit)}`] : []),
          ...(event.attempt > 1 ? [`attempt ${String(event.attempt)}`] : []),
        ];
        io.err(`→ ${event.stepId}${extra.length > 0 ? ` (${extra.join(', ')})` : ''}\n`);
        return;
      }
      case 'step-succeeded': {
        const outcome = outcomeOf(event.output);
        io.err(
          `${outcome?.ok === false ? '✗' : '✓'} ${event.stepId} ${elapsed(started.get(event.stepId))}${outcome ? `: ${outcome.text}` : ''}\n`,
        );
        return;
      }
      case 'step-failed':
        io.err(
          `✗ ${event.stepId}: [${event.failure.code}] ${firstLine(event.failure.message)}${event.willRetry ? ' (retrying)' : ''}\n`,
        );
        return;
      case 'agent-event':
        if (options.verbose === true && event.event.type === 'tool-call') {
          io.err(`    · ${event.event.toolName}\n`);
        }
        return;
      case 'approval-requested':
      case 'run-finished':
      case 'run-paused':
      case 'run-status':
      case 'step-retrying':
      case 'transition':
      case 'workspace-finalized':
        return;
    }
  };
}

function elapsed(start: number | undefined): string {
  return start === undefined ? '' : formatDuration(Date.now() - start);
}

export function firstLine(text: string, max = 200): string {
  const line = text.split('\n', 1)[0] ?? '';
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

export function indent(text: string, by = '  '): string {
  return text
    .split('\n')
    .map((l) => (l === '' ? l : `${by}${l}`))
    .join('\n');
}

export function printJson(io: CliIO, value: unknown): void {
  io.out(`${JSON.stringify(value, null, 2)}\n`);
}

/** A one-line verdict for step outputs that carry one (validation reports, reviews, critiques). */
function outcomeOf(output: unknown): { ok: boolean; text: string } | undefined {
  if (typeof output !== 'object' || output === null) return undefined;
  const o = output as Record<string, unknown>;
  if (typeof o['passed'] === 'boolean' && Array.isArray(o['results'])) {
    const results = o['results'] as { id?: unknown; passed?: unknown }[];
    const failed = results.filter((r) => r.passed === false).map((r) => String(r.id));
    return o['passed']
      ? { ok: true, text: `passed (${String(results.length)} command(s))` }
      : { ok: false, text: `failed: ${failed.join(', ')}` };
  }
  const verdict = o['verdict'];
  if (verdict === 'approve' || verdict === 'sound') return { ok: true, text: verdict };
  if (verdict === 'request-changes' || verdict === 'revise') {
    const n = Array.isArray(o['findings'])
      ? o['findings'].length
      : Array.isArray(o['concerns'])
        ? o['concerns'].length
        : 0;
    return { ok: false, text: `${verdict} (${String(n)})` };
  }
  return undefined;
}
