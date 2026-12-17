import type { StepFailure, ValidationResult, WorkflowContext } from '../workflows/workflow.js';
import { StepError } from '../workflows/workflow.js';
import type { ValidationPlan } from './authorization.js';
import {
  ValidationRunReportSchema,
  type ValidationCommandResult,
  type ValidationRunner,
  type ValidationRunReport,
} from './runner.js';

/** Key under which the report is stored in validation `details`. */
export const VALIDATION_DETAILS_KEY = 'validation';

export interface CommandValidationOptions<TInput> {
  readonly runner: ValidationRunner;
  /** An authorized plan, or a function choosing one (from code, never from agent output). */
  readonly plan: ValidationPlan | ((ctx: WorkflowContext<TInput>) => ValidationPlan);
  readonly only?: readonly string[];
  readonly failFast?: boolean;
}

/**
 * A `validate` function for `step.validation(...)` that runs real commands in
 * the run's working directory (the task worktree). Pass/fail comes from exit
 * codes only; the full report goes into `details.validation`.
 *
 *   step.validation({ id: 'check', onFailure: 'fix', maxVisits: 3,
 *                     validate: runValidationCommands({ runner, plan }) })
 */
export function runValidationCommands<TInput>(options: CommandValidationOptions<TInput>) {
  return async (
    ctx: WorkflowContext<TInput> & { readonly signal: AbortSignal },
  ): Promise<ValidationResult> => {
    const cwd = ctx.workingDirectory;
    if (cwd === undefined) {
      throw new StepError('Command validation needs a workingDirectory or workspace', {
        code: 'CONFIGURATION_ERROR',
      });
    }
    const plan = typeof options.plan === 'function' ? options.plan(ctx) : options.plan;
    const report = await options.runner.run(plan, {
      cwd,
      signal: ctx.signal,
      label: ctx.runId,
      ...(options.only && { only: options.only }),
      ...(options.failFast !== undefined && { failFast: options.failFast }),
    });
    return {
      passed: report.passed,
      issues: report.results.filter((r) => !r.passed).map(issueLine),
      details: { [VALIDATION_DETAILS_KEY]: report },
    };
  };
}

/**
 * The validation report from a validation step's output or from a failure
 * (`ctx.failure?.failure`), validated; undefined if there is none.
 */
export function validationReportOf(
  source:
    { readonly details?: Readonly<Record<string, unknown>> | undefined } | StepFailure | undefined,
): ValidationRunReport | undefined {
  const parsed = ValidationRunReportSchema.safeParse(source?.details?.[VALIDATION_DETAILS_KEY]);
  return parsed.success ? parsed.data : undefined;
}

/**
 * Compact feedback for an agent: failing commands with their diagnostics,
 * the filtered error output and the path to the full log.
 */
export function formatValidationFeedback(
  report: ValidationRunReport,
  options: { maxChars?: number } = {},
): string {
  const maxChars = options.maxChars ?? 12_000;
  const failed = report.results.filter((r) => !r.passed && r.status !== 'skipped');
  if (report.passed) return `All ${String(report.results.length)} validation commands passed.`;
  const sections = failed.map((r) => {
    const lines = [`## ${r.id} (${r.kind}) ${statusText(r)}`, `$ ${r.command}`];
    if (r.diagnostics.length > 0) {
      lines.push('Diagnostics:');
      for (const d of r.diagnostics) {
        const where =
          d.file === undefined
            ? ''
            : `${d.file}${d.line === undefined ? '' : `:${String(d.line)}${d.column === undefined ? '' : `:${String(d.column)}`}`} `;
        lines.push(
          `- ${where}${d.severity}${d.code === undefined ? '' : ` ${d.code}`}: ${d.message}`,
        );
      }
    }
    if (r.output.trim() !== '') lines.push('Output (filtered):', '```', r.output, '```');
    if (r.note !== undefined) lines.push(`Note: ${r.note}`);
    if (r.logPath !== undefined) lines.push(`Full log: ${r.logPath}`);
    return lines.join('\n');
  });
  const skipped = report.results.filter((r) => r.status === 'skipped');
  const header = `Validation failed: ${String(failed.length)} of ${String(report.results.length)} commands failed${skipped.length > 0 ? `, ${String(skipped.length)} skipped` : ''}.`;
  let text = [header, ...sections].join('\n\n');
  if (text.length > maxChars) {
    const marker = '\n… feedback truncated; see the full logs …';
    text = text.slice(0, maxChars - marker.length) + marker;
  }
  return text;
}

function statusText(r: ValidationCommandResult): string {
  const exit = r.exitCode === undefined ? '' : ` with exit code ${String(r.exitCode)}`;
  return `${r.status}${exit} after ${(r.durationMs / 1000).toFixed(1)}s`;
}

function issueLine(r: ValidationCommandResult): string {
  const first = r.diagnostics[0];
  const detail = first
    ? `${first.file ?? ''}${first.line === undefined ? '' : `:${String(first.line)}`} ${first.message}`.trim()
    : (r.note ?? r.output.split('\n').find((l) => l.trim() !== '') ?? '');
  const exit = r.exitCode === undefined ? '' : ` (exit ${String(r.exitCode)})`;
  return `${r.id} ${r.status}${exit}${detail === '' ? '' : `: ${detail}`}`;
}
