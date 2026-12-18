import type { Command } from 'commander';

import { parseDuration } from '../../config/settings.js';
import type { ApprovalHandler } from '../../orchestration/approvals.js';
import type { WorkflowRunResult } from '../../orchestration/orchestrator.js';
import type { ArchitectResult } from '../../workflows/architect/schemas.js';
import type { FeatureResult } from '../../workflows/feature/schemas.js';
import type { DevelopmentResult } from '../../workflows/feature/workflow.js';
import type { ReviewResult } from '../../workflows/review/workflow.js';
import { formatChanges, formatReviewResult, formatTaskDetail, formatTaskTable } from '../format.js';
import {
  CliExit,
  EXIT,
  indent,
  printJson,
  progressReporter,
  terminalApproval,
  terminalValidationApprover,
  type CommandContext,
} from '../shared.js';
import { finishUnfinished, reportArchitect, reportDevelopment, resultJson } from './run.js';

export function registerInitCommand(program: Command, ctx: CommandContext): void {
  program
    .command('init')
    .description(
      'Set up a repository: propose .harness/config.json (validation commands) and project memory for your review',
    )
    .option('-r, --repo <dir>', 'repository (default: current directory)')
    .option('--no-memory', 'only propose .harness/config.json; no agent inspection')
    .option(
      '-p, --provider <id>',
      'provider for the read-only inspection (default: config memory.initAgent)',
    )
    .option('-m, --model <model>', 'model for the inspection')
    .option('-t, --timeout <duration>', 'time limit for the inspection')
    .option('--json', 'print the result as JSON')
    .addHelpText(
      'after',
      '\nNothing is written before you approve the exact files shown. Commit .harness/ afterwards:\nfix and feature read it from the base commit.',
    )
    .action(
      async (flags: {
        repo?: string;
        memory: boolean;
        provider?: string;
        model?: string;
        timeout?: string;
        json?: boolean;
      }) => {
        const { taskService } = await ctx.getContainer();
        const directory = flags.repo ?? ctx.cwd;
        if (!flags.memory) {
          const proposal = await taskService.proposeProjectConfig(directory);
          if ('reason' in proposal) {
            const message =
              proposal.reason === 'exists'
                ? `${proposal.root}/.harness/config.json already exists; nothing to do.`
                : 'No validation commands detected. Write .harness/config.json by hand (see the README).';
            if (flags.json === true)
              printJson(ctx.io, { root: proposal.root, written: [], reason: proposal.reason });
            else ctx.io.out(`${message}\n`);
            return;
          }
          for (const file of proposal.preview.files)
            ctx.io.err(`\n${file.file}\n${indent(file.diff)}\n`);
          const approved = await askOrRefuse(ctx, 'Write this file?');
          if (!approved) {
            ctx.io.err('Nothing was written.\n');
            throw new CliExit(EXIT.failed, 'not approved');
          }
          const { files } = await taskService.applyMemoryUpdate(
            proposal.root,
            proposal.update,
            () => approved,
          );
          if (flags.json === true) printJson(ctx.io, { root: proposal.root, written: files });
          else
            ctx.io.out(
              `Wrote ${files.join(', ')}\nCommit it so workflows use it: git add .harness && git commit\n`,
            );
          return;
        }
        const approve: ApprovalHandler = async (request, signal) => {
          const details = request.details as
            { files?: { file: string; diff: string }[] } | undefined;
          for (const file of details?.files ?? [])
            ctx.io.err(`\n${file.file}\n${indent(file.diff)}\n`);
          return terminalApproval(ctx.io, { whenNonInteractive: 'reject' })(request, signal);
        };
        const result = await taskService.init({
          repository: directory,
          ...(flags.provider !== undefined && { agent: flags.provider }),
          ...(flags.model !== undefined && { model: flags.model }),
          ...(flags.timeout !== undefined && { timeoutMs: parseDuration(flags.timeout) }),
          approve,
          onEvent: progressReporter(ctx.io),
          ...(ctx.signal && { signal: ctx.signal }),
        });
        if (flags.json === true) printJson(ctx.io, resultJson(result));
        if (result.status !== 'succeeded') {
          if (result.status === 'failed' && result.error.code === 'APPROVAL_REJECTED') {
            ctx.io.err(`Nothing was written: ${result.error.message}\n`);
            throw new CliExit(EXIT.failed, 'not approved');
          }
          finishUnfinished(ctx, 'init', result, flags.json === true);
        }
        if (flags.json !== true) {
          const o = result.output;
          ctx.io.out(
            [
              `Wrote ${o.files.join(', ') || 'nothing'} (${String(o.operations)} change(s); ${String(o.dropped.length)} proposal(s) dropped)`,
              ...(o.conflicts.length > 0
                ? [
                    `${String(o.conflicts.length)} statement(s) conflicted with AGENTS.md/CLAUDE.md and were left out.`,
                  ]
                : []),
              'Review and commit: git add .harness && git commit',
              'Per-project settings (providers, models, limits) go in .harness/config.json under "workflows".',
              '',
            ].join('\n'),
          );
        }
      },
    );
}

