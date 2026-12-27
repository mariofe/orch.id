import type { ModelSettings, Overview } from '../src/dashboard/types.js';
import { CommandRules } from './commands.js';
import { EffortLegend } from './effort.js';
import { ModelForm, PhaseDefaults, RevealConfigButton } from './models.js';
import { ProviderCommands } from './provider-commands.js';
import { ThemeControl } from './theme.js';

/** Everything configured once: models, phase defaults, agents' sign-in, appearance. */
export function SettingsPage({
  overview,
  models,
  onChanged,
}: {
  overview: Overview | undefined;
  models: ModelSettings | undefined;
  onChanged: () => void;
}) {
  return (
    <div className="settings">
      <header className="page-heading">
        <h1>Settings</h1>
      </header>
      {models && (
        <p className="settings-file">
          Saved in <code>{models.configFile}</code> <RevealConfigButton />
        </p>
      )}

      <section className="setting" aria-labelledby="settings-models">
        <div className="setting-intro">
          <h2 id="settings-models">Models</h2>
          <p>
            The model and reasoning effort each agent uses unless a phase or a task says otherwise.
            Empty means the CLI&apos;s own default.
          </p>
        </div>
        {models ? (
          <ModelForm key={models.configFile} settings={models} onSaved={onChanged} />
        ) : (
          <p className="muted">Loading…</p>
        )}
      </section>

      <section className="setting" aria-labelledby="settings-commands">
        <div className="setting-intro">
          <h2 id="settings-commands">Commands</h2>
          <p>
            Commands Claude Code may run while it edits, so it can test its own work. Off until you
            pick them. They run your project&apos;s own scripts, which an agent can change, so allow
            them only for repositories you trust.
          </p>
          <p>
            Reviews and architecture runs stay read-only. Codex already runs commands inside its
            sandbox, without network. Validation still runs separately after each round.
          </p>
        </div>
        {models ? (
          <CommandRules commands={models.commands} onSaved={onChanged} />
        ) : (
          <p className="muted">Loading…</p>
        )}
      </section>

      <section className="setting" aria-labelledby="settings-phases">
        <div className="setting-intro">
          <h2 id="settings-phases">Phase defaults</h2>
          <p>
            Pick a different agent, model or effort for one phase, such as the reviewer. Project
            settings and single tasks can still override it.
          </p>
        </div>
        {models && overview ? (
          <PhaseDefaults settings={models} roles={overview.roles} onSaved={onChanged} />
        ) : (
          <p className="muted">Loading…</p>
        )}
      </section>

      {models && (
        <section className="setting" aria-labelledby="settings-effort">
          <div className="setting-intro">
            <h2 id="settings-effort">Reasoning effort</h2>
            <p>Higher effort thinks longer and spends more tokens on every call.</p>
          </div>
          <EffortLegend
            guide={models.effortGuide}
            efforts={[...new Set(models.providers.flatMap((p) => p.efforts))]}
            open
          />
        </section>
      )}

      <section className="setting" aria-labelledby="settings-agents">
        <div className="setting-intro">
          <h2 id="settings-agents">Agents</h2>
          <p>The installed CLIs, whether you are signed in, and your account limits.</p>
        </div>
        <div>
          <ProviderCommands providers={overview?.providers ?? []} />
        </div>
      </section>

      <section className="setting" aria-labelledby="settings-appearance">
        <div className="setting-intro">
          <h2 id="settings-appearance">Appearance</h2>
          <p>Stored in this browser.</p>
        </div>
        <div>
          <ThemeControl />
        </div>
      </section>
    </div>
  );
}
