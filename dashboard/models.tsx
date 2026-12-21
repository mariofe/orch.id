import { useState } from 'react';

import type { ModelSettings } from '../src/dashboard/types.js';
import { Icon } from './ui.js';

/** A starting point that keeps token use down; the person edits it to taste. */
function exampleConfig(settings: ModelSettings): string {
  const suggestions: Record<string, string> = {
    'claude-code': 'sonnet',
    codex: 'gpt-6.2-sol',
  };
  const providers = Object.fromEntries(
    settings.providers.map((p) => [p.id, { model: p.model ?? suggestions[p.id] ?? 'model-name' }]),
  );
  return JSON.stringify({ providers }, null, 2);
}

/** Each agent's model, always visible in the top bar. */
export function ModelPills({ settings }: { settings: ModelSettings | undefined }) {
  if (!settings) return null;
  return (
    <div className="model-pills" aria-label="Agent models">
      {settings.providers.map((p) => {
        const missing = p.model === null;
        const title = missing
          ? `${p.name} has no model set in ${settings.configFile}: it uses its CLI's default model.`
          : `${p.name} uses ${p.model} (set in ${settings.configFile}).`;
        return (
          <span
            key={p.id}
            className={`model-pill${missing ? ' warn' : ''}`}
            title={title}
            aria-label={title}
          >
            <Icon name={missing ? 'alert' : 'zap'} size={13} />
            <span className="model-provider">{p.name}</span>
            <code>{p.model ?? 'CLI default'}</code>
          </span>
        );
      })}
    </div>
  );
}

/** A warning banner while models are not configured, or a restart is needed. */
export function ModelWarning({ settings }: { settings: ModelSettings | undefined }) {
  const [copied, setCopied] = useState(false);
  if (!settings) return null;
  const { warnings, error, restartNeeded } = settings;
  if (warnings.length === 0 && error === null && !restartNeeded) return null;
  const example = exampleConfig(settings);
  if (warnings.length === 0 && error === null) {
    return (
      <div className="notice warning" role="status">
        <Icon name="refresh" />
        <div>
          <strong>Restart the dashboard to use the new models.</strong> {settings.configFile}{' '}
          changed since it started; tasks started here still use the old ones. The CLI uses the new
          ones right away.
        </div>
      </div>
    );
  }
  return (
    <div className="notice warning model-warning" role="alert">
      <Icon name="alert" />
      <div>
        <strong>
          {error === null
            ? 'Agent models are not configured: this can use up tokens fast.'
            : `Your config file can't be used: ${error}`}
        </strong>
        <ul>
          {warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
        {error === null && (
          <>
            <p>
              Save something like this as <code>{settings.configFile}</code>, then restart the
              dashboard:
            </p>
            <pre>{example}</pre>
            <button
              type="button"
              className="button"
              onClick={() => {
                void navigator.clipboard.writeText(example).then(
                  () => {
                    setCopied(true);
                  },
                  () => undefined,
                );
              }}
            >
              <Icon name="copy" size={15} /> {copied ? 'Copied' : 'Copy'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}

/** The configured models, shown where a task's agents and models are chosen. */
export function ModelSummary({ settings }: { settings: ModelSettings | undefined }) {
  if (!settings) return null;
  return (
    <p className="model-summary">
      Configured in <code>{settings.configFile}</code>:{' '}
      {settings.providers.map((p, index) => (
        <span key={p.id}>
          {index > 0 && ' · '}
          {p.name}{' '}
          <code className={p.model === null ? 'warn' : ''}>{p.model ?? 'CLI default'}</code>
        </span>
      ))}
      {settings.roleModels.map((r) => (
        <span key={`${r.scope}:${r.role}`}>
          {' · '}
          {r.role} ({r.scope}) <code>{r.model}</code>
        </span>
      ))}
    </p>
  );
}
