import { useState } from 'react';

import type { ModelCostLine, RunCostReport } from '../src/dashboard/types.js';
import { Icon, number } from './ui.js';

const money = new Intl.NumberFormat(undefined, {
  style: 'currency',
  currency: 'USD',
  minimumFractionDigits: 2,
  maximumFractionDigits: 4,
});
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 });
const compact = new Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 });

function amount(value: number | null): string {
  return value === null ? '—' : money.format(value);
}

type Totals = RunCostReport['run'];

function divergenceText(
  totals: Pick<Totals, 'reportedUsd' | 'calculatedUsd' | 'calculatedUsd1h' | 'divergence'>,
): string {
  const range =
    totals.calculatedUsd1h !== null && totals.calculatedUsd1h !== totals.calculatedUsd
      ? `${amount(totals.calculatedUsd)}–${amount(totals.calculatedUsd1h)}`
      : amount(totals.calculatedUsd);
  const off =
    totals.divergence === null || !Number.isFinite(totals.divergence)
      ? ''
      : ` (${percent.format(totals.divergence)} off)`;
  return `Provider reported ${amount(totals.reportedUsd)}; token counts at list prices give ${range}${off}. Showing the calculated figure.`;
}

/** Why a total is flagged: the total itself, or the models whose reported cost is off. */
function warningText(totals: Totals, threshold: number): string {
  if (totals.divergence !== null && totals.divergence > threshold) return divergenceText(totals);
  const models = totals.models.filter((line) => line.diverges).map((line) => line.model);
  return `The reported cost of ${models.join(', ')} differs from its token counts at list prices by more than ${percent.format(threshold)}; the calculated figure is used for ${models.length === 1 ? 'it' : 'them'}.`;
}

function CostValue({ totals, threshold }: { totals: Totals; threshold: number }) {
  return (
    <span className="cost-value">
      {amount(totals.primaryUsd)}
      {totals.diverges && (
        <span
          className="cost-warning"
          title={warningText(totals, threshold)}
          aria-label={warningText(totals, threshold)}
        >
          <Icon name="alert" size={13} /> Check
        </span>
      )}
    </span>
  );
}

const BILLING_NOTES: Record<RunCostReport['billing'], string> = {
  subscription:
    'Signed in with a Claude subscription: these are the equivalent API prices, not money spent. The calls count against your plan’s usage limits.',
  'api-key': 'API key: estimated spend at API list prices. Your invoice is authoritative.',
  mixed:
    'Some calls used an API key (estimated spend) and some a Claude subscription (equivalent API value, not money spent).',
  unknown:
    'The provider did not say how it is billed. With a subscription these figures are the equivalent API value, not money spent.',
};

/** Run cost and session total rows for the run details list. */
export function CostRows({ costs }: { costs: RunCostReport }) {
  const resumed = costs.executions > 1;
  return (
    <>
      <div>
        <dt title="What this execution of the workflow cost. Resumed sessions count only what each call added.">
          Run cost{resumed ? ' (this execution)' : ''}
        </dt>
        <dd>
          <CostValue totals={costs.run} threshold={costs.divergenceThreshold} />
        </dd>
      </div>
      <div>
        <dt
          title={`All calls of this task${resumed ? ` across ${String(costs.executions)} executions` : ''}, including earlier turns of resumed sessions.`}
        >
          Session total
        </dt>
        <dd>
          <CostValue totals={costs.total} threshold={costs.divergenceThreshold} />
        </dd>
      </div>
    </>
  );
}

function ModelTable({ lines }: { lines: readonly ModelCostLine[] }) {
  const tokens = (value: number) => <td title={number.format(value)}>{compact.format(value)}</td>;
  return (
    <table className="cost-table">
      <thead>
        <tr>
          <th scope="col">Model</th>
          <th scope="col">Cost</th>
          <th scope="col">Input</th>
          <th scope="col">Output</th>
          <th scope="col" title="Cache read">
            C. read
          </th>
          <th scope="col" title="Cache write">
            C. write
          </th>
        </tr>
      </thead>
      <tbody>
        {lines.map((line) => (
          <tr key={line.model}>
            <th scope="row">
              <code>{line.model}</code>
              {line.priceKey === null && <small>no price in table</small>}
            </th>
            <td>
              <span className="cost-value">
                {amount(line.primaryUsd)}
                {line.diverges && (
                  <span
                    className="cost-warning icon-only"
                    title={divergenceText(line)}
                    aria-label={divergenceText(line)}
                  >
                    <Icon name="alert" size={12} />
                  </span>
                )}
              </span>
            </td>
            {tokens(line.inputTokens)}
            {tokens(line.outputTokens)}
            {tokens(line.cacheReadInputTokens)}
            {tokens(line.cacheCreationInputTokens)}
          </tr>
        ))}
      </tbody>
    </table>
  );
}

