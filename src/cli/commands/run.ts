import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import type { WorkflowKind } from '../../config/settings.js';
import type { WorkflowRunResult } from '../../orchestration/orchestrator.js';
import { formatArchitectureMarkdown } from '../../workflows/architect/format.js';
import type { ArchitectResult } from '../../workflows/architect/schemas.js';
import type { FeatureResult } from '../../workflows/feature/schemas.js';
import type { DevelopmentResult } from '../../workflows/feature/workflow.js';
import type { ReviewResult } from '../../workflows/review/workflow.js';
import {
  formatArchitectSummary,
  formatDevelopmentSuccess,
  formatReviewResult,
  formatUnfinished,
  taskIdOf,
} from '../format.js';
import {
  addAgentOptions,
  addValidationOptions,
  CliExit,
  describeSettings,
  EXIT,
  integer,
  printJson,
  progressReporter,
  resolveSettings,
  terminalApproval,
  terminalValidationApprover,
  type CommandContext,
  type ExecutionFlags,
} from '../shared.js';

interface TaskFlags extends ExecutionFlags {
  readonly base?: string;
  readonly title?: string;
  readonly taskId?: string;
}

const DEVELOPMENT: Record<'quick' | 'fix' | 'feature', { summary: string; example: string }> = {
  quick: {
    summary:
      'Make a small change with one coding agent in an isolated worktree, and commit it on a task branch',
    example: 'harness quick "Rename the --verbose flag to --debug in src/cli.ts"',
  },
  fix: {
    summary:
      'Fix a bug: implement, run the configured validation, and correct (bounded) until it passes',
    example: 'harness fix "Login fails when the email has uppercase letters" --max-corrections 2',
  },
  feature: {
    summary:
      'Plan, implement, validate and independently review a feature, then ask for your approval',
    example: 'harness feature "Add CSV export to the report page" --agent reviewer=codex',
  },
};

export function registerDevelopmentCommand(
  program: Command,
  ctx: CommandContext,
  kind: 'quick' | 'fix' | 'feature',
): void {
  const command = program
    .command(kind)
    .description(DEVELOPMENT[kind].summary)
    .argument('<task>', 'what to do, in your words')
    .option('-b, --base <ref>', 'commit to start from', 'HEAD')
    .option('--title <text>', 'short title (branch name, commit messages)')
    .option('--task-id <id>', 'task id (default: derived from the task)');
  addAgentOptions(command, kind);
  command.option(
    '--max-corrections <n>',
    kind === 'quick'
      ? 'correction rounds if validation fails (default 0)'
      : 'correction rounds (default 3)',
    integer('--max-corrections'),
  );
  addValidationOptions(command, kind);
  command.addHelpText(
    'after',
    `\nExample:\n  $ ${DEVELOPMENT[kind].example}\n\nThe work happens in its own Git worktree and branch; your checkout is never touched.${kind === 'feature' ? '\nWithout a terminal the run pauses before the final approval; continue with harness resume.' : ''}`,
  );
  command.action(async (task: string, flags: TaskFlags) => {
    const container = await ctx.getContainer();
    const { root, settings } = await resolveSettings(container, kind, flags.repo ?? ctx.cwd, flags);
    if (flags.json !== true) {
      ctx.io.err(
        `${kind} in ${root}\n${describeSettings(settings)
          .map((l) => `  ${l}`)
          .join('\n')}\n`,
      );
    }
    const result = await container.taskService.start(kind, {
      repository: root,
      requirements: task,
      settings,
      ...(flags.base !== undefined && { base: flags.base }),
      ...(flags.title !== undefined && { title: flags.title }),
      ...(flags.taskId !== undefined && { taskId: flags.taskId }),
      approve: terminalApproval(ctx.io, { whenNonInteractive: 'defer' }),
      approveValidation: terminalValidationApprover(ctx.io),
      onEvent: progressReporter(ctx.io, { verbose: flags.verbose === true }),
      ...(ctx.signal && { signal: ctx.signal }),
    });
    reportDevelopment(ctx, kind, result, flags.json === true);
  });
}

export function reportDevelopment(
  ctx: CommandContext,
  kind: string,
  result: WorkflowRunResult<FeatureResult | DevelopmentResult>,
  json: boolean,
): void {
  if (json) printJson(ctx.io, resultJson(result));
  if (result.status === 'succeeded') {
    if (!json) ctx.io.out(formatDevelopmentSuccess(kind, result));
    return;
  }
  finishUnfinished(ctx, kind, result, json);
}

export function finishUnfinished(
  ctx: CommandContext,
  kind: string,
  result: WorkflowRunResult<unknown>,
  json: boolean,
): never {
  if (!json) ctx.io.err(formatUnfinished(kind, result));
  throw new CliExit(
    result.status === 'awaiting-approval'
      ? EXIT.paused
      : result.status === 'canceled'
        ? EXIT.canceled
        : EXIT.failed,
    `${kind} ${result.status}`,
  );
}

