import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';

import type { Command } from 'commander';

import { resolveWorkflowSettings } from '../../config/settings.js';
import type { Container } from '../../container.js';
import type { TaskPlans } from '../../evaluation/evaluate.js';
import { renderMarkdown, duration as formatMs } from '../../evaluation/markdown.js';
import {
  authorizeBenchmarkTask,
  benchmarkEnvironment,
  checkSuite,
} from '../../evaluation/prepare.js';
import { buildReport, percent, type BenchmarkReport } from '../../evaluation/report.js';
import { loadResults } from '../../evaluation/results.js';
import { BenchmarkRunner, type BenchmarkProgress } from '../../evaluation/runner.js';
import {
  CONTEXT_STRATEGIES,
  DEFAULT_STRATEGY_IDS,
  knownStrategies,
  resolveStrategy,
  type ResolvedStrategy,
} from '../../evaluation/strategies.js';
import { loadBenchmarkSuite, type LoadedSuite } from '../../evaluation/suite.js';
import type { ValidationApprover } from '../../validation/authorization.js';
import type { FeatureRole } from '../../workflows/feature/workflow.js';
import { readPackageVersion } from '../version.js';
import {
  CliExit,
  EXIT,
  integer,
  printJson,
  usage,
  type CliIO,
  type CommandContext,
} from '../shared.js';

/**
 * `harness bench`: reproducible comparisons of strategies on benchmark tasks.
 * Thin shell over `src/evaluation/`: load the suite, authorize its commands,
 * run, write reports.
 */
