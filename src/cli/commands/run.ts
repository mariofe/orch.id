import { writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import {
  DEFAULT_ARCHITECT_REVISIONS,
  WORKFLOW_KINDS,
  type WorkflowKind,
} from '../../config/settings.js';
import type { Container } from '../../container.js';
import type { WorkflowRunResult } from '../../orchestration/orchestrator.js';
import { TASK_CATEGORIES } from '../../routing/categories.js';
import { TaskRouter, type RoutingDecision } from '../../routing/router.js';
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
  addRoutingOptions,
  describeRoute,
  printDryRun,
  routeTask,
  type RoutingFlags,
} from '../routing.js';
import {
  addAgentOptions,
  addValidationOptions,
  CliExit,
  EXIT,
  integer,
  printJson,
  progressReporter,
  terminalApproval,
  terminalValidationApprover,
  type CommandContext,
} from '../shared.js';

interface TaskFlags extends RoutingFlags {
  readonly base?: string;
  readonly title?: string;
  readonly taskId?: string;
  /** quick, fix, feature: a separate worktree instead of the project checkout. */
  readonly worktree?: boolean;
  /** review: a task's branch to review. */
  readonly task?: string;
  readonly failOnFindings?: boolean;
  /** architect: also write the proposal here. */
  readonly output?: string;
  readonly rules?: boolean;
}

const DEVELOPMENT: Record<'quick' | 'fix' | 'feature', { summary: string; example: string }> = {
  quick: {
    summary:
      'Make a small change with one coding agent in an isolated worktree, and commit it on a task branch',
    example: 'harness quick "Rename the --verbose flag to --debug in src/cli.ts"',
  },
  fix: {
    summary: 'Fix a bug: implement, run the configured validation, and correct once if it fails',
    example: 'harness fix "Login fails when the email has uppercase letters" --max-corrections 0',
  },
  feature: {
    summary:
      'Plan, implement, validate and independently review a feature, correct once if needed, then ask for your approval',
    example: 'harness feature "Add CSV export to the report page" --agent reviewer=codex',
  },
};

const DRY_RUN_HELP =
  '\nAdd --dry-run to see the category, providers, models, fallbacks and budget that would be used.';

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
    .option('--task-id <id>', 'task id (default: derived from the task)')
    .option('--worktree', 'work in a separate Git worktree instead of your checkout');
  addAgentOptions(command, kind);
  command.option(
    '--max-corrections <n>',
    kind === 'quick'
      ? 'correction rounds if validation fails (default 0)'
      : 'correction rounds, 0 or 1 (default 1)',
    integer('--max-corrections'),
  );
  addValidationOptions(command, kind);
  addRoutingOptions(command);
  command.addHelpText(
    'after',
    `\nExample:\n  $ ${DEVELOPMENT[kind].example}\n\nThe work happens on a new task branch, checked out in your repository and left checked out when the task ends (it needs a clean checkout; otherwise, or with --worktree, a separate Git worktree is used). Set workspaces.mode to "worktree" to never touch your checkout.${kind === 'feature' ? '\nWithout a terminal the run pauses before the final approval; continue with harness resume.' : ''}${DRY_RUN_HELP}`,
  );
  command.action(async (task: string, flags: TaskFlags) => {
    await routeAndRun(ctx, flags, { text: task, workflows: [kind] });
  });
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
  addRoutingOptions(command);
  command
    .option('--fail-on-findings', 'exit with code 1 when the reviewer requests changes')
    .addHelpText(
      'after',
      `\nExamples:\n  $ harness review                       # your uncommitted changes\n  $ harness review --base main "security"  # everything since main\n  $ harness review --task <id>             # a harness task branch${DRY_RUN_HELP}`,
    )
    .action(async (focus: string | undefined, flags: TaskFlags) => {
      await routeAndRun(ctx, flags, {
        text: focus ?? 'Review these changes before they are merged.',
        workflows: ['review'],
        ...(focus !== undefined && { focus }),
      });
    });
}

export function registerArchitectCommand(program: Command, ctx: CommandContext): void {
  const command = program
    .command('architect')
    .description(
      'Propose an architecture and get an independent critique, with optional revisions (read-only)',
    )
    .argument('<task>', 'what to design')
    .option('-b, --base <ref>', 'commit to study', 'HEAD')
    .option('--title <text>', 'short title')
    .option('-o, --output <file>', 'also write the proposal (Markdown) to this file')
    .option(
      '--max-revisions <n>',
      `revision rounds after the first proposal (default ${DEFAULT_ARCHITECT_REVISIONS})`,
      integer('--max-revisions'),
    );
  addAgentOptions(command, 'architect');
  addRoutingOptions(command);
  command
    .addHelpText(
      'after',
      `\nExample:\n  $ harness architect "Split the monolith's billing code into its own service" -o billing.md${DRY_RUN_HELP}`,
    )
    .action(async (task: string, flags: TaskFlags) => {
      await routeAndRun(ctx, flags, { text: task, workflows: ['architect'] });
    });
}

