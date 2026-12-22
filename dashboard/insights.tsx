import { useState } from 'react';

import { ContextLeft } from './agent-context.js';
import { ProviderCommands } from './provider-commands.js';

import type { BenchmarkReport, Overview } from '../src/dashboard/types.js';
import { duration, Empty, Icon, Notice, number, Status, usd, useResource } from './ui.js';

const percent = (value: number | null) => (value === null ? '—' : `${number.format(value * 100)}%`);
const count = (value: number | null) => (value === null ? '—' : number.format(value));

export function BenchmarksPage() {
  const [selected, setSelected] = useState('');
  const [baseline, setBaseline] = useState('');
  const [revision, setRevision] = useState(0);
  const list = useResource<string[]>('/benchmarks', revision);
  const id = selected || list?.data?.[0];
  const comparison = useResource<BenchmarkReport>(
    id
      ? `/benchmarks/${encodeURIComponent(id)}${baseline ? `?baseline=${encodeURIComponent(baseline)}` : ''}`
      : null,
    revision,
  );
  const report = comparison?.data;
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>Benchmarks</h1>
          <p>Compare completion, reliability, and resource use across agent strategies.</p>
        </div>
        <button
          type="button"
          className="button"
          onClick={() => {
            setRevision((value) => value + 1);
          }}
        >
          <Icon name="refresh" size={16} /> Refresh
        </button>
      </header>
      {list?.error && <Notice>{list.error}</Notice>}
      {list?.data?.length ? (
        <>
          <section className="card content-card comparison-controls">
            <label>
              Saved benchmark
              <select
                value={id}
                onChange={(event) => {
                  setSelected(event.target.value);
                  setBaseline('');
                }}
              >
                {list.data.map((entry) => (
                  <option value={entry} key={entry}>
                    {entry}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Compare to
              <select
                value={report?.settings.baseline ?? baseline}
                onChange={(event) => {
                  setBaseline(event.target.value);
                }}
                disabled={!report}
              >
                <option value="" disabled>
                  Loading
                </option>
                {report?.strategies.map((strategy) => (
                  <option value={strategy.strategyId} key={strategy.strategyId}>
                    {strategy.strategyId}
                  </option>
                ))}
              </select>
            </label>
          </section>
          {comparison?.error && <Notice>{comparison.error}</Notice>}
          {report ? (
            <div className="stack section-space">
              <section className="card">
                <div className="section-heading">
                  <div>
                    <h2>{report.suite.id}</h2>
                    <p>
                      {report.progress.finished} of {report.progress.planned} planned runs finished.
                    </p>
                  </div>
                  <Icon name="bench" size={20} />
                </div>
                <div className="table-scroll">
                  <table>
                    <thead>
                      <tr>
                        <th>Strategy</th>
                        <th>Valid runs</th>
                        <th>Completion</th>
                        <th>First pass</th>
                        <th>Regression</th>
                        <th>Median time</th>
                        <th>Mean tokens</th>
                        <th>Mean cost</th>
                      </tr>
                    </thead>
                    <tbody>
                      {report.strategies.map((strategy) => (
                        <tr key={strategy.strategyId}>
                          <td>
                            <strong>{strategy.strategyId}</strong>
                            {strategy.strategyId === report.settings.baseline && (
                              <small>Baseline</small>
                            )}
                          </td>
                          <td>
                            {strategy.valid} / {strategy.runs}
                          </td>
                          <td>
                            {percent(strategy.completion.rate)}
                            {strategy.completion.rate !== null && (
                              <meter
                                aria-label={`${strategy.strategyId} completion`}
                                min={0}
                                max={1}
                                value={strategy.completion.rate}
                              />
                            )}
                          </td>
                          <td>{percent(strategy.firstPass.rate)}</td>
                          <td>{percent(strategy.regression.rate)}</td>
                          <td>{duration(strategy.durationMs.median)}</td>
                          <td>{count(strategy.tokens.mean)}</td>
                          <td>
                            {strategy.costUsd.mean === null
                              ? '—'
                              : usd.format(strategy.costUsd.mean)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </section>
              <section className="card content-card">
                <h2>Baseline comparisons</h2>
                {report.comparisons.length ? (
                  <ul className="findings">
                    {report.comparisons.map((item) => (
                      <li key={item.strategyId}>
                        <div>
                          <strong>{item.strategyId}</strong>
                          <Status value={item.verdict} />
                        </div>
                        <p>{item.assessment}</p>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p className="muted">Add another strategy to the benchmark to compare results.</p>
                )}
              </section>
              {report.warnings.map((warning) => (
                <Notice key={warning} tone="info">
                  {warning}
                </Notice>
              ))}
              {report.tasks.length > 0 && (
                <section className="card content-card">
                  <h2>Results by task</h2>
                  {report.tasks.map((task) => (
                    <details className="record" key={task.taskId}>
                      <summary>{task.title}</summary>
                      <div className="table-scroll">
                        <table>
                          <thead>
                            <tr>
                              <th>Strategy</th>
                              <th>Completion</th>
                              <th>Median time</th>
                            </tr>
                          </thead>
                          <tbody>
                            {task.strategies.map((strategy) => (
                              <tr key={strategy.strategyId}>
                                <td>{strategy.strategyId}</td>
                                <td>{percent(strategy.completion.rate)}</td>
                                <td>{duration(strategy.durationMs.median)}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </details>
                  ))}
                </section>
              )}
            </div>
          ) : (
            !comparison?.error && (
              <section className="card section-space">
                <Empty icon="clock" title="Loading comparison" />
              </section>
            )
          )}
        </>
      ) : list && !list.error ? (
        <section className="card">
          <Empty icon="bench" title="No benchmark results yet">
            <p>Run a suite with the CLI to compare its strategies here.</p>
            <code className="command">harness bench run &lt;suite.json&gt;</code>
          </Empty>
        </section>
      ) : (
        !list && (
          <section className="card">
            <Empty icon="clock" title="Loading benchmarks" />
          </section>
        )
      )}
    </>
  );
}

export function UsagePage({ overview }: { overview: Overview | undefined }) {
  const metrics = overview?.metrics;
  const stats = [
    { label: 'Successful runs', value: metrics ? `${metrics.passed} / ${metrics.completed}` : '—' },
    { label: 'Median active time', value: duration(metrics?.medianDurationMs ?? null) },
    {
      label: 'Reported tokens',
      value:
        metrics && metrics.agentAttempts > metrics.attemptsWithoutTokens
          ? count(metrics.tokens)
          : '—',
    },
    {
      label: 'Reported cost',
      value:
        metrics && metrics.agentAttempts > metrics.attemptsWithoutCost
          ? usd.format(metrics.costUsd)
          : '—',
    },
  ];
  return (
    <>
      <header className="page-heading">
        <div>
          <h1>Usage &amp; performance</h1>
          <p>Execution timings and measured provider usage from recorded runs.</p>
        </div>
      </header>
      <div className="stats-grid">
        {stats.map(({ label, value }) => (
          <div className="card stat" key={label}>
            <div className="stat-heading">{label}</div>
            <div className="stat-value">{value}</div>
          </div>
        ))}
      </div>
      <div className="detail-grid">
        <section className="card">
          <div className="section-heading">
            <div>
              <h2>Agent usage</h2>
              <p>
                {metrics?.agentAttempts ?? 0} calls · {duration(metrics?.activeMs ?? null)} total
                active time
              </p>
            </div>
            <Icon name="usage" size={19} />
          </div>
          {metrics?.byProvider.length ? (
            <div className="table-scroll">
              <table>
                <thead>
                  <tr>
                    <th>Provider</th>
                    <th>Calls</th>
                    <th>Agent time</th>
                    <th>Reported tokens</th>
                    <th>Est. context tokens left</th>
                  </tr>
                </thead>
                <tbody>
                  {metrics.byProvider.map((provider) => (
                    <tr key={provider.id}>
                      <td>
                        <strong>{provider.label ?? provider.id}</strong>
                      </td>
                      <td>{provider.calls}</td>
                      <td>{duration(provider.durationMs)}</td>
                      <td>{provider.measured ? count(provider.tokens) : '—'}</td>
                      <td>
                        <ContextLeft context={provider.context} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : (
            <Empty icon="usage" title="No usage recorded">
              <p>Agent calls and timings are recorded as tasks execute.</p>
            </Empty>
          )}
          {metrics?.byProvider.length ? (
            <p className="context-note">
              The latest reported turn estimates context remaining. Set{' '}
              <code>context.compaction.contextWindows</code> for agents whose context window is
              unavailable.
            </p>
          ) : null}
          {metrics && metrics.attemptsWithoutTokens > 0 && (
            <div className="card-footer">
              Token data is unavailable for {metrics.attemptsWithoutTokens} of{' '}
              {metrics.agentAttempts} calls.
            </div>
          )}
        </section>
        <ProviderCommands providers={overview?.providers ?? []} />
      </div>
    </>
  );
}
