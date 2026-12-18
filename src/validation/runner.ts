import { randomBytes } from 'node:crypto';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { HarnessError } from '../core/errors.js';
import { redactSecrets } from '../core/redact.js';
import { ProcessSpawnError } from '../infrastructure/process/execa-process-runner.js';
import type { ProcessResult, ProcessRunner } from '../infrastructure/process/process-runner.js';
import { isValidationPlan, type ValidationPlan } from './authorization.js';
import {
  DEFAULT_COMMAND_TIMEOUT_MS,
  formatCommand,
  VALIDATION_KINDS,
  type ValidationCommand,
} from './commands.js';
import { extractRelevantOutput, parseDiagnostics } from './output.js';

export const VALIDATION_STATUSES = [
  'passed',
  'failed',
  'timed-out',
  'canceled',
  'spawn-error',
  'skipped',
] as const;
export type ValidationStatus = (typeof VALIDATION_STATUSES)[number];

const DiagnosticSchema = z.object({
  file: z.string().optional(),
  line: z.number().optional(),
  column: z.number().optional(),
  severity: z.enum(['error', 'warning']),
  code: z.string().optional(),
  message: z.string(),
});

export const ValidationCommandResultSchema = z.object({
  id: z.string(),
  kind: z.enum(VALIDATION_KINDS),
  /** Display form of the argv. */
  command: z.string(),
  argv: z.array(z.string()),
  cwd: z.string(),
  /** Undefined when the process did not exit normally (killed, not started, skipped). */
  exitCode: z.number().optional(),
  durationMs: z.number(),
  status: z.enum(VALIDATION_STATUSES),
  passed: z.boolean(),
  /** Filtered, truncated, redacted output: the lines around errors plus the tail. */
  output: z.string(),
  outputTruncated: z.boolean(),
  outputLines: z.number(),
  diagnostics: z.array(DiagnosticSchema),
  /** Complete (redacted) stdout and stderr. Absent for skipped commands. */
  logPath: z.string().optional(),
  /** Why it was skipped, or what went wrong starting it. */
  note: z.string().optional(),
});
export type ValidationCommandResult = z.output<typeof ValidationCommandResultSchema>;

export const ValidationRunReportSchema = z.object({
  passed: z.boolean(),
  canceled: z.boolean(),
  results: z.array(ValidationCommandResultSchema),
  summary: z.object({
    passed: z.number(),
    failed: z.number(),
    skipped: z.number(),
  }),
  durationMs: z.number(),
  cwd: z.string(),
  logDirectory: z.string(),
  plan: z.object({
    source: z.enum(['code', 'project-config', 'suggested', 'benchmark']),
    authorization: z.enum(['code', 'trust-store', 'approved']),
    fingerprint: z.string(),
  }),
});
export type ValidationRunReport = z.output<typeof ValidationRunReportSchema>;

export class ValidationError extends HarnessError {}

export interface ValidationRunnerOptions {
  readonly processRunner: ProcessRunner;
  /** Absolute directory for complete logs. Keep it outside workspaces. */
  readonly logDirectory: string;
  /** Excerpt limits per command. Defaults 60 lines / 6000 chars. */
  readonly maxOutputLines?: number;
  readonly maxOutputChars?: number;
  /** Max diagnostics per command. Default 30. */
  readonly maxDiagnostics?: number;
  readonly now?: () => Date;
}

export interface RunValidationOptions {
  /** Absolute workspace directory the commands run in. */
  readonly cwd: string;
  readonly signal?: AbortSignal;
  /** Groups logs, e.g. a run id. Sanitised. */
  readonly label?: string;
  /** Overrides the plan's `failFast`. */
  readonly failFast?: boolean;
  /** Run only these command ids or kinds. */
  readonly only?: readonly string[];
}

