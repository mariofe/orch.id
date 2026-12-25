import { useState } from 'react';

import type { DashboardSkill } from '../src/dashboard/types.js';
import { Icon, Notice, useResource } from './ui.js';

const agentNames = { codex: 'Codex', 'claude-code': 'Claude Code' } as const;

function identifier(skill: DashboardSkill): string {
  return skill.plugin ? `${skill.plugin}:${skill.name}` : skill.name;
}

function reference(skill: DashboardSkill): string {
  const command = skill.agent === 'codex' ? `$${skill.name}` : `/${identifier(skill)}`;
  return `Use the ${command} skill when working with ${agentNames[skill.agent]}.`;
}

export function PromptSkills({
  projectId,
  agentId,
  requirements,
  onChange,
  limit,
}: {
  projectId: string;
  agentId?: string | undefined;
  requirements: string;
  onChange: (value: string) => void;
  limit: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const [query, setQuery] = useState('');
  const result = useResource<DashboardSkill[]>(
    expanded && projectId ? `/projects/${encodeURIComponent(projectId)}/skills` : null,
  );
  const search = query.trim().toLowerCase();
  const available = result?.data;
  const skills = available
    ?.filter((skill) =>
      `${identifier(skill)} ${skill.description} ${agentNames[skill.agent]}`
        .toLowerCase()
        .includes(search),
    )
    .sort((a, b) => Number(b.agent === agentId) - Number(a.agent === agentId));
  return (
    <details
      className="advanced"
      onToggle={(event) => {
        setExpanded(event.currentTarget.open);
      }}
    >
      <summary>
        <Icon name="search" size={16} /> Available skills
      </summary>
      {expanded && (
        <div className="advanced-body prompt-skills">
          {!projectId && <p className="muted">Choose a project to see its skills.</p>}
          {projectId && !result && <p role="status">Loading skills…</p>}
          {result?.error && <Notice>{result.error}</Notice>}
          {available?.length === 0 && (
            <p className="muted">No local skills found for this project.</p>
          )}
          {!!available?.length && (
            <>
              <input
                type="search"
                aria-label="Filter available skills"
                placeholder="Filter by skill or agent"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
              />
              {skills?.length === 0 && <p className="muted">No skills match your search.</p>}
              <ul className="plain-list skill-list">
                {skills?.map((skill) => {
                  const instruction = reference(skill);
                  const added = requirements.split('\n').includes(instruction);
                  const next = [requirements.trimEnd(), instruction].filter(Boolean).join('\n\n');
                  const tooLong = next.length > limit;
                  const compatible = agentId === undefined || skill.agent === agentId;
                  return (
                    <li key={`${skill.agent}:${identifier(skill)}`}>
                      <div>
                        <strong>{identifier(skill)}</strong>
                        <small className="muted">
                          {agentNames[skill.agent]} · {skill.source}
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
                              : `Add ${skill.name} for ${agentNames[skill.agent]}`
                          }
                          disabled={added || tooLong}
                          title={tooLong ? 'The prompt is at its character limit' : undefined}
                          onClick={() => {
                            onChange(next);
                          }}
                        >
                          {added ? 'Added' : 'Add to prompt'}
                        </button>
                      ) : (
                        <small className="muted">Select {agentNames[skill.agent]} to add</small>
                      )}
                    </li>
                  );
                })}
              </ul>
            </>
          )}
        </div>
      )}
    </details>
  );
}