export function resultJson(result: WorkflowRunResult<unknown>): Record<string, unknown> {
  return {
    taskId: taskIdOf(result),
    runId: result.runId,
    status: result.status,
    ...(result.status === 'succeeded' && { output: result.output }),
    ...(result.status === 'failed' && { error: result.error }),
    ...(result.status === 'awaiting-approval' && { stepId: result.stepId }),
    ...(result.state.workspace && {
      workspace: { path: result.state.workspace.path, branch: result.state.workspace.branch },
    }),
  };
}

interface ReviewFlags extends ExecutionFlags {
  readonly base?: string;
  readonly task?: string;
  readonly failOnFindings?: boolean;
}

export function registerReviewCommand(program: Command, ctx: CommandContext): void {
  const command = program
    .command('review')
    .description('Independent, read-only review of existing changes (nothing is modified)')
    .argument('[focus]', 'what the reviewer should pay attention to')
    .option(
      '-b, --base <ref>',
      'review changes since this commit (default: uncommitted changes against HEAD)',
    )
    .option('--task <id>', "review a task's branch against its base instead of your checkout");
  addAgentOptions(command, 'review');
  command
    .option('--fail-on-findings', 'exit with code 1 when the reviewer requests changes')
    .addHelpText(
      'after',
      '\nExamples:\n  $ harness review                       # your uncommitted changes\n  $ harness review --base main "security"  # everything since main\n  $ harness review --task <id>             # a harness task branch',
    )
    .action(async (focus: string | undefined, flags: ReviewFlags) => {
      const container = await ctx.getContainer();
      const { root, settings } = await resolveSettings(
        container,
        'review',
        flags.repo ?? ctx.cwd,
        flags,
      );
      if (flags.json !== true)
        ctx.io.err(`review in ${root}\n  ${describeSettings(settings).join('\n  ')}\n`);
      const result: WorkflowRunResult<ReviewResult> = await container.taskService.review({
        repository: root,
        settings,
        ...(focus !== undefined && { focus }),
        ...(flags.base !== undefined && { base: flags.base }),
        ...(flags.task !== undefined && { taskId: flags.task }),
        onEvent: progressReporter(ctx.io, { verbose: flags.verbose === true }),
        ...(ctx.signal && { signal: ctx.signal }),
      });
      if (flags.json === true) printJson(ctx.io, resultJson(result));
      if (result.status !== 'succeeded')
        finishUnfinished(ctx, 'review', result, flags.json === true);
      if (flags.json !== true) ctx.io.out(formatReviewResult(result.output));
      if (flags.failOnFindings === true && result.output.review.verdict !== 'approve') {
        throw new CliExit(EXIT.failed, 'changes requested');
      }
    });
}

interface ArchitectFlags extends ExecutionFlags {
  readonly base?: string;
  readonly title?: string;
  readonly output?: string;
}

export function registerArchitectCommand(program: Command, ctx: CommandContext): void {
  const command = program
    .command('architect')
    .description(
      'Propose an architecture, have it critiqued independently and revised (read-only: no code changes)',
    )
    .argument('<task>', 'what to design')
    .option('-b, --base <ref>', 'commit to study', 'HEAD')
    .option('--title <text>', 'short title')
    .option('-o, --output <file>', 'also write the proposal (Markdown) to this file')
    .option(
      '--max-revisions <n>',
      'revision rounds after the first proposal (default 1)',
      integer('--max-revisions'),
    );
  addAgentOptions(command, 'architect');
  command
    .addHelpText(
      'after',
      '\nExample:\n  $ harness architect "Split the monolith\'s billing code into its own service" -o billing.md',
    )
    .action(async (task: string, flags: ArchitectFlags) => {
      const container = await ctx.getContainer();
      const kind: WorkflowKind = 'architect';
      const { root, settings } = await resolveSettings(
        container,
        kind,
        flags.repo ?? ctx.cwd,
        flags,
      );
      if (flags.json !== true)
        ctx.io.err(`architect in ${root}\n  ${describeSettings(settings).join('\n  ')}\n`);
      const result: WorkflowRunResult<ArchitectResult> = await container.taskService.architect({
        repository: root,
        requirements: task,
        settings,
        ...(flags.base !== undefined && { base: flags.base }),
        ...(flags.title !== undefined && { title: flags.title }),
        onEvent: progressReporter(ctx.io, { verbose: flags.verbose === true }),
        ...(ctx.signal && { signal: ctx.signal }),
      });
      await reportArchitect(ctx, result, flags);
    });
}

export async function reportArchitect(
  ctx: CommandContext,
  result: WorkflowRunResult<ArchitectResult>,
  flags: { json?: boolean; output?: string },
): Promise<void> {
  const json = flags.json === true;
  if (json) printJson(ctx.io, resultJson(result));
  if (result.status !== 'succeeded') finishUnfinished(ctx, 'architect', result, json);
  const markdown = formatArchitectureMarkdown(result.output);
  if (flags.output !== undefined) {
    const file = path.resolve(flags.output);
    await writeFile(file, markdown, { flag: 'wx' }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new CliExit(EXIT.failed, `${file} exists; not overwritten`);
      }
      throw error;
    });
    ctx.io.err(`Wrote ${file}\n`);
  }
  if (!json) {
    ctx.io.out(markdown);
    ctx.io.err(formatArchitectSummary(result.output, taskIdOf(result)));
  }
}
