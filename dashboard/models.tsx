import { useState, type SyntheticEvent } from 'react';

import type { ModelSettings, Overview, WorkflowKind } from '../src/dashboard/types.js';
import { commonEfforts, EffortChoice } from './effort.js';
import { api, messageOf, Notice } from './ui.js';

const OTHER = '\u0000other';

type PhaseScope = 'defaults' | WorkflowKind;
type PhaseRole = Overview['roles'][WorkflowKind][number];

/** Per-workflow, per-phase agent, model and effort defaults, edited in place. */
export function PhaseDefaults({
  settings,
  roles,
  onSaved,
}: {
  settings: ModelSettings;
  roles: Overview['roles'];
  onSaved: () => void;
}) {
  const [scope, setScope] = useState<PhaseScope>('defaults');
  const [bulkSave, setBulkSave] = useState<{
    before: ModelSettings;
    after: ModelSettings;
    revision: number;
  }>();
  const phaseSettings = bulkSave?.before === settings ? bulkSave.after : settings;
  const [selected, setSelected] = useState<PhaseRole>('implementer');
  const scopes = Object.keys(roles) as WorkflowKind[];
  const phases = scope === 'defaults' ? [...new Set(Object.values(roles).flat())] : roles[scope];
  const role = phases.includes(selected) ? selected : phases[0];
  return (
    <div className="form">
      <AllPhaseAgents
        providers={settings.providers}
        onSaved={(saved) => {
          setScope('defaults');
          setBulkSave((previous) => ({
            before: settings,
            after: saved,
            revision: (previous?.revision ?? 0) + 1,
          }));
          onSaved();
        }}
      />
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
          key={`${scope}:${role}:${bulkSave?.revision ?? 0}`}
          settings={phaseSettings}
          scope={scope}
          role={role}
          onSaved={onSaved}
        />
      )}
    </div>
  );
}

function AllPhaseAgents({
  providers,
  onSaved,
}: {
  providers: ModelSettings['providers'];
  onSaved: (settings: ModelSettings) => void;
}) {
  const [agent, setAgent] = useState('');
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState('');
  const [error, setError] = useState<string>();

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    setSaving(true);
    setError(undefined);
    setStatus('');
    try {
      onSaved(await api<ModelSettings>('/models/phases/agents', 'PUT', { agent }));
      setStatus(
        `All workflow phases now default to ${providers.find((provider) => provider.id === agent)?.name ?? agent}.`,
      );
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="form" onSubmit={(event) => void submit(event)}>
      <label>
        Change all to
        <select
          value={agent}
          disabled={saving}
          onChange={(event) => {
            setAgent(event.target.value);
          }}
        >
          <option value="">Choose an agent</option>
          {providers.map((provider) => (
            <option key={provider.id} value={provider.id}>
              {provider.name}
            </option>
          ))}
        </select>
      </label>
      <small className="muted">
        Applies to every workflow phase and clears phase-specific model and effort settings in this
        file.
      </small>
      {error && <Notice>{error}</Notice>}
      <div className="form-actions">
        <button type="submit" className="button" disabled={saving || !agent}>
          {saving ? 'Saving…' : 'Change all agents'}
        </button>
        {status && <span role="status">{status}</span>}
      </div>
    </form>
  );
}

function PhaseDefaultForm({
  settings,
  scope,
  role,
  onSaved,
}: {
  settings: ModelSettings;
  scope: PhaseScope;
  role: PhaseRole;
  onSaved: () => void;
}) {
  const saved = settings.phaseDefaults[scope];
  const [agent, setAgent] = useState(saved?.agents?.[role] ?? '');
  const [model, setModel] = useState(saved?.models?.[role] ?? '');
  const [effort, setEffort] = useState<string>(saved?.efforts?.[role] ?? '');
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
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
    setDone(false);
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
      setDone(true);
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
      {error && <Notice>{error}</Notice>}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save phase default'}
        </button>
        {done && <span role="status">Saved.</span>}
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

/** Shows the config file in the system file manager. */
export function RevealConfigButton() {
  const [error, setError] = useState<string>();
  return (
    <>
      <button
        type="button"
        className="text-button link"
        onClick={() => {
          setError(undefined);
          void api('/models/reveal', 'POST').catch((cause: unknown) => {
            setError(messageOf(cause));
          });
        }}
      >
        Show in file manager
      </button>
      {error && <span className="negative"> {error}</span>}
    </>
  );
}

/** Each agent's default model and effort; saved to the config file and used at once. */
export function ModelForm({ settings, onSaved }: { settings: ModelSettings; onSaved: () => void }) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(settings.providers.map((p) => [p.id, p.model ?? ''])),
  );
  const [efforts, setEfforts] = useState<Record<string, string>>(() =>
    Object.fromEntries(settings.providers.map((p) => [p.id, p.effort ?? ''])),
  );
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();
  const submit = async (event: SyntheticEvent) => {
    event.preventDefault();
    setSaving(true);
    setDone(false);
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
      setDone(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  };
  return (
    <form className="form model-editor" onSubmit={(event) => void submit(event)}>
      {settings.providers.map((p) => (
        <div key={p.id} className="model-field">
          <span>{p.name}</span>
          <ModelChoice
            provider={p}
            value={values[p.id] ?? ''}
            autoFocus={false}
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
      {error && <Notice>{error}</Notice>}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save models'}
        </button>
        {done && <span role="status">Saved.</span>}
      </div>
    </form>
  );
}

/** One line while models are not set or the config changed; the fix lives in Settings. */
export function ModelWarning({ settings }: { settings: ModelSettings | undefined }) {
  if (!settings) return null;
  const { warnings, error, restartNeeded } = settings;
  if (warnings.length === 0 && error === null && !restartNeeded) return null;
  const text =
    error !== null
      ? `The config file can't be used: ${error}`
      : warnings.length > 0
        ? 'No agent models set, so each CLI uses its own default, often the most expensive one.'
        : 'Models changed since the dashboard started. Restart it to use them for new tasks here.';
  return (
    <p className="line-notice" role={error !== null ? 'alert' : 'status'}>
      {text} {(error !== null || warnings.length > 0) && <a href="#/settings">Set models</a>}
    </p>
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