export function registerBenchCommand(program: Command, ctx: CommandContext): void {
  const bench = program
    .command('bench')
    .description('Benchmark strategies on reproducible tasks and compare them');

  bench
    .command('strategies')
    .description('List the strategies (built in, and from a suite) with their resolved agents')
    .option('-s, --suite <file>', 'include the strategies defined in this suite')
    .option('--json', 'output as JSON')
    .action(async (options: { suite?: string; json?: boolean }) => {
      const container = await ctx.getContainer();
      const suite = options.suite
        ? await loadBenchmarkSuite(path.resolve(ctx.cwd, options.suite))
        : undefined;
      const custom = suite?.suite.strategies ?? [];
      const resolved = knownStrategies(custom).map((spec) => resolve(container, spec.id, suite));
      if (options.json) {
        printJson(ctx.io, { strategies: resolved, contexts: Object.values(CONTEXT_STRATEGIES) });
        return;
      }
      for (const s of resolved) {
        const isDefault = (DEFAULT_STRATEGY_IDS as readonly string[]).includes(s.id);
        ctx.io.out(
          `${s.id}${isDefault ? '  (default)' : ''}\n  ${s.description}\n  ${describeStrategy(s)}\n`,
        );
        for (const note of s.notes) ctx.io.out(`  note: ${note}\n`);
      }
      ctx.io.out(
        `\nContext strategies: ${Object.values(CONTEXT_STRATEGIES)
          .map((c) => `${c.id} (${c.description})`)
          .join('; ')}\n`,
      );
    });

  bench
    .command('check')
    .description(
      'Validate a suite and show the commands it runs; --trust records that you trust them',
    )
    .argument('<suite>', 'benchmark suite (JSON)')
    .option('--trust', 'trust the validation and hidden-check commands shown here')
    .option('--json', 'output as JSON')
    .action(async (file: string, options: { trust?: boolean; json?: boolean }) => {
      const container = await ctx.getContainer();
      const suite = await loadBenchmarkSuite(path.resolve(ctx.cwd, file));
      const checks = await checkSuite(container.git, suite);
      const tasks = [];
      for (const resolved of suite.tasks) {
        const check = checks.find((c) => c.taskId === resolved.task.id);
        const commands = [
          ...resolved.task.validation.commands.map((c) => ({
            id: c.id,
            role: 'validation',
            run: c.run,
          })),
          ...resolved.task.hidden.checks.map((c) => ({
            id: c.id,
            role: `hidden ${c.purpose}`,
            run: c.run,
          })),
        ];
        const auth = await authorizeBenchmarkTask({
          suite,
          task: resolved,
          trustStore: container.validationTrust,
          ...(options.trust === true && { approve: () => true }),
        });
        tasks.push({
          id: resolved.task.id,
          title: resolved.task.title,
          repository: resolved.repository,
          commit: resolved.task.commit,
          hiddenFiles: resolved.hiddenFiles,
          commands,
          trusted: auth.authorized,
          problems: check?.problems ?? [],
          notes: check?.notes ?? [],
        });
      }
      const problems = tasks.flatMap((t) => t.problems);
      if (options.json) {
        printJson(ctx.io, { suite: suite.suite.id, fingerprint: suite.fingerprint, tasks });
      } else {
        ctx.io.out(`Suite ${suite.suite.id}: ${String(tasks.length)} task(s)\n`);
        for (const t of tasks) {
          ctx.io.out(`\n${t.id}: ${t.title}\n  ${t.repository} @ ${t.commit}\n`);
          if (t.hiddenFiles) ctx.io.out(`  hidden files: ${t.hiddenFiles}\n`);
          for (const c of t.commands)
            ctx.io.out(`  ${c.role.padEnd(18)} ${c.id}: ${c.run.join(' ')}\n`);
          ctx.io.out(
            `  ${t.trusted ? 'trusted' : 'NOT TRUSTED: run with --trust after reading the commands above'}\n`,
          );
          for (const p of t.problems) ctx.io.out(`  PROBLEM: ${p}\n`);
          for (const n of t.notes) ctx.io.out(`  note: ${n}\n`);
        }
      }
      if (problems.length > 0) throw new CliExit(EXIT.failed);
    });

  bench
    .command('run')
    .description('Run strategies on the suite (fresh snapshot per run) and write reports')
    .argument('<suite>', 'benchmark suite (JSON)')
    .option(
      '-s, --strategies <ids>',
      "comma-separated strategy ids (default: the suite's, else the built-in defaults)",
    )
    .option('-t, --tasks <ids>', 'comma-separated task ids (default: all)')
    .option(
      '-n, --repeat <n>',
      'runs per task and strategy (LLMs vary: use 5+ for verdicts)',
      integer('--repeat'),
    )
    .option('--seed <n>', 'seed for the run order', integer('--seed'), 1)
    .option('--baseline <id>', 'strategy to compare the others with (default: the first)')
    .option('-o, --out <dir>', 'results directory (default: under the harness home)')
    .option('--resume', 'continue the results in --out')
    .option('--judge <provider>', 'also ask this provider to judge the criteria (supplementary)')
    .option('--keep-workspaces', "keep each run's snapshot and worktree (debugging)")
    .option('--json', 'print the report as JSON')
    .addHelpText(
      'after',
      `
Every run starts from a fresh clone of the task's commit. Agents see the
requirements, acceptance criteria and visible validation only; hidden checks
run afterwards in a separate checkout. Approvals are never granted: the
complete workflow stops at its approval gate, counted as a human intervention.

Examples:
  $ harness bench check suite.json --trust
  $ harness bench run suite.json -n 5
  $ harness bench run suite.json -s single-agent-validated,full-workflow -t fix-sub --seed 3
  $ harness bench report ~/.codexclaude-harness/benchmarks/my-suite-20261218-101500`,
    )
    .action(
      async (
        file: string,
        options: {
          strategies?: string;
          tasks?: string;
          repeat?: number;
          seed: number;
          baseline?: string;
          out?: string;
          resume?: boolean;
          judge?: string;
          keepWorkspaces?: boolean;
          json?: boolean;
        },
      ) => {
        const container = await ctx.getContainer();
        const suite = await loadBenchmarkSuite(path.resolve(ctx.cwd, file));
        const ids = list(options.strategies) ??
          suite.suite.defaultStrategies ?? [...DEFAULT_STRATEGY_IDS];
        const strategies = ids.map((id) => resolve(container, id, suite));
        for (const s of strategies) {
          for (const role of s.roles) {
            if (!container.agents.has(s.agents[role])) {
              throw usage(
                `Strategy ${s.id}: no provider "${s.agents[role]}" for ${role}. Available: ${container.agents.ids().join(', ')}`,
              );
            }
          }
        }
        if (options.judge !== undefined && !container.agents.has(options.judge)) {
          throw usage(`--judge: no provider "${options.judge}"`);
        }
        const taskIds = list(options.tasks);
        const plans = await authorizeAll(container, suite, taskIds, benchApprover(ctx.io));
        const output = path.resolve(
          ctx.cwd,
          options.out ?? path.join(container.home, 'benchmarks', `${suite.suite.id}-${stamp()}`),
        );
        const baseline = options.baseline ?? suite.suite.baseline;
        const runner = new BenchmarkRunner({
          agents: container.agents,
          git: container.git,
          processRunner: container.processRunner,
          config: container.config,
          logger: container.logger,
        });
        ctx.io.err(
          `Benchmark ${suite.suite.id}: ${String(strategies.length)} strategies × ${String(taskIds?.length ?? suite.tasks.length)} task(s) × ${String(options.repeat ?? suite.suite.defaults.repetitions ?? 3)}\nResults: ${output}\n`,
        );
        const results = await runner.run({
          suite,
          strategies,
          ...(taskIds && { taskIds }),
          repetitions: options.repeat ?? suite.suite.defaults.repetitions ?? 3,
          seed: options.seed,
          ...(baseline !== undefined && { baseline }),
          plans,
          output,
          workRoot: path.join(container.home, 'benchmark-work'),
          ...(options.resume === true && { resume: true }),
          ...(options.keepWorkspaces === true && { keepWorkspaces: true }),
          ...(options.judge !== undefined && { judge: { providerId: options.judge } }),
          timeouts: defaults(container).timeouts,
          environment: await benchmarkEnvironment(container.agents, readPackageVersion()),
          ...(ctx.signal && { signal: ctx.signal }),
          onProgress: progress(ctx.io),
        });
        const report = buildReport(results);
        await writeReports(output, report);
        if (options.json) printJson(ctx.io, report);
        else ctx.io.out(summary(report, output));
        if (ctx.signal?.aborted) throw new CliExit(EXIT.canceled);
      },
    );

  bench
    .command('report')
    .description('Rebuild the reports from a results directory')
    .argument('<dir>', 'results directory (holds results.json)')
    .option('--baseline <id>', 'compare against this strategy instead')
    .option('-f, --format <format>', 'markdown or json (printed to stdout)', 'markdown')
    .option('-o, --output <file>', 'write to this file instead of stdout')
    .action(
      async (dir: string, options: { baseline?: string; format: string; output?: string }) => {
        if (options.format !== 'markdown' && options.format !== 'json') {
          throw usage('--format must be markdown or json');
        }
        const results = await loadResults(path.resolve(ctx.cwd, dir));
        if (!results) throw usage(`No results.json in ${dir}`);
        const report = buildReport(results, options.baseline ? { baseline: options.baseline } : {});
        const text =
          options.format === 'json'
            ? `${JSON.stringify(report, null, 2)}\n`
            : renderMarkdown(report);
        if (options.output) {
          await writeFile(path.resolve(ctx.cwd, options.output), text);
          ctx.io.err(`Wrote ${options.output}\n`);
        } else ctx.io.out(text);
      },
    );
}