async function askOrRefuse(ctx: CommandContext, question: string): Promise<boolean> {
  if (ctx.io.interactive !== true || !ctx.io.confirm) {
    ctx.io.err('No interactive terminal to confirm.\n');
    return false;
  }
  return ctx.io.confirm(question);
}

export function registerStatusCommand(program: Command, ctx: CommandContext): void {
  program
    .command('status')
    .description('List active and completed tasks, or show one task in detail')
    .argument('[task]', 'task id (or a unique prefix)')
    .option('--json', 'print as JSON')
    .action(async (taskId: string | undefined, flags: { json?: boolean }) => {
      const { taskService } = await ctx.getContainer();
      const rows = await taskService.list();
      if (taskId === undefined) {
        if (flags.json === true) printJson(ctx.io, rows);
        else ctx.io.out(formatTaskTable(rows));
        return;
      }
      const task = await taskService.find(taskId);
      const state = await taskService.runState(task.taskId);
      const summary = rows.find((r) => r.taskId === task.taskId);
      if (flags.json === true) printJson(ctx.io, { ...task, activity: summary?.activity ?? null });
      else ctx.io.out(formatTaskDetail(task, summary, state));
    });
}

export function registerResumeCommand(program: Command, ctx: CommandContext): void {
  program
    .command('resume')
    .description('Continue an interrupted or paused task from its last checkpoint')
    .argument('<task>', 'task id (or a unique prefix)')
    .option(
      '--approve',
      'approve the pending final approval (after you inspected it with harness diff)',
    )
    .option('--json', 'print the result as JSON')
    .option('-v, --verbose', 'show agent activity (tool calls)')
    .option('-o, --output <file>', 'architect tasks: also write the proposal to this file')
    .addHelpText(
      'after',
      '\nCompleted steps are not repeated. Settings (providers, models, limits) are the ones the task started with.',
    )
    .action(
      async (
        taskId: string,
        flags: { approve?: boolean; json?: boolean; verbose?: boolean; output?: string },
      ) => {
        const { taskService } = await ctx.getContainer();
        const task = await taskService.find(taskId);
        const kind = task.options.workflow;
        if (flags.json !== true) ctx.io.err(`Resuming ${kind} task ${task.taskId}\n`);
        const result = await taskService.resume(task.taskId, {
          approve: terminalApproval(ctx.io, {
            whenNonInteractive: 'defer',
            ...(flags.approve === true && { preApproved: true }),
          }),
          approveValidation: terminalValidationApprover(ctx.io),
          onEvent: progressReporter(ctx.io, { verbose: flags.verbose === true }),
          ...(ctx.signal && { signal: ctx.signal }),
        });
        const json = flags.json === true;
        if (kind === 'review') {
          const review = result as WorkflowRunResult<ReviewResult>;
          if (json) printJson(ctx.io, resultJson(review));
          if (review.status !== 'succeeded') finishUnfinished(ctx, kind, review, json);
          if (!json) ctx.io.out(formatReviewResult(review.output));
          return;
        }
        if (kind === 'architect') {
          await reportArchitect(ctx, result as WorkflowRunResult<ArchitectResult>, flags);
          return;
        }
        reportDevelopment(
          ctx,
          kind,
          result as WorkflowRunResult<FeatureResult | DevelopmentResult>,
          json,
        );
      },
    );
}

