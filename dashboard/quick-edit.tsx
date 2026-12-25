import { useEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from 'react';

import type {
  ModelSettings,
  Overview,
  Project,
  QuickEditConversation,
  QuickEditTurn,
} from '../src/dashboard/types.js';
import { CheckoutBranch } from './checkout.js';
import { PromptSkills, useProjectSkills, useSkillAutocomplete } from './skills.js';
import { api, Empty, Icon, messageOf, Notice, useResource } from './ui.js';

const STATUS_TEXT: Record<QuickEditTurn['status'], string> = {
  running: 'running',
  succeeded: 'done',
  failed: 'failed',
  'timed-out': 'timed out',
  canceled: 'canceled',
};

/**
 * A terminal-style prompt for small edits: each request is one agent call in the
 * project's own checkout, on the branch that's checked out. No task, no new branch,
 * no commit; follow-ups continue the agent's session.
 */
export function QuickEditPage({
  projects: allProjects,
  project: scoped,
  select,
  overview,
  models,
  revision,
  addProject,
}: {
  projects: readonly Project[];
  project: Project | undefined;
  select: (id: string) => void;
  overview: Overview | undefined;
  models: ModelSettings | undefined;
  revision: number;
  addProject: () => void;
}) {
  // Not orch.id's own checkout: an edit there would change the running dashboard.
  const projects = allProjects.filter(({ harness }) => harness !== true);
  const project = scoped && scoped.harness !== true ? scoped : projects[0];
  const providers = overview?.providers ?? [];
  const [providerId, setProviderId] = useState('');
  const [model, setModel] = useState('');
  const [effort, setEffort] = useState('');
  const [conversationId, setConversationId] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState<string>();
  const [sending, setSending] = useState(false);
  const [local, setLocal] = useState(0);
  const screen = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const agent = providers.find(({ id }) => id === providerId) ?? providers[0];
  const settings = models?.providers.find(({ id }) => id === agent?.id);
  const conversation = useResource<QuickEditConversation>(
    conversationId ? `/edits/${conversationId}` : null,
    revision + local,
  );
  const data = conversation?.data;
  const skills = useProjectSkills(project?.id);
  const complete = useSkillAutocomplete({
    skills: skills?.data,
    agentId: agent?.id,
    value: prompt,
    onChange: setPrompt,
    textarea: input,
    placement: 'above',
  });
  const running = data?.running === true || sending;
  const lines = data?.turns.reduce((count, turn) => count + turn.logs.length + 1, 0) ?? 0;

  useEffect(() => {
    screen.current?.scrollTo({ top: screen.current.scrollHeight });
  }, [lines, data?.running]);

  useEffect(() => {
    if (conversation?.error) setConversationId(undefined);
  }, [conversation?.error]);

  function reset() {
    setConversationId(undefined);
    setError(undefined);
    input.current?.focus();
  }

  async function send(event?: SyntheticEvent) {
    event?.preventDefault();
    const text = prompt.trim();
    if (!project || !agent || !text || running) return;
    setSending(true);
    setError(undefined);
    try {
      const started = await api<QuickEditConversation>('/edits', 'POST', {
        projectId: project.id,
        providerId: agent.id,
        model: model === '' ? null : model,
        effort: effort === '' ? null : effort,
        prompt: text,
        ...(conversationId && { conversationId }),
      });
      setConversationId(started.id);
      setPrompt('');
      setLocal((value) => value + 1);
    } catch (failure) {
      setError(messageOf(failure));
    } finally {
      setSending(false);
    }
  }

  function keys(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (complete.onKeyDown(event)) return;
    if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
      void send(event);
    }
  }

  if (!projects.length)
    return (
      <Empty icon="terminal" title="Add a project first">
        <p>Quick edits run in one of your projects, not in orch.id itself.</p>
        <button type="button" className="button primary" onClick={addProject}>
          <Icon name="plus" size={16} /> Add project
        </button>
      </Empty>
    );

  const configured = settings?.model ?? null;
  const guide = overview?.effortGuide;
  const modelOption = settings?.options.find((o) => o.value === (model || configured));
  const accepted = modelOption?.efforts ?? agent?.efforts ?? [];
  const effortLevels = guide?.levels.filter((l) => accepted.includes(l.value)) ?? [];
  const configuredEffort = settings?.effort ?? modelOption?.defaultEffort ?? null;
  const chosenLevel = guide?.levels.find((l) => l.value === effort);
  const suggested = guide?.levels.find((l) => l.value === guide.quickEdit);
  const effortTitle = chosenLevel
    ? chosenLevel.hint
    : `Suggested for quick edits: ${suggested?.label ?? 'Low'}. ${suggested?.hint ?? ''} Raise it for a tricky change.`;
  return (
    <section className="card quick-edit">
      <header className="quick-edit-bar">
        <label>
          <span>Project</span>
          <select
            value={project?.id ?? ''}
            onChange={(event) => {
              select(event.target.value);
              reset();
            }}
          >
            {projects.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Agent</span>
          <select
            value={agent?.id ?? ''}
            onChange={(event) => {
              setProviderId(event.target.value);
              setModel('');
              setEffort('');
              reset();
            }}
          >
            {providers.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>Model</span>
          <select
            value={model}
            onChange={(event) => {
              setModel(event.target.value);
              reset();
            }}
          >
            <option value="">Default ({configured ?? 'CLI default'})</option>
            {settings?.options
              .filter((option) => option.value !== configured)
              .map((option) => (
                <option key={option.value} value={option.value}>
                  {option.label === option.value
                    ? option.value
                    : `${option.label} (${option.value})`}
                </option>
              ))}
          </select>
        </label>
        {guide && (
          <label title={effortTitle}>
            <span>Reasoning</span>
            <select
              value={effortLevels.some((l) => l.value === effort) ? effort : ''}
              disabled={effortLevels.length === 0}
              onChange={(event) => {
                // Per request: a follow-up may think harder without a new conversation.
                setEffort(event.target.value);
              }}
            >
              <option value="">Default ({configuredEffort ?? 'CLI default'})</option>
              {effortLevels.map((level) => (
                <option key={level.value} value={level.value}>
                  {level.label}
                  {level.value === guide.quickEdit ? ' (recommended)' : ''}
                </option>
              ))}
            </select>
          </label>
        )}
        {project && <CheckoutBranch projectId={project.id} revision={revision} label="On" />}
        <button
          type="button"
          className="button"
          disabled={!conversationId || running}
          onClick={reset}
          title="Forget the agent's session and start over"
        >
          <Icon name="plus" size={15} /> New conversation
        </button>
      </header>
      <div className="terminal quick-edit-screen" role="log" aria-label="Quick edit" ref={screen}>
        {!data?.turns.length && (
          <div className="empty-log">
            Type a small change below. {agent?.name ?? 'The agent'} edits the files in{' '}
            {project?.root ?? 'your project'} on the branch you have checked out. Nothing is
            committed, so you see the changes in your IDE.
          </div>
        )}
        {data?.turns.map((turn) => (
          <Turn key={turn.id} turn={turn} />
        ))}
      </div>
      {error && <Notice>{error}</Notice>}
      {project && agent && (
        <PromptSkills
          skills={skills}
          agentId={agent.id}
          requirements={prompt}
          onChange={setPrompt}
          limit={60_000}
        />
      )}
      <form className="quick-edit-input" onSubmit={(event) => void send(event)}>
        <span className="prompt-sign" aria-hidden="true">
          ›
        </span>
        <span className="skill-complete">
          <textarea
            ref={input}
            value={prompt}
            rows={Math.min(6, Math.max(1, prompt.split('\n').length))}
            placeholder={
              data?.continues
                ? 'Follow up… (Enter to send, Shift+Enter for a new line, / or $ for a skill)'
                : 'Describe the edit… (Enter to send, Shift+Enter for a new line, / or $ for a skill)'
            }
            aria-label="Edit request"
            spellCheck={false}
            disabled={!agent}
            {...complete.bind}
            onKeyDown={keys}
          />
          {complete.menu}
        </span>
        {data?.running ? (
          <button
            type="button"
            className="button"
            onClick={() => {
              void api(`/edits/${data.id}/cancel`, 'POST').catch((failure: unknown) => {
                setError(messageOf(failure));
              });
            }}
          >
            <Icon name="stop" size={15} /> Stop
          </button>
        ) : (
          <button
            type="submit"
            className="button primary"
            disabled={!prompt.trim() || running || !agent}
          >
            <Icon name="play" size={15} /> Run
          </button>
        )}
      </form>
    </section>
  );
}

function Turn({ turn }: { turn: QuickEditTurn }) {
  const streamed = turn.logs.some((line) => line.level === 'output');
  return (
    <div className={`quick-edit-turn ${turn.status}`}>
      <div className="quick-edit-prompt">
        <span aria-hidden="true">›</span>
        <pre>{turn.prompt}</pre>
      </div>
      {turn.logs.map((line) => (
        <pre key={line.id} className={`quick-edit-line ${line.level}`}>
          {line.text}
        </pre>
      ))}
      {!streamed && turn.output && <pre className="quick-edit-line output">{turn.output}</pre>}
      {turn.error && <pre className="quick-edit-line warn">{turn.error}</pre>}
      {turn.changes && turn.changes.length > 0 && (
        <ul className="quick-edit-changes" aria-label="Changed files">
          {turn.changes.map((change) => (
            <li key={change.path}>
              <span>{change.status}</span> {change.previousPath && `${change.previousPath} → `}
              {change.path}
            </li>
          ))}
        </ul>
      )}
      <div className="quick-edit-status">
        {turn.status === 'running' ? (
          <>working{turn.branch ? ` on ${turn.branch}` : ''}…</>
        ) : (
          <>
            {STATUS_TEXT[turn.status]}
            {turn.branch && ` · ${turn.branch}`}
            {turn.changes &&
              ` · ${turn.changes.length === 0 ? 'no files changed' : `${String(turn.changes.length)} file${turn.changes.length === 1 ? '' : 's'} changed, not committed`}`}
            {turn.durationMs !== null && ` · ${(turn.durationMs / 1000).toFixed(1)} s`}
            {turn.costUsd !== null && ` · $${turn.costUsd.toFixed(4)}`}
          </>
        )}
      </div>
    </div>
  );
}
