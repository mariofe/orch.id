import {
  useId,
  useState,
  type ChangeEvent,
  type KeyboardEvent,
  type RefObject,
  type SyntheticEvent,
} from 'react';

import type { DashboardSkill } from '../src/dashboard/types.js';
import {
  AGENT_NAMES,
  insertMention,
  mentionedSkills,
  mentionOf,
  referenceOf,
  removeMention,
  skillId,
  skillKey,
  suggestionsFor,
  tokenAt,
  TRIGGERS,
} from './skill-mentions.js';
import { Icon, Notice, useResource } from './ui.js';

const RECENT_KEY = 'orch.id:recent-skills';

function recentSkills(): string[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(RECENT_KEY) ?? '[]');
    return Array.isArray(value) ? value.filter((item) => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

function remember(skill: DashboardSkill) {
  const key = skillKey(skill);
  try {
    localStorage.setItem(
      RECENT_KEY,
      JSON.stringify([key, ...recentSkills().filter((item) => item !== key)].slice(0, 12)),
    );
  } catch {
    // Storage may be unavailable; recent ordering is only a convenience.
  }
}

export function useProjectSkills(projectId: string | undefined) {
  return useResource<DashboardSkill[]>(
    projectId ? `/projects/${encodeURIComponent(projectId)}/skills` : null,
  );
}

/**
 * Suggests skills while typing `/` (Claude Code) or `$` (Codex) in a textarea.
 * Spread `bind` on the textarea, call `onKeyDown` first in its key handler (it returns
 * true when it used the key), and render `menu` inside a `.skill-complete` wrapper.
 */
export function useSkillAutocomplete({
  skills,
  agentId,
  value,
  onChange,
  textarea,
  placement = 'below',
}: {
  skills: readonly DashboardSkill[] | undefined;
  agentId?: string | undefined;
  value: string;
  onChange: (value: string) => void;
  textarea: RefObject<HTMLTextAreaElement | null>;
  placement?: 'above' | 'below';
}) {
  const id = useId();
  const [caret, setCaret] = useState<number | null>(null);
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState<number | null>(null);
  const token = caret === null ? undefined : tokenAt(value, caret);
  const options =
    token && skills && token.start !== dismissed
      ? suggestionsFor(skills, token, { agentId, recent: recentSkills() })
      : [];
  const open = options.length > 0;
  const current = Math.min(active, options.length - 1);

  function track(event: SyntheticEvent<HTMLTextAreaElement>) {
    const position = event.currentTarget.selectionStart;
    if (position !== caret) setActive(0);
    setCaret(position);
    if (dismissed !== null && tokenAt(event.currentTarget.value, position)?.start !== dismissed)
      setDismissed(null);
  }

  function choose(skill: DashboardSkill) {
    if (!token) return;
    const next = insertMention(value, token, skill);
    remember(skill);
    onChange(next.text);
    setCaret(next.caret);
    requestAnimationFrame(() => {
      textarea.current?.focus();
      textarea.current?.setSelectionRange(next.caret, next.caret);
    });
  }

  function onKeyDown(event: KeyboardEvent<HTMLTextAreaElement>): boolean {
    if (!open || event.nativeEvent.isComposing) return false;
    const chosen = options[current];
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const step = event.key === 'ArrowDown' ? 1 : -1;
      setActive((current + step + options.length) % options.length);
    } else if ((event.key === 'Enter' || event.key === 'Tab') && !event.shiftKey && chosen) {
      choose(chosen);
    } else if (event.key === 'Escape') {
      setDismissed(token?.start ?? null);
    } else return false;
    event.preventDefault();
    event.stopPropagation();
    return true;
  }

  const option = (index: number) => `${id}-option-${String(index)}`;
  const menu = open ? (
    <ul
      id={`${id}-list`}
      role="listbox"
      aria-label="Skill suggestions"
      className={`skill-suggestions ${placement}`}
    >
      {options.map((skill, index) => (
        <li
          key={skillKey(skill)}
          id={option(index)}
          role="option"
          aria-selected={index === current}
          onMouseDown={(event) => {
            // Keep the textarea focused and its caret where it was.
            event.preventDefault();
            choose(skill);
          }}
          onMouseEnter={() => {
            setActive(index);
          }}
        >
          <strong>{mentionOf(skill)}</strong>
          <small>
            {AGENT_NAMES[skill.agent]} · {skill.source}
            {skill.description && ` · ${skill.description}`}
          </small>
        </li>
      ))}
    </ul>
  ) : null;

  return {
    onKeyDown,
    menu,
    bind: {
      role: 'combobox',
      'aria-autocomplete': 'list' as const,
      'aria-expanded': open,
      'aria-controls': open ? `${id}-list` : undefined,
      'aria-activedescendant': open ? option(current) : undefined,
      onSelect: track,
      onClick: track,
      onBlur: () => {
        setCaret(null);
      },
      onChange: (event: ChangeEvent<HTMLTextAreaElement>) => {
        onChange(event.target.value);
        track(event);
      },
    },
  };
}