function addAutoOptions(command: Command): Command {
  command
    .option(
      '-c, --category <category>',
      `skip classification and use this category (${TASK_CATEGORIES.join(', ')})`,
    )
    .option('--read-only', 'allow only read-only workflows (review, architect)')
    .option('--classify', 'ask the classifier agent when the rules are ambiguous')
    .option('--no-classify', 'never ask the classifier agent')
    .option('-b, --base <ref>', 'commit to start from (review: changes since this commit)')
    .option('--title <text>', 'short title')
    .option('--task-id <id>', 'task id (quick, fix, feature)')
    .option(
      '--worktree',
      'quick, fix, feature: work in a separate Git worktree instead of your checkout',
    )
    .option('-o, --output <file>', 'architect: also write the proposal (Markdown) to this file')
    .option('--max-corrections <n>', 'correction rounds, 0 or 1', integer('--max-corrections'))
    .option('--max-revisions <n>', 'architect revision rounds', integer('--max-revisions'));
  addAgentOptions(command, 'any');
  addValidationOptions(command, 'any');
  addRoutingOptions(command);
  return command;
}

const ROUTING_EXAMPLES = `
Categories map to workflows: simple-change → quick, bug-fix and test-generation → fix,
ui and complex-feature → feature, architecture → architect, code-review → review
(configurable in routing.categories). See docs/routing.md.`;

export function registerRunCommand(program: Command, ctx: CommandContext): void {
  const command = program
    .command('run')
    .description(
      'Classify the task, then run the matching workflow with the routed providers, models and budget',
    )
    .argument('<task>', 'what to do, in your words');
  addAutoOptions(command)
    .addHelpText(
      'after',
      `\nExamples:\n  $ harness run "Fix the off-by-one in the pagination helper"\n  $ harness run "Add tests for the CSV parser" --max-cost 3 --max-duration 40m\n  $ harness run "Make the settings page responsive" --dry-run\n${ROUTING_EXAMPLES}`,
    )
    .action(async (task: string, flags: TaskFlags) => {
      await routeAndRun(ctx, flags, {
        text: task,
        workflows: flags.readOnly === true ? ['review', 'architect'] : WORKFLOW_KINDS,
        // Routed to review: the task text is the reviewer's focus.
        focus: task,
      });
    });
}

export function registerRouteCommand(program: Command, ctx: CommandContext): void {
  const command = program
    .command('route')
    .description('Dry run: show which workflow, providers, models and budget a task would get')
    .argument('[task]', 'what to do, in your words')
    .option('--workflow <kind>', `route as this command would (${WORKFLOW_KINDS.join(', ')})`)
    .option('--rules', 'list the classification rules in effect');
  addAutoOptions(command)
    .addHelpText(
      'after',
      `\nNothing runs, except provider health checks (no prompts) and, with --classify, the classifier.\n\nExamples:\n  $ harness route "Fix the crash when the cart is empty"\n  $ harness route "Redesign the onboarding flow" --json\n  $ harness route "Rename foo to bar" --workflow fix --provider claude-code\n  $ harness route --rules\n${ROUTING_EXAMPLES}`,
    )
    .action(async (task: string | undefined, flags: TaskFlags & { workflow?: string }) => {
      if (flags.rules === true) {
        await printRules(ctx, flags);
        return;
      }
      if (task === undefined) {
        throw new CliExit(EXIT.usage, 'missing task');
      }
      const workflow = flags.workflow;
      if (workflow !== undefined && !(WORKFLOW_KINDS as readonly string[]).includes(workflow)) {
        ctx.io.err(
          `error [INVALID_OPTION]: --workflow must be one of ${WORKFLOW_KINDS.join(', ')}\n`,
        );
        throw new CliExit(EXIT.usage, 'invalid workflow');
      }
      const workflows: readonly WorkflowKind[] =
        workflow !== undefined
          ? [workflow as WorkflowKind]
          : flags.readOnly === true
            ? ['review', 'architect']
            : WORKFLOW_KINDS;
      await routeAndRun(ctx, { ...flags, dryRun: true }, { text: task, workflows });
    });
}

