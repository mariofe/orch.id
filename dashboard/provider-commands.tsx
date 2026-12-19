import { useState } from 'react';

import type { ProviderUsageWindow } from '../src/core/agent/provider.js';
import type { Overview } from '../src/dashboard/types.js';
import { api, messageOf, Notice, number, shortDate, Status, useResource } from './ui.js';

type Provider = Overview['providers'][number];
type Command = 'status' | 'usage';

export function ProviderCommands({ providers }: { providers: readonly Provider[] }) {
  const response = useResource<Provider[]>('/providers');
  return (
    <section className="card content-card">
      <h2>Provider commands</h2>
      {response?.error && <Notice>{response.error}</Notice>}
      <ul className="plain-list provider-status-list">
        {(response?.data ?? providers).map((provider) => (
          <ProviderRow key={provider.id} provider={provider} />
        ))}
      </ul>
    </section>
  );
}

function ProviderRow({ provider }: { provider: Provider }) {
  const [latest, setLatest] = useState<Provider>();
  const [windows, setWindows] = useState<readonly ProviderUsageWindow[]>();
  const [pending, setPending] = useState<Command>();
  const [error, setError] = useState('');
  const health = (latest ?? provider).health;
  const status =
    health?.installed === false
      ? 'not-installed'
      : health?.authenticated === undefined
        ? 'status-unavailable'
        : health.authenticated
          ? 'signed-in'
          : 'sign-in-required';

  async function run(command: Command) {
    setPending(command);
    setError('');
    const path = `/providers/${encodeURIComponent(provider.id)}/${command}`;
    try {
      if (command === 'status') setLatest(await api<Provider>(path));
      else setWindows(await api<ProviderUsageWindow[]>(path, 'POST'));
    } catch (problem) {
      if (command === 'usage') setWindows(undefined);
      setError(messageOf(problem));
    } finally {
      setPending(undefined);
    }
  }

  return (
    <li>
      <div className="split">
        <div>
          <strong>{provider.name}</strong>
          {health?.version && <small>Version {health.version}</small>}
        </div>
        {health && <Status value={status} />}
      </div>
      {health?.problems.map((problem) => (
        <small key={problem}>{problem}</small>
      ))}
      <div className="action-group provider-command-buttons">
        {(['status', 'usage'] as const).map((command) => (
          <button
            type="button"
            className="button"
            key={command}
            disabled={pending !== undefined}
            aria-label={`Run /${command} for ${provider.name}`}
            onClick={() => {
              void run(command);
            }}
          >
            <code>/{command}</code>
            {pending === command && <span>Loading…</span>}
          </button>
        ))}
      </div>
      <div aria-live="polite">
        {error && <Notice>{error}</Notice>}
        {latest && !health && <small>Provider status unavailable.</small>}
        {windows?.length ? (
          <div className="provider-usage">
            <h3>Account usage limits</h3>
            {windows.map((window, index) => {
              const label = windowLabel(window.windowMinutes);
              const reset =
                window.resetLabel ??
                (window.resetsAt === null
                  ? null
                  : shortDate(new Date(window.resetsAt * 1000).toISOString()));
              const bucket = ['codex', 'claude-code'].includes(window.bucket)
                ? ''
                : `${window.bucket} · `;
              return (
                <div className="quota-window" key={`${window.bucket}-${index}`}>
                  <div className="split">
                    <span>
                      {bucket}
                      {label}
                    </span>
                    <strong>{number.format(window.remainingPercent)}% left</strong>
                  </div>
                  <meter
                    min={0}
                    max={100}
                    value={window.remainingPercent}
                    low={15}
                    optimum={100}
                    aria-label={`${bucket}${label} remaining percentage`}
                  />
                  {reset && <small>Resets {reset}</small>}
                </div>
              );
            })}
          </div>
        ) : (
          windows && <small>This provider returned no account usage windows.</small>
        )}
      </div>
    </li>
  );
}

function windowLabel(minutes: number | null): string {
  if (minutes === null) return 'Usage window';
  if (minutes % 1440 === 0) return `${minutes / 1440}-day window`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour window`;
  return `${minutes}-minute window`;
}