export function registerCancelCommand(program: Command, ctx: CommandContext): void {
  program
    .command('cancel')
    .description('Stop a running or paused task; its worktree and state are kept')
    .argument('<task>', 'task id (or a unique prefix)')
    .option('--wait <duration>', 'how long to wait for a running task to stop', '30s')
    .option('--json', 'print the outcome as JSON')
    .action(async (taskId: string, flags: { wait: string; json?: boolean }) => {
      const { taskService } = await ctx.getContainer();
      const waitMs = parseDuration(flags.wait);
      const outcome = await taskService.cancel(taskId);
      const task = await taskService.find(outcome.taskId);
      let status: string = outcome.outcome;
      if (outcome.outcome === 'requested') {
        const holder = outcome.holder ? ` (pid ${String(outcome.holder.pid)})` : '';
        if (flags.json !== true)
          ctx.io.err(`Asked the process running ${task.taskId}${holder} to stop…\n`);
        const deadline = Date.now() + waitMs;
        let finished: string | undefined;
        while (Date.now() < deadline) {
          const state = await taskService.runState(task.taskId);
          if (state && ['succeeded', 'failed', 'canceled'].includes(state.status)) {
            finished = state.status;
            break;
          }
          await new Promise((r) => setTimeout(r, 250));
        }
        status =
          finished === undefined
            ? 'requested'
            : finished === 'canceled'
              ? 'canceled'
              : `already-${finished}`;
      }
      if (flags.json === true) {
        printJson(ctx.io, { taskId: task.taskId, outcome: status });
      } else if (status === 'canceled' || outcome.outcome === 'signaled') {
        ctx.io.out(
          `Canceled ${task.taskId}.${task.workspace ? ` The worktree is kept: ${task.workspace.path}\nInspect: harness diff ${task.taskId}` : ''}\n`,
        );
      } else if (status === 'requested') {
        ctx.io.out(
          `Cancellation requested for ${task.taskId}; it has not stopped yet. Check: harness status ${task.taskId}\n`,
        );
      } else {
        const final =
          outcome.outcome === 'already-finished' ? outcome.status : status.replace('already-', '');
        ctx.io.out(`Task ${task.taskId} had already finished (${final}); nothing to cancel.\n`);
      }
      if (status === 'requested') throw new CliExit(EXIT.failed, 'not stopped yet');
    });
}

export function registerDiffCommand(program: Command, ctx: CommandContext): void {
  program
    .command('diff')
    .description("Show a task's changes against its base commit (committed and uncommitted)")
    .argument('<task>', 'task id (or a unique prefix)')
    .option('--stat', 'only the summary and file list')
    .option('--json', 'summary and file list as JSON (add --patch for the diff)')
    .option('--patch', 'with --json: include the full diff')
    .action(async (taskId: string, flags: { stat?: boolean; json?: boolean; patch?: boolean }) => {
      const { taskService } = await ctx.getContainer();
      const { task, changes, diff } = await taskService.diff(taskId);
      if (flags.json === true) {
        printJson(ctx.io, {
          taskId: task.taskId,
          branch: task.workspace?.branch ?? null,
          worktree: task.workspace?.path ?? null,
          ...changes,
          ...(flags.patch === true && { diff }),
        });
        return;
      }
      ctx.io.out(
        `Task ${task.taskId} on ${task.workspace?.branch ?? '?'} (${task.workspace?.path ?? '?'})\n`,
      );
      ctx.io.out(formatChanges(changes));
      if (changes.untracked.length > 0) {
        ctx.io.out(`Untracked (not in the diff): ${changes.untracked.join(', ')}\n`);
      }
      if (flags.stat !== true && diff !== '')
        ctx.io.out(`\n${diff}${diff.endsWith('\n') ? '' : '\n'}`);
    });
}
