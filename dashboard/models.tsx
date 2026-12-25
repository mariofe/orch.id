import { useState, type SyntheticEvent } from 'react';

import type { ModelSettings, Overview, WorkflowKind } from '../src/dashboard/types.js';
import { commonEfforts, EffortChoice, EffortLegend } from './effort.js';
import { api, Dialog, Icon, messageOf, Notice } from './ui.js';

const OTHER = '\u0000other';

type PhaseScope = 'defaults' | WorkflowKind;
type PhaseRole = Overview['roles'][WorkflowKind][number];

function PhaseDefaults({
  settings,
  roles,
  onClose,
  onSaved,
}: {
  settings: ModelSettings;
  roles: Overview['roles'];
  onClose: () => void;
  onSaved: () => void;
}) {
  const [scope, setScope] = useState<PhaseScope>('defaults');
  const [selected, setSelected] = useState<PhaseRole>('implementer');
  const scopes = Object.keys(roles) as WorkflowKind[];
  const phases = scope === 'defaults' ? [...new Set(Object.values(roles).flat())] : roles[scope];
  const role = phases.includes(selected) ? selected : phases[0];
  return (
    <Dialog title="Phase defaults" onClose={onClose}>
      <div className="form">
        <p>
          Set an agent and model for a phase. Project settings and individual task choices can
          override these defaults.
        </p>
        <div className="form-row">
          <label>
            Workflow
            <select
              value={scope}
              onChange={(event) => {
                setScope(event.target.value as PhaseScope);
              }}
            >
              <option value="defaults">All workflows</option>
              {scopes.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </label>
          <label>
            Phase
            <select
              value={role}
              onChange={(event) => {
                setSelected(event.target.value as PhaseRole);
              }}
            >
              {phases.map((phase) => (
                <option key={phase} value={phase}>
                  {phase}
                </option>
              ))}
            </select>
          </label>
        </div>
        {role && (
          <PhaseDefaultForm
            key={`${scope}:${role}`}
            settings={settings}
            scope={scope}
            role={role}
            onClose={onClose}
            onSaved={onSaved}
          />
        )}
      </div>
    </Dialog>
  );
}

function PhaseDefaultForm({
  settings,
  scope,
  role,
  onClose,
  onSaved,
}: {
  settings: ModelSettings;
  scope: PhaseScope;
  role: PhaseRole;
  onClose: () => void;
  onSaved: () => void;
}) {
  const saved = settings.phaseDefaults[scope];
  const [agent, setAgent] = useState(saved?.agents?.[role] ?? '');
  const [model, setModel] = useState(saved?.models?.[role] ?? '');
  const [effort, setEffort] = useState<string>(saved?.efforts?.[role] ?? '');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const providerId =
    agent || (scope !== 'defaults' ? settings.phaseDefaults.defaults?.agents?.[role] : undefined);
  const provider = settings.providers.find((p) => p.id === providerId);
  const choices = provider?.options ?? [];
  const efforts =
    choices.find((o) => o.value === model.trim())?.efforts ??
    provider?.efforts ??
    commonEfforts(settings.providers.map((p) => p.efforts));
  const guide = settings.effortGuide;
  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      await api('/models/phases', 'PUT', {
        scope,
        role,
        agent: agent || null,
        model: model.trim() || null,
        effort: effort || null,
      });
      onSaved();
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }
  return (
    <form className="form" onSubmit={(event) => void submit(event)}>
      <div className="form-row">
        <label>
          Default agent
          <select
            value={agent}
            onChange={(event) => {
              setAgent(event.target.value);
              setModel('');
            }}
          >
            <option value="">Inherit agent</option>
            {settings.providers.map((provider) => (
              <option key={provider.id} value={provider.id}>
                {provider.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Default model
          <input
            value={model}
            placeholder="Inherit model"
            list="phase-model-options"
            maxLength={200}
            onChange={(event) => {
              setModel(event.target.value);
            }}
          />
          <datalist id="phase-model-options">
            {choices.map((option) => (
              <option key={option.value} value={option.value}>
                {option.label}
              </option>
            ))}
          </datalist>
        </label>
      </div>
      <label>
        Reasoning effort
        <EffortChoice
          guide={guide}
          efforts={efforts}
          value={effort}
          onChange={setEffort}
          recommended={guide.recommended[role]}
          reason={guide.reasons[role]}
          defaultLabel="Inherit effort"
          label={`${role} reasoning effort`}
        />
      </label>
      <p className="model-editor-file">
        Saved in <code>{settings.configFile}</code>
      </p>
      {error && <Notice>{error}</Notice>}
      <div className="dialog-actions">
        <button type="button" className="button" onClick={onClose}>
          Cancel
        </button>
        <button type="submit" className="button primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save default'}
        </button>
      </div>
    </form>
  );
}

/** A dropdown of the provider's models, the CLI default, and "Other…" for any name. */
function ModelChoice({
  provider,
  value,
  onChange,
  autoFocus,
}: {
  provider: ModelSettings['providers'][number];
  value: string;
  onChange: (value: string) => void;
  autoFocus: boolean;
}) {
  const listed = value === '' || provider.options.some((o) => o.value === value);
  const [custom, setCustom] = useState(!listed);
  const chosen = provider.options.find((o) => o.value === value);
  return (
    <div className="model-choice">
      <select
        aria-label={`${provider.name} model`}
        value={custom ? OTHER : value}
        {...(autoFocus && { 'data-initial-focus': true })}
        onChange={(event) => {
          if (event.target.value === OTHER) {
            setCustom(true);
            return;
          }
          setCustom(false);
          onChange(event.target.value);
        }}
      >
        <option value="">CLI default (often the most expensive)</option>
        {provider.options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label === o.value ? o.value : `${o.label} (${o.value})`}
          </option>
        ))}
        <option value={OTHER}>Other…</option>
      </select>
      {custom && (
        <input
          aria-label={`${provider.name} model name`}
          value={value}
          placeholder="Model name"
          autoComplete="off"
          spellCheck={false}
          autoFocus
          onChange={(event) => {
            onChange(event.target.value);
          }}
        />
      )}
      {!custom && chosen?.description && <small>{chosen.description}</small>}
      {provider.options.length === 0 && (
        <small>No model list available for {provider.name}; choose Other… to type a name.</small>
      )}
    </div>
  );
}

/** A provider's default effort: the levels its chosen model accepts, and that model's own default. */
function ProviderEffort({
  settings,
  provider,
  model,
  value,
  onChange,
}: {
  settings: ModelSettings;
  provider: ModelSettings['providers'][number];
  model: string;
  value: string;
  onChange: (value: string) => void;
}) {
  const option = provider.options.find((o) => o.value === model);
  const modelDefault = settings.effortGuide.levels.find((l) => l.value === option?.defaultEffort);
  return (
    <EffortChoice
      guide={settings.effortGuide}
      efforts={option?.efforts ?? provider.efforts}
      value={value}
      onChange={onChange}
      recommended="medium"
      reason="A good default; phases that decide more (plans, reviews, designs) can go higher."
      defaultLabel={
        modelDefault ? `Model default (${modelDefault.label})` : 'CLI default (its config)'
      }
      label={`${provider.name} reasoning effort`}
    />
  );
}

/** Shows the config file in the system file manager. Icon only. */
export function RevealConfigButton({ settings }: { settings: ModelSettings }) {
  const [error, setError] = useState<string>();
  const label = error ?? `Show ${settings.configFile} in the file manager`;
  return (
    <button
      type="button"
      className={`icon-button tiny${error ? ' warn' : ''}`}
      title={label}
      aria-label={label}
      onClick={() => {
        setError(undefined);
        void api('/models/reveal', 'POST').catch((cause: unknown) => {
          setError(messageOf(cause));
        });
      }}
    >
      <Icon name="folder" size={14} />
    </button>
  );
}

/** Edits each provider's default model; saved to the config file and used at once. */
export function ModelEditor({
  settings,
  onClose,
  onSaved,
}: {
  settings: ModelSettings;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(settings.providers.map((p) => [p.id, p.model ?? ''])),
  );
  const [efforts, setEfforts] = useState<Record<string, string>>(() =>
    Object.fromEntries(settings.providers.map((p) => [p.id, p.effort ?? ''])),
  );
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    try {
      for (const p of settings.providers) {
        const next = (values[p.id] ?? '').trim();
        if (next === (p.model ?? '')) continue;
        await api(`/models/${encodeURIComponent(p.id)}`, 'PUT', {
          model: next === '' ? null : next,
        });
      }
      for (const p of settings.providers) {
        const next = efforts[p.id] ?? '';
        if (next === (p.effort ?? '')) continue;
        await api(`/models/${encodeURIComponent(p.id)}/effort`, 'PUT', {
          effort: next === '' ? null : next,
        });
      }
      onSaved();
      onClose();
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <Dialog title="Default models" onClose={onClose}>
      <form className="form model-editor" onSubmit={(event) => void submit(event)}>
        <p className="model-editor-file">
          Saved in <code>{settings.configFile}</code> <RevealConfigButton settings={settings} />
        </p>
        {settings.providers.map((p, index) => (
          <div key={p.id} className="model-field">
            <span>{p.name}</span>
            <ModelChoice
              provider={p}
              value={values[p.id] ?? ''}
              autoFocus={index === 0}
              onChange={(value) => {
                setValues((current) => ({ ...current, [p.id]: value }));
              }}
            />
            <span className="model-field-label">Reasoning</span>
            <ProviderEffort
              settings={settings}
              provider={p}
              model={(values[p.id] ?? '').trim()}
              value={efforts[p.id] ?? ''}
              onChange={(value) => {
                setEfforts((current) => ({ ...current, [p.id]: value }));
              }}
            />
          </div>
        ))}
        <EffortLegend
          guide={settings.effortGuide}
          efforts={[...new Set(settings.providers.flatMap((p) => p.efforts))]}
        />
        <p>
          Used for tasks started from now on, here and in the CLI. Leave a field empty to use the
          CLI&apos;s own default. A model or effort chosen for a phase or a single task still wins.
        </p>
        {error && <Notice>{error}</Notice>}
        <div className="dialog-actions">
          <button type="button" className="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="button primary" disabled={saving}>
            <Icon name="check" size={15} /> {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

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

/** Each agent's model, always visible in the top bar; click to change them. */
export function ModelPills({
  settings,
  roles,
  onChanged,
}: {
  settings: ModelSettings | undefined;
  roles: Overview['roles'] | undefined;
  onChanged: () => void;
}) {
  const [editing, setEditing] = useState(false);
  const [editingPhases, setEditingPhases] = useState(false);
  if (!settings) return null;
  return (
    <div className="model-pills" aria-label="Agent models">
      {settings.providers.map((p) => {
        const missing = p.model === null;
        const title = `${
          missing
            ? `${p.name} has no model set in ${settings.configFile}: it uses its CLI's default model.`
            : `${p.name} uses ${p.model}${p.effort ? ` at ${p.effort} reasoning effort` : ''} (set in ${settings.configFile}).`
        } Click to change.`;
        return (
          <button
            type="button"
            key={p.id}
            className={`model-pill${missing ? ' warn' : ''}`}
            title={title}
            aria-label={title}
            onClick={() => {
              setEditing(true);
            }}
          >
            <Icon name={missing ? 'alert' : 'zap'} size={13} />
            <span className="model-provider">{p.name}</span>
            <code>
              {p.model ?? 'CLI default'}
              {p.effort && ` · ${p.effort}`}
            </code>
          </button>
        );
      })}
      <RevealConfigButton settings={settings} />
      {roles && (
        <button
          type="button"
          className="button"
          onClick={() => {
            setEditingPhases(true);
          }}
        >
          <Icon name="settings" size={14} /> Phase defaults
        </button>
      )}
      {editingPhases && roles && (
        <PhaseDefaults
          settings={settings}
          roles={roles}
          onClose={() => {
            setEditingPhases(false);
          }}
          onSaved={onChanged}
        />
      )}
      {editing && (
        <ModelEditor
          settings={settings}
          onSaved={onChanged}
          onClose={() => {
            setEditing(false);
          }}
        />
      )}
    </div>
  );
}

/** A warning banner while models are not configured, or a restart is needed. */
export function ModelWarning({
  settings,
  onChanged,
}: {
  settings: ModelSettings | undefined;
  onChanged: () => void;
}) {
  const [copied, setCopied] = useState(false);
  const [editing, setEditing] = useState(false);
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
              Choose them here, or save something like this as <code>{settings.configFile}</code>:
            </p>
            <pre>{example}</pre>
            <button
              type="button"
              className="button primary"
              onClick={() => {
                setEditing(true);
              }}
            >
              <Icon name="edit" size={15} /> Choose models
            </button>{' '}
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
            {editing && (
              <ModelEditor
                settings={settings}
                onSaved={onChanged}
                onClose={() => {
                  setEditing(false);
                }}
              />
            )}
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
          {p.effort && <> at {p.effort}</>}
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