/** Environment that keeps tools non-interactive and their output plain. */
const VALIDATION_ENV: Readonly<Record<string, string>> = {
  CI: 'true',
  NO_COLOR: '1',
  FORCE_COLOR: '0',
  NODE_DISABLE_COLORS: '1',
  TERM: 'dumb',
  GIT_TERMINAL_PROMPT: '0',
  npm_config_yes: 'false',
};

/**
 * Executes the commands of an authorized `ValidationPlan` as real
 * subprocesses (no shell) and reports exit codes, durations, filtered error
 * output and log paths. Validation verdicts come only from exit codes.
 */
export class ValidationRunner {
  readonly logDirectory: string;

  constructor(private readonly options: ValidationRunnerOptions) {
    if (!path.isAbsolute(options.logDirectory)) {
      throw new ValidationError('INVALID_VALIDATION_SETUP', 'logDirectory must be absolute');
    }
    this.logDirectory = path.resolve(options.logDirectory);
  }

  async run(plan: ValidationPlan, options: RunValidationOptions): Promise<ValidationRunReport> {
    if (!isValidationPlan(plan)) {
      throw new ValidationError(
        'VALIDATION_NOT_AUTHORIZED',
        'Only ValidationPlan instances (from fromCode or authorizeValidation) can run',
      );
    }
    if (!path.isAbsolute(options.cwd) || !existsSync(options.cwd)) {
      throw new ValidationError(
        'INVALID_VALIDATION_SETUP',
        `cwd must be an existing absolute directory: ${options.cwd}`,
      );
    }
    const now = this.options.now ?? (() => new Date());
    const started = Date.now();
    const runDir = path.join(
      this.logDirectory,
      sanitize(options.label ?? 'validation'),
      `${now().toISOString().replace(/[:.]/g, '-')}-${randomBytes(3).toString('hex')}`,
    );
    await mkdir(runDir, { recursive: true });

    const failFast = options.failFast ?? plan.failFast;
    const selected = plan.commands.filter(
      (c) => !options.only || options.only.includes(c.id) || options.only.includes(c.kind),
    );
    const results: ValidationCommandResult[] = [];
    let stopReason: string | undefined;

    for (const [index, command] of selected.entries()) {
      if (options.signal?.aborted) stopReason ??= 'validation was canceled';
      if (stopReason !== undefined) {
        results.push(skipped(command, options.cwd, stopReason));
        continue;
      }
      const logPath = path.join(runDir, `${String(index + 1).padStart(2, '0')}-${command.id}.log`);
      const result = await this.#runCommand(command, options, logPath);
      results.push(result);
      if (result.status === 'canceled') stopReason = 'validation was canceled';
      else if (!result.passed && failFast)
        stopReason = `skipped after "${command.id}" failed (failFast)`;
    }

    const count = (status: ValidationStatus) => results.filter((r) => r.status === status).length;
    const canceled =
      results.some((r) => r.status === 'canceled') || options.signal?.aborted === true;
    return {
      passed: !canceled && results.length > 0 && results.every((r) => r.passed),
      canceled,
      results,
      summary: {
        passed: count('passed'),
        failed: results.filter((r) => !r.passed && r.status !== 'skipped').length,
        skipped: count('skipped'),
      },
      durationMs: Date.now() - started,
      cwd: options.cwd,
      logDirectory: runDir,
      plan: {
        source: plan.source,
        authorization: plan.authorization,
        fingerprint: plan.fingerprint,
      },
    };
  }