function defaults(container: Container) {
  const settings = resolveWorkflowSettings('feature', [
    { name: 'config', settings: container.config.workflows },
  ]);
  return {
    agents: settings.agents as Record<FeatureRole, string>,
    models: settings.models as Partial<Record<FeatureRole, string>>,
    timeouts: settings.timeouts,
  };
}

function resolve(
  container: Container,
  id: string,
  suite: LoadedSuite | undefined,
): ResolvedStrategy {
  const d = defaults(container);
  return resolveStrategy(id, {
    custom: suite?.suite.strategies ?? [],
    defaults: d.agents,
    defaultModels: d.models,
  });
}

function describeStrategy(s: ResolvedStrategy): string {
  const stages = Object.entries(s.stages)
    .filter(([, on]) => on)
    .map(([k]) => k);
  const agents = s.roles
    .map((role) => `${role} ${s.agents[role]}${s.models[role] ? ` (${s.models[role]})` : ''}`)
    .join(', ');
  return `stages: ${stages.join(', ') || 'implement only'} · ${agents} · session ${s.session} · context ${s.context.id}`;
}

async function authorizeAll(
  container: Container,
  suite: LoadedSuite,
  taskIds: readonly string[] | undefined,
  approve: ValidationApprover,
): Promise<Map<string, TaskPlans>> {
  const plans = new Map<string, TaskPlans>();
  for (const task of suite.tasks) {
    if (taskIds && !taskIds.includes(task.task.id)) continue;
    const auth = await authorizeBenchmarkTask({
      suite,
      task,
      trustStore: container.validationTrust,
      approve,
    });
    if (!auth.plans) {
      throw usage(
        `The commands of task ${task.task.id} are not trusted. Review them with: harness bench check ${suite.file} (then --trust)`,
      );
    }
    plans.set(task.task.id, auth.plans);
  }
  return plans;
}

