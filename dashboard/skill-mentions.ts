import type { DashboardSkill } from '../src/dashboard/types.js';

/** Pure helpers for skill mentions in a prompt: `/name` for Claude Code, `$name` for Codex. */

export const AGENT_NAMES = { codex: 'Codex', 'claude-code': 'Claude Code' } as const;
export const TRIGGERS = { 'claude-code': '/', codex: '$' } as const;
export type Trigger = (typeof TRIGGERS)[keyof typeof TRIGGERS];

const NAME = '[a-z0-9][a-z0-9-]{0,63}(?::[a-z0-9][a-z0-9-]{0,63})?';
const BEFORE = '(^|[\\s(`"\'])';
const AFTER = '(?=$|[\\s`.,!?;:)"\'])';

/** The name agents know the skill by: `plugin:name` for Claude Code plugin skills. */
export function skillId(skill: DashboardSkill): string {
  return skill.plugin ? `${skill.plugin}:${skill.name}` : skill.name;
}

export function skillKey(skill: DashboardSkill): string {
  return `${skill.agent}:${skillId(skill)}`;
}

export function mentionOf(skill: DashboardSkill): string {
  return `${TRIGGERS[skill.agent]}${skillId(skill)}`;
}

/** The sentence "Add to prompt" writes. The read-only Claude Code adapter recognizes it too. */
export function referenceOf(skill: DashboardSkill): string {
  return `Use the ${mentionOf(skill)} skill when working with ${AGENT_NAMES[skill.agent]}.`;
}

/** Installed skills the text mentions, in order of first mention. Unknown names are ignored. */
export function mentionedSkills(text: string, skills: readonly DashboardSkill[]): DashboardSkill[] {
  const byMention = new Map(skills.map((skill) => [mentionOf(skill), skill]));
  const found = new Map<string, DashboardSkill>();
  for (const match of text.matchAll(new RegExp(`${BEFORE}([/$]${NAME})${AFTER}`, 'giu'))) {
    const skill = byMention.get((match[2] ?? '').toLowerCase());
    if (skill) found.set(skillKey(skill), skill);
  }
  return [...found.values()];
}

export interface MentionToken {
  trigger: Trigger;
  query: string;
  /** Index of the trigger character. */
  start: number;
  end: number;
}

/** The `/…` or `$…` word being typed at the caret, if any. */
export function tokenAt(text: string, caret: number): MentionToken | undefined {
  const match = /(^|[\s(`"'])([/$])([a-z0-9:-]{0,64})$/iu.exec(text.slice(0, caret));
  if (!match) return undefined;
  const query = match[3] ?? '';
  return {
    trigger: match[2] as Trigger,
    query: query.toLowerCase(),
    start: caret - query.length - 1,
    end: caret,
  };
}

/** Skills for the token, best first: name prefix, then recently used, then name in the text. */
export function suggestionsFor(
  skills: readonly DashboardSkill[],
  token: MentionToken,
  options: { agentId?: string | undefined; recent?: readonly string[]; limit?: number } = {},
): DashboardSkill[] {
  const recent = options.recent ?? [];
  const rank = (skill: DashboardSkill) => {
    const id = skillId(skill);
    const prefix = id.startsWith(token.query) || skill.name.startsWith(token.query);
    const used = recent.indexOf(skillKey(skill));
    return [prefix ? 0 : 1, used === -1 ? recent.length : used] as const;
  };
  const candidates = skills.filter(
    (skill) =>
      TRIGGERS[skill.agent] === token.trigger &&
      (options.agentId === undefined || skill.agent === options.agentId),
  );
  // Names first; descriptions only when no name matches, so short queries stay focused.
  const byName = candidates.filter((skill) => skillId(skill).includes(token.query));
  return (
    byName.length
      ? byName
      : candidates.filter((skill) => skill.description.toLowerCase().includes(token.query))
  )
    .map((skill) => ({ skill, rank: rank(skill) }))
    .sort(
      (a, b) =>
        a.rank[0] - b.rank[0] ||
        a.rank[1] - b.rank[1] ||
        skillId(a.skill).localeCompare(skillId(b.skill)),
    )
    .slice(0, options.limit ?? 8)
    .map(({ skill }) => skill);
}

/** Replaces the token with the skill's mention and returns the new text and caret. */
export function insertMention(
  text: string,
  token: MentionToken,
  skill: DashboardSkill,
): { text: string; caret: number } {
  const rest = text.slice(token.end).replace(/^[a-z0-9:-]*/iu, '');
  const spacer = /^\s/u.test(rest) ? '' : ' ';
  const inserted = `${mentionOf(skill)}${spacer}`;
  return {
    text: `${text.slice(0, token.start)}${inserted}${rest}`,
    caret: token.start + inserted.length,
  };
}

/** Removes the skill's reference sentences and mentions from the text. */
export function removeMention(text: string, skill: DashboardSkill): string {
  const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const reference = referenceOf(skill);
  return text
    .split('\n')
    .filter((line) => line.trim() !== reference)
    .join('\n')
    .replace(new RegExp(`${BEFORE}${escape(mentionOf(skill))}${AFTER} ?`, 'giu'), '$1')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();
}