  async #runCommand(
    command: ValidationCommand,
    options: RunValidationOptions,
    logPath: string,
  ): Promise<ValidationCommandResult> {
    const cwd = resolveInside(options.cwd, command.cwd);
    const base = { ...describeCommand(command), cwd };
    const [executable = '', ...args] = command.run;
    const startedAt = new Date();
    const started = Date.now();
    let result: ProcessResult | undefined;
    let spawnError: string | undefined;
    if (!existsSync(cwd)) {
      spawnError = `working directory does not exist: ${cwd}`;
    } else {
      try {
        result = await this.options.processRunner.run({
          command: executable,
          args,
          cwd,
          env: { ...VALIDATION_ENV, ...command.env },
          timeoutMs: command.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS,
          ...(options.signal && { signal: options.signal }),
        });
      } catch (error) {
        if (!(error instanceof ProcessSpawnError)) throw error;
        spawnError = `could not start "${executable}" (not installed or not on PATH?)`;
      }
    }
    const durationMs = Math.round(result?.durationMs ?? Date.now() - started);
    const stdout = redactSecrets(result?.stdout ?? '');
    const stderr = redactSecrets(result?.stderr ?? '');

    const status: ValidationStatus = !result
      ? 'spawn-error'
      : result.canceled
        ? 'canceled'
        : result.timedOut
          ? 'timed-out'
          : result.exitCode === 0
            ? 'passed'
            : 'failed';
    const note =
      spawnError ??
      (status === 'timed-out'
        ? `timed out after ${String(command.timeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS)} ms`
        : undefined);

    await writeFile(
      logPath,
      [
        `command:  ${base.command}`,
        `cwd:      ${cwd}`,
        `started:  ${startedAt.toISOString()}`,
        `duration: ${String(durationMs)} ms`,
        `exit:     ${result?.exitCode === undefined ? '-' : String(result.exitCode)}`,
        `status:   ${status}${note === undefined ? '' : ` (${note})`}`,
        '',
        '===== stdout =====',
        stdout,
        '===== stderr =====',
        stderr,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    const combined = [stdout, stderr].filter((s) => s.trim() !== '').join('\n');
    const passed = status === 'passed';
    const excerpt = extractRelevantOutput(combined, {
      maxLines: passed ? 5 : (this.options.maxOutputLines ?? 60),
      maxChars: this.options.maxOutputChars ?? 6000,
      ...(passed && { tailLines: 5, contextBefore: 0, contextAfter: 0 }),
    });
    return {
      ...base,
      ...(result?.exitCode !== undefined && { exitCode: result.exitCode }),
      durationMs,
      status,
      passed,
      output: excerpt.text,
      outputTruncated: excerpt.truncated,
      outputLines: excerpt.totalLines,
      diagnostics: passed
        ? []
        : parseDiagnostics(combined, { cwd, max: this.options.maxDiagnostics ?? 30 }),
      logPath,
      ...(note !== undefined && { note }),
    };
  }
}

/** Report fields naming the command. Redacted: argv may carry tokens. */
function describeCommand(command: ValidationCommand) {
  return {
    id: command.id,
    kind: command.kind,
    command: redactSecrets(formatCommand(command)),
    argv: command.run.map((arg) => redactSecrets(arg)),
  };
}

function skipped(command: ValidationCommand, cwd: string, note: string): ValidationCommandResult {
  return {
    ...describeCommand(command),
    cwd: path.resolve(cwd, command.cwd ?? '.'),
    durationMs: 0,
    status: 'skipped',
    passed: false,
    output: '',
    outputTruncated: false,
    outputLines: 0,
    diagnostics: [],
    note,
  };
}

/** Resolves `relative` inside `root`, refusing escapes (also through symlinks). */
function resolveInside(root: string, relative: string | undefined): string {
  const resolved = path.resolve(root, relative ?? '.');
  const inside = (parent: string, child: string) => {
    const rel = path.relative(parent, child);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  if (!inside(root, resolved) || !inside(real(root), real(resolved))) {
    throw new ValidationError(
      'INVALID_VALIDATION_SETUP',
      `Command cwd escapes the workspace: ${relative ?? ''}`,
    );
  }
  return resolved;
}

function sanitize(label: string): string {
  return (
    label
      .replace(/[^A-Za-z0-9._-]+/g, '-')
      .replace(/^[.-]+/, '')
      .slice(0, 80) || 'validation'
  );
}