function benchApprover(io: CliIO): ValidationApprover {
  return async (request) => {
    io.err(
      `\nCommands of ${request.origin ?? 'the suite'} (validation and hidden checks):\n${request.commands
        .map((c) => `  ${c.id}: ${c.display}`)
        .join('\n')}\nThey run code from the task repository on your machine.\n`,
    );
    if (io.interactive !== true || !io.confirm) return false;
    return io.confirm('Trust and run these commands?');
  };
}

function progress(io: CliIO): (event: BenchmarkProgress) => void {
  return (event) => {
    switch (event.type) {
      case 'baseline':
        io.err(
          `baseline ${event.taskId}: validation ${event.baseline.validationPassesAtStart ? 'already passes' : 'fails'}, ${String(event.baseline.regressionChecks.length)} regression check(s) usable\n`,
        );
        return;
      case 'run-started':
        io.err(`[${String(event.index)}/${String(event.total)}] ${event.key} …\n`);
        return;
      case 'run-finished': {
        const r = event.record;
        const verdict = !r.valid
          ? `excluded (${r.excludedReason ?? ''})`
          : r.outcome?.success
            ? 'success'
            : r.outcome?.falseSuccess
              ? `not completed: the workflow succeeded but the checks failed${r.outcome.regression ? ' (regression)' : ''}`
              : `not completed (${r.workflow.errorCode ?? r.workflow.status})`;
        io.err(
          `    ${verdict} · ${String(r.usage.llmCalls)} call(s) · ${formatMs(r.usage.durationMs)}\n`,
        );
        return;
      }
      case 'skipped':
        io.err(`    ${event.key} ${event.reason}: continue with --resume\n`);
        return;
    }
  };
}

async function writeReports(output: string, report: BenchmarkReport): Promise<void> {
  await mkdir(output, { recursive: true });
  await writeFile(path.join(output, 'report.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(output, 'report.md'), renderMarkdown(report));
}

function summary(report: BenchmarkReport, output: string): string {
  const lines = report.strategies.map(
    (s) =>
      `  ${s.strategyId.padEnd(26)} completion ${percent(s.completion.rate).padStart(4)} (${String(s.completion.count)}/${String(s.completion.n)})  first pass ${percent(s.firstPass.rate).padStart(4)}  calls ${s.llmCalls.mean?.toFixed(1) ?? 'n/a'}`,
  );
  return [
    `Benchmark ${report.suite.id}: ${String(report.progress.finished)}/${String(report.progress.planned)} runs`,
    ...lines,
    ...report.comparisons.map((c) => `  ${c.strategyId}: ${c.verdict.replaceAll('-', ' ')}`),
    `Reports: ${path.join(output, 'report.md')} and report.json`,
    '',
  ].join('\n');
}

function list(value: string | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const items = value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s !== '');
  return items.length > 0 ? items : undefined;
}

function stamp(): string {
  return new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
}