function typingHint(agentId: string | undefined): string {
  if (agentId === 'claude-code' || agentId === 'codex')
    return `Type ${TRIGGERS[agentId]} in the prompt to add a ${AGENT_NAMES[agentId]} skill.`;
  return 'Type / for a Claude Code skill or $ for a Codex skill. Each agent uses only its own skills.';
}

/**
 * The skills a prompt mentions, as removable chips, and a browser to add more.
 */
export function PromptSkills({
  skills: result,
  agentId,
  requirements,
  onChange,
  limit,
  hasProject = true,
}: {
  skills: { data?: DashboardSkill[]; error?: string } | undefined;
  agentId?: string | undefined;
  requirements: string;
  onChange: (value: string) => void;
  limit: number;
  hasProject?: boolean;
}) {
  const [browsing, setBrowsing] = useState(false);
  const [query, setQuery] = useState('');
  const available = result?.data;
  const mentioned = available ? mentionedSkills(requirements, available) : [];
  const search = query.trim().toLowerCase();
  const recent = browsing ? recentSkills() : [];
  const order = (skill: DashboardSkill) => {
    const used = recent.indexOf(skillKey(skill));
    return used === -1 ? recent.length : used;
  };
  const listed = available
    ?.filter((skill) =>
      `${skillId(skill)} ${skill.description} ${AGENT_NAMES[skill.agent]}`
        .toLowerCase()
        .includes(search),
    )
    .sort(
      (a, b) =>
        Number(b.agent === agentId) - Number(a.agent === agentId) ||
        order(a) - order(b) ||
        skillId(a).localeCompare(skillId(b)),
    );
  return (
    <div className="prompt-skills">
      <div className="skill-bar">
        <span className="skill-bar-label">
          <Icon name="layers" size={15} /> Skills
        </span>
        {mentioned.map((skill) => {
          const other = agentId !== undefined && skill.agent !== agentId;
          return (
            <span
              key={skillKey(skill)}
              className={`skill-chip${other ? ' warn' : ''}`}
              title={
                other
                  ? `Installed for ${AGENT_NAMES[skill.agent]}, so the selected agent can't use it.`
                  : skill.description || `${AGENT_NAMES[skill.agent]} skill`
              }
            >
              {other && <Icon name="alert" size={13} />}
              {mentionOf(skill)}
              <button
                type="button"
                aria-label={`Remove ${skillId(skill)}`}
                onClick={() => {
                  onChange(removeMention(requirements, skill));
                }}
              >
                <Icon name="x" size={12} />
              </button>
            </span>
          );
        })}
        <button
          type="button"
          className="button skill-browse"
          aria-expanded={browsing}
          disabled={!hasProject}
          onClick={() => {
            setBrowsing(!browsing);
          }}
        >
          <Icon name={browsing ? 'x' : 'search'} size={14} />
          {browsing
            ? 'Close'
            : `Browse${available?.length ? ` ${String(available.length)}` : ''} skills`}
        </button>
        {!mentioned.length && (
          <small className="muted">
            {hasProject ? typingHint(agentId) : 'Choose a project to see its skills.'}
          </small>
        )}
      </div>
      {result?.error && <Notice>{result.error}</Notice>}
      {browsing && (
        <div className="skill-browser">
          {!result && <p role="status">Loading skills…</p>}
          {available?.length === 0 && (
            <p className="muted">
              No local skills found for this project. Claude Code reads them from ~/.claude/skills
              and .claude/skills, Codex from ~/.agents/skills, ~/.codex/skills and .agents/skills.
            </p>
          )}
          {!!available?.length && (
            <>
              <input
                type="search"
                aria-label="Filter available skills"
                placeholder="Filter by skill, description or agent"
                value={query}
                autoFocus
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
              {listed?.length === 0 && <p className="muted">No skills match your search.</p>}
              <ul className="plain-list skill-list">
                {listed?.map((skill) => {
                  const instruction = referenceOf(skill);
                  const added = mentioned.some((item) => skillKey(item) === skillKey(skill));
                  const next = [requirements.trimEnd(), instruction].filter(Boolean).join('\n\n');
                  const tooLong = next.length > limit;
                  const compatible = agentId === undefined || skill.agent === agentId;
                  return (
                    <li key={skillKey(skill)}>
                      <div>
                        <strong>{skillId(skill)}</strong>
                        <small className="muted">
                          {AGENT_NAMES[skill.agent]} · {skill.source}
                        </small>
                        {skill.description && <p>{skill.description}</p>}
                      </div>
                      {compatible ? (
                        <button
                          type="button"
                          className="button"
                          aria-label={
                            added
                              ? `${skill.name} added`
                              : `Add ${skill.name} for ${AGENT_NAMES[skill.agent]}`
                          }
                          disabled={added || tooLong}
                          title={tooLong ? 'The prompt is at its character limit' : undefined}
                          onClick={() => {
                            remember(skill);
                            onChange(next);
                          }}
                        >
                          {added ? 'Added' : 'Add to prompt'}
                        </button>
                      ) : (
                        <small className="muted">Select {AGENT_NAMES[skill.agent]} to add</small>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </div>
  );
}
