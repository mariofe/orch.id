import { percent, type BenchmarkReport, type Rate, type Summary } from './report.js';

/** Renders a report as Markdown for people. The JSON report has the same data. */
export function renderMarkdown(report: BenchmarkReport): string {
  const lines: string[] = [];
  const push = (...l: string[]) => lines.push(...l);
  push(
    `# Benchmark: ${report.suite.id}`,
    '',
    `Generated ${report.generatedAt}. ${String(report.progress.finished)} of ${String(report.progress.planned)} runs, ` +
      `${String(report.settings.repetitions)} repetition(s) per task and strategy, seed ${String(report.settings.seed)}, ` +
      `baseline **${report.settings.baseline}**.`,
    '',
    'Success means the workflow delivered a result (succeeded, or reached the human approval it was waiting for) ' +
      'and the evaluator’s own checks passed: the visible validation, every checked acceptance criterion ' +
      '(including hidden checks) and no regressions. Rates show 95% intervals. An LLM judge, if any, is reported separately and never counts.',
    '',
  );

  push(
    '## Strategies',
    '',
    table(
      [
        'Strategy',
        'Valid runs',
        'Completion',
        'First pass',
        'Criteria met',
        'Regressions',
        'LLM calls',
        'Tokens',
        'Median time',
        'Corrections',
        'Interventions',
      ],
      report.strategies.map((s) => [
        `**${s.strategyId}**`,
        `${String(s.valid)}${s.excluded > 0 ? ` (+${String(s.excluded)} excluded)` : ''}`,
        rate(s.completion),
        rate(s.firstPass),
        percent(s.criteriaSatisfaction),
        rate(s.regression),
        num(s.llmCalls.mean),
        tokens(s),
        duration(s.durationMs.median),
        num(s.corrections.mean),
        num(s.humanInterventions.mean),
      ]),
    ),
    '',
  );

  push(
    '### Cost per success',
    '',
    table(
      [
        'Strategy',
        'LLM calls / success',
        'Tokens / success',
        'Time / success',
        'False success',
        'Missed success',
      ],
      report.strategies.map((s) => [
        s.strategyId,
        num(s.perSuccess.llmCalls),
        s.perSuccess.tokens === null
          ? 'n/a'
          : Math.round(s.perSuccess.tokens).toLocaleString('en-US'),
        duration(s.perSuccess.durationMs),
        rate(s.falseSuccess),
        rate(s.missedSuccess),
      ]),
    ),
    '',
    '_False success_: the workflow reported success but the checks failed. _Missed success_: the checks pass but the workflow did not deliver (it failed, ran out of budget or stopped).',
    '',
  );

  if (report.comparisons.length > 0) {
    push(`## Compared with ${report.settings.baseline}`, '');
    for (const c of report.comparisons) {
      push(`- **${c.strategyId}** (${c.verdict.replaceAll('-', ' ')}): ${c.assessment}`);
    }
    push('');
  }

  push('## Tasks', '');
  const strategyIds = report.settings.strategies;
  push(
    table(
      ['Task', ...strategyIds, 'Best (cheapest of the best)'],
      report.tasks.map((t) => [
        `${t.taskId}${t.tags.length > 0 ? ` _(${t.tags.join(', ')})_` : ''}`,
        ...strategyIds.map((id) => {
          const s = t.strategies.find((x) => x.strategyId === id);
          if (!s || s.valid === 0) return 'n/a';
          const cell = `${String(s.completion.count)}/${String(s.completion.n)}`;
          return t.best.strategies.includes(id) ? `**${cell}**` : cell;
        }),
        t.best.cheapest === null
          ? 'n/a'
          : `${t.best.cheapest}${t.best.strategies.length > 1 ? ` (of ${String(t.best.strategies.length)})` : ''}`,
      ]),
    ),
    '',
    'Cells are successful / valid runs. Where a simpler strategy is among the best, the extra orchestration did not help on that task.',
    '',
  );

  if (report.expectations.length > 0) {
    const missed = report.expectations.filter((e) => e.met === false);
    push('## Expectations', '');
    if (missed.length === 0) push('Every expectation with data was met.', '');
    else {
      push(
        table(
          ['Task', 'Strategy', 'Metric', 'Expected', 'Actual'],
          missed.map((e) => [
            e.taskId,
            e.strategyId,
            e.metric,
            String(e.expected),
            e.actual === null ? 'n/a' : round(e.actual),
          ]),
        ),
        '',
      );
    }
  }

  const judged = report.strategies.filter((s) => s.judge !== null);
  if (judged.length > 0) {
    push(
      '## LLM judge (supplementary)',
      '',
      table(
        ['Strategy', 'Judged runs', 'Criteria judged met', 'Agreement with checks'],
        judged.map((s) => [
          s.strategyId,
          String(s.judge?.assessedRuns ?? 0),
          percent(s.judge?.criteriaMetRate ?? null),
          percent(s.judge?.agreementWithChecks ?? null),
        ]),
      ),
      '',
      'The judge never affects success. Low agreement with the deterministic checks means its opinions on unchecked criteria deserve little weight.',
      '',
    );
  }

  push(
    '## Strategy definitions',
    '',
    table(
      ['Strategy', 'Stages', 'Agents', 'Session', 'Context'],
      report.strategies.map((s) => [
        s.strategyId,
        Object.entries(s.stages)
          .filter(([, on]) => on)
          .map(([k]) => k)
          .join(', ') || 'implement only',
        Object.entries(s.agents)
          .map(([role, id]) => `${role}: ${id}`)
          .join(', '),
        s.session,
        s.context,
      ]),
    ),
    '',
  );

  if (report.excludedRuns.length > 0) {
    push('## Excluded runs', '', ...report.excludedRuns.map((r) => `- ${r.key}: ${r.reason}`), '');
  }
  if (report.warnings.length > 0) {
    push('## Warnings', '', ...report.warnings.map((w) => `- ${w}`), '');
  }
  push(
    '## Environment',
    '',
    `- Suite fingerprint: \`${report.suite.fingerprint.slice(0, 16)}\``,
    `- Harness ${report.environment.harnessVersion}, Node ${report.environment.node}, ${report.environment.platform}`,
    ...report.environment.providers.map(
      (p) => `- ${p.id}: ${p.version ?? 'version unknown'}${p.available ? '' : ' (unavailable)'}`,
    ),
    '',
  );
  return lines.join('\n');
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
  const escape = (cell: string) => cell.replaceAll('|', '\\|');
  return [
    `| ${header.map(escape).join(' | ')} |`,
    `| ${header.map(() => '---').join(' | ')} |`,
    ...rows.map((row) => `| ${row.map(escape).join(' | ')} |`),
  ].join('\n');
}

function rate(r: Rate): string {
  if (r.rate === null || r.ci95 === null) return 'n/a';
  return `${percent(r.rate)} (${percent(r.ci95.low)}–${percent(r.ci95.high)})`;
}

function num(x: number | null): string {
  return x === null ? 'n/a' : round(x);
}

function round(x: number): string {
  return Number.isInteger(x) ? String(x) : x.toFixed(1);
}

function tokens(s: Summary): string {
  if (s.tokens.mean === null) return 'n/a';
  const value = Math.round(s.tokens.mean).toLocaleString('en-US');
  return s.tokens.measuredRuns < s.valid
    ? `${value} (${String(s.tokens.measuredRuns)}/${String(s.valid)} runs)`
    : value;
}

export function duration(ms: number | null): string {
  if (ms === null) return 'n/a';
  if (ms < 1000) return `${String(Math.round(ms))} ms`;
  const seconds = ms / 1000;
  if (seconds < 120) return `${seconds.toFixed(1)} s`;
  return `${(seconds / 60).toFixed(1)} min`;
}
