import { describe, expect, it } from 'vitest';

import {
  insertMention,
  mentionedSkills,
  referenceOf,
  removeMention,
  suggestionsFor,
  tokenAt,
} from '../../dashboard/skill-mentions.js';
import type { DashboardSkill } from '../../src/dashboard/types.js';

const skill = (
  name: string,
  agent: DashboardSkill['agent'],
  extra: Partial<DashboardSkill> = {},
): DashboardSkill => ({ name, agent, description: '', source: 'personal', ...extra });

const design = skill('frontend-design', 'claude-code', { description: 'Distinctive UI' });
const codexDesign = skill('frontend-design', 'codex');
const critique = skill('critique', 'claude-code', { plugin: 'layout', source: 'plugin' });
const review = skill('review', 'codex', { description: 'Review changes' });
const all = [design, codexDesign, critique, review];

describe('skill mentions', () => {
  it('finds installed skills by trigger, ignoring paths and unknown names', () => {
    const text = `Fix src/app and /tmp/x with /frontend-design, then $review.\n${referenceOf(critique)}`;
    expect(mentionedSkills(text, all)).toEqual([design, review, critique]);
    expect(mentionedSkills('$frontend-design /unknown', all)).toEqual([codexDesign]);
  });

  it('reads the token at the caret only after whitespace or the start', () => {
    expect(tokenAt('use /fro', 8)).toEqual({ trigger: '/', query: 'fro', start: 4, end: 8 });
    expect(tokenAt('$', 1)).toMatchObject({ trigger: '$', query: '' });
    expect(tokenAt('src/fro', 7)).toBeUndefined();
    expect(tokenAt('/fro bar', 8)).toBeUndefined();
  });

  it('suggests skills for the trigger and agent, prefix and recent first', () => {
    const token = tokenAt('/', 1);
    if (!token) throw new Error('no token');
    expect(suggestionsFor(all, token)).toEqual([design, critique]);
    expect(suggestionsFor(all, token, { recent: ['claude-code:layout:critique'] })).toEqual([
      critique,
      design,
    ]);
    expect(suggestionsFor(all, token, { agentId: 'codex' })).toEqual([]);
    const dollar = tokenAt('try $rev', 8);
    if (!dollar) throw new Error('no token');
    expect(suggestionsFor(all, dollar)).toEqual([review]);
    const byDescription = tokenAt('/distinct', 9);
    if (!byDescription) throw new Error('no token');
    expect(suggestionsFor(all, byDescription)).toEqual([design]);
  });

  it('inserts a mention in place of the token and removes it again', () => {
    const token = tokenAt('Polish it /fro then ship', 14);
    if (!token) throw new Error('no token');
    const inserted = insertMention('Polish it /fro then ship', token, design);
    expect(inserted).toEqual({ text: 'Polish it /frontend-design then ship', caret: 26 });
    const plugin = tokenAt('/lay', 4);
    if (!plugin) throw new Error('no token');
    expect(insertMention('/lay', plugin, critique).text).toBe('/layout:critique ');
    expect(removeMention(inserted.text, design)).toBe('Polish it then ship');
    expect(removeMention(`Task.\n\n${referenceOf(review)}`, review)).toBe('Task.');
  });
});