async function printRules(ctx: CommandContext, flags: TaskFlags): Promise<void> {
  const container = await ctx.getContainer();
  const { loadProjectConfig } = await import('../../validation/project-config.js');
  const project = await loadProjectConfig({ directory: flags.repo ?? ctx.cwd }).catch(
    () => undefined,
  );
  const rules = container.router.rules(project?.config.routing);
  if (flags.json === true) {
    printJson(ctx.io, rules);
    return;
  }
  const lines = rules.map((r) => {
    const when = [
      ...(r.keywords ? [`keywords: ${r.keywords.join(', ')}`] : []),
      ...(r.pattern !== undefined ? [`pattern: /${r.pattern}/i`] : []),
      ...(r.minWords !== undefined ? [`≥ ${String(r.minWords)} words`] : []),
      ...(r.maxWords !== undefined ? [`≤ ${String(r.maxWords)} words`] : []),
    ].join('; ');
    return `${r.category.padEnd(16)} +${String(r.weight).padEnd(4)} ${r.id} [${r.source}]\n    ${when}`;
  });
  ctx.io.out(`${lines.join('\n')}\n`);
}

/** Routes the request, then either prints the decision (--dry-run) or runs it. */
async function routeAndRun(
  ctx: CommandContext,
  flags: TaskFlags,
  request: { text: string; workflows: readonly WorkflowKind[]; focus?: string },
): Promise<void> {
  const container = await ctx.getContainer();
  const { root, decision } = await routeTask(container, {
    directory: flags.repo ?? ctx.cwd,
    text: request.text,
    workflows: request.workflows,
    flags,
    ...(ctx.signal && { signal: ctx.signal }),
  });
  if (flags.dryRun === true) {
    const needsProject =
      decision.workflow !== 'review' &&
      decision.workflow !== 'architect' &&
      decision.settings.validation.run;
    const project = needsProject ? await container.taskService.inspectProject(root) : undefined;
    printDryRun(ctx, decision, { json: flags.json === true, root, project });
    return;
  }
  TaskRouter.assertRunnable(decision);
  await execute(ctx, container, root, decision, flags, request);
}

async function execute(
  ctx: CommandContext,
  container: Container,
  root: string,
  decision: RoutingDecision,
  flags: TaskFlags,
  request: { text: string; focus?: string },
): Promise<void> {
  const json = flags.json === true;
  const kind = decision.workflow;
  if (!json) {
    ctx.io.err(
      `${kind} in ${root}\n${describeRoute(decision)
        .map((l) => `  ${l}`)
        .join('\n')}\n`,
    );
  }
  const common = {
    repository: root,
    settings: decision.settings,
    routing: decision.stored,
    onEvent: progressReporter(ctx.io, { verbose: flags.verbose === true }),
    ...(ctx.signal && { signal: ctx.signal }),
  };
  switch (kind) {
    case 'quick':
    case 'fix':
    case 'feature': {
      const result = await container.taskService.start(kind, {
        ...common,
        requirements: request.text,
        ...(flags.base !== undefined && { base: flags.base }),
        ...(flags.title !== undefined && { title: flags.title }),
        ...(flags.taskId !== undefined && { taskId: flags.taskId }),
        ...(flags.worktree === true && { projectCheckout: false }),
        approve: terminalApproval(ctx.io, { whenNonInteractive: 'defer' }),
        approveValidation: terminalValidationApprover(ctx.io),
      });
      reportDevelopment(ctx, kind, result, json);
      return;
    }
    case 'review': {
      const result: WorkflowRunResult<ReviewResult> = await container.taskService.review({
        ...common,
        ...(request.focus !== undefined && { focus: request.focus }),
        ...(flags.base !== undefined && { base: flags.base }),
        ...(flags.task !== undefined && { taskId: flags.task }),
      });
      if (json) printJson(ctx.io, resultJson(result));
      if (result.status !== 'succeeded') finishUnfinished(ctx, 'review', result, json);
      if (!json) ctx.io.out(formatReviewResult(result.output));
      if (flags.failOnFindings === true && result.output.review.verdict !== 'approve') {
        throw new CliExit(EXIT.failed, 'changes requested');
      }
      return;
    }
    case 'architect': {
      const result: WorkflowRunResult<ArchitectResult> = await container.taskService.architect({
        ...common,
        requirements: request.text,
        ...(flags.base !== undefined && { base: flags.base }),
        ...(flags.title !== undefined && { title: flags.title }),
      });
      await reportArchitect(ctx, result, flags);
      return;
    }
  }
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