/** Expandable breakdown: tokens and cost per model, cache hit ratio, sessions, billing. */
export function CostBreakdown({ costs }: { costs: RunCostReport }) {
  const resumed = costs.executions > 1;
  const [scope, setScope] = useState<'run' | 'total'>('total');
  const totals = scope === 'run' && resumed ? costs.run : costs.total;
  return (
    <details className="cost-breakdown">
      <summary>
        <Icon name="chevron" size={14} /> Cost breakdown
        {costs.total.diverges && <span className="cost-warning">reported cost differs</span>}
      </summary>
      {resumed && (
        <div className="cost-scope" role="group" aria-label="Breakdown scope">
          {(['total', 'run'] as const).map((value) => (
            <button
              key={value}
              type="button"
              className={scope === value ? 'active' : ''}
              aria-pressed={scope === value}
              onClick={() => {
                setScope(value);
              }}
            >
              {value === 'total' ? 'Session total' : 'This execution'}
            </button>
          ))}
        </div>
      )}
      {totals.models.length > 0 ? (
        <div className="cost-table-wrap">
          <ModelTable lines={totals.models} />
        </div>
      ) : (
        <p className="cost-note">
          The provider reported no per-model token counts for these calls.
        </p>
      )}
      <dl className="meta-list">
        <div>
          <dt title="cache reads ÷ (uncached input + cache reads + cache writes)">
            Cache hit ratio
          </dt>
          <dd>{totals.cacheHitRatio === null ? '—' : percent.format(totals.cacheHitRatio)}</dd>
        </div>
        <div>
          <dt>Reported by provider</dt>
          <dd>{amount(totals.reportedUsd)}</dd>
        </div>
        <div>
          <dt title="From token counts at the pricing table's list prices; cache writes at the 5-minute rate (1-hour rate in brackets).">
            Calculated from tokens
          </dt>
          <dd>
            {amount(totals.calculatedUsd)}
            {totals.calculatedUsd1h !== null && totals.calculatedUsd1h !== totals.calculatedUsd && (
              <small> ({amount(totals.calculatedUsd1h)})</small>
            )}
          </dd>
        </div>
        {totals.callsWithoutCost > 0 && (
          <div>
            <dt>Calls without cost data</dt>
            <dd>
              {String(totals.callsWithoutCost)} of {String(totals.agentCalls)}
            </dd>
          </div>
        )}
      </dl>
      {totals.diverges && (
        <p className="cost-note warn">{warningText(totals, costs.divergenceThreshold)}</p>
      )}
      {costs.sessions.length > 0 && (
        <>
          <h3 title="Each session\u2019s calls at the costs the provider reported, resumed calls counted for what they added.">
            Sessions <small>(as reported)</small>
          </h3>
          <dl className="meta-list">
            {costs.sessions.map((session) => (
              <div key={session.sessionId}>
                <dt>
                  <code title={session.sessionId}>
                    {session.providerId} · {session.sessionId.slice(-8)}
                  </code>{' '}
                  <small>
                    {String(session.calls)} call{session.calls === 1 ? '' : 's'}
                  </small>
                </dt>
                <dd>{amount(session.costUsd)}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
      {(costs.attributedCalls > 0 || costs.restartedCalls > 0) && (
        <p className="cost-note">
          {costs.attributedCalls > 0 &&
            `${String(costs.attributedCalls)} resumed call${costs.attributedCalls === 1 ? '' : 's'} reported session totals; only what each added is counted. `}
          {costs.restartedCalls > 0 &&
            `${String(costs.restartedCalls)} resumed call${costs.restartedCalls === 1 ? '' : 's'} reported totals that had started over and were counted as reported.`}
        </p>
      )}
      <p className="cost-note">{BILLING_NOTES[costs.billing]}</p>
    </details>
  );
}
