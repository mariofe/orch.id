import { useState, type SyntheticEvent } from 'react';

import type { ModelSettings } from '../src/dashboard/types.js';
import { api, messageOf, Notice } from './ui.js';

type Commands = ModelSettings['commands'];

function split(commands: Commands) {
  const chosen = new Set(
    commands.presets
      .filter((preset) => preset.rules.every((rule) => commands.rules.includes(rule)))
      .map((preset) => preset.id),
  );
  const covered = new Set(
    commands.presets.filter((p) => chosen.has(p.id)).flatMap((preset) => preset.rules),
  );
  return { chosen, other: commands.rules.filter((rule) => !covered.has(rule)).join('\n') };
}

/** Which shell commands write-mode Claude Code may run; nothing until the person picks. */
export function CommandRules({ commands, onSaved }: { commands: Commands; onSaved: () => void }) {
  const initial = split(commands);
  const [chosen, setChosen] = useState(initial.chosen);
  const [other, setOther] = useState(initial.other);
  const [saving, setSaving] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string>();

  async function submit(event: SyntheticEvent) {
    event.preventDefault();
    const rules = [
      ...commands.presets.filter((p) => chosen.has(p.id)).flatMap((preset) => preset.rules),
      ...other.split('\n').map((line) => line.trim()),
    ].filter(Boolean);
    setSaving(true);
    setDone(false);
    setError(undefined);
    try {
      await api('/models/commands', 'PUT', { rules });
      onSaved();
      setDone(true);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setSaving(false);
    }
  }

  return (
    <form className="form command-rules" onSubmit={(event) => void submit(event)}>
      <fieldset>
        <legend className="sr-only">Commands</legend>
        {commands.presets.map((preset) => (
          <label key={preset.id} className="check-row">
            <input
              type="checkbox"
              checked={chosen.has(preset.id)}
              onChange={(event) => {
                const next = new Set(chosen);
                if (event.target.checked) next.add(preset.id);
                else next.delete(preset.id);
                setChosen(next);
                setDone(false);
              }}
            />
            <span>
              <code>{preset.label}</code>
              <small>{preset.hint}</small>
            </span>
          </label>
        ))}
      </fieldset>
      <label>
        Other commands <small>One rule per line, for example Bash(make test)</small>
        <textarea
          value={other}
          rows={3}
          spellCheck={false}
          placeholder="Bash(make test)"
          onChange={(event) => {
            setOther(event.target.value);
            setDone(false);
          }}
        />
      </label>
      {error && <Notice>{error}</Notice>}
      <div className="form-actions">
        <button type="submit" className="button primary" disabled={saving}>
          {saving ? 'Saving…' : 'Save commands'}
        </button>
        {done && <span role="status">Saved. New agent calls use them.</span>}
      </div>
    </form>
  );
}
