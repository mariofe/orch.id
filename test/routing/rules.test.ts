import { describe, expect, it } from 'vitest';

import { TASK_CATEGORIES, type TaskCategory } from '../../src/routing/categories.js';
import { RoutingConfigSchema, ProjectRoutingSchema } from '../../src/routing/config.js';
import {
  BUILTIN_RULES,
  classifyByRules,
  countWords,
  type ClassificationRule,
} from '../../src/routing/rules.js';

const all: { allowed: readonly TaskCategory[]; ambiguityThreshold: number } = {
  allowed: TASK_CATEGORIES,
  ambiguityThreshold: 0.3,
};
const classify = (
  text: string,
  options = all,
  rules: readonly ClassificationRule[] = BUILTIN_RULES,
) => classifyByRules(text, rules, options);

describe('classifyByRules', () => {
  it.each<[string, TaskCategory]>([
    ['Rename the --verbose flag to --debug', 'simple-change'],
    ['Fix the typo in the README', 'simple-change'],
    ['The checkout crashes with an exception when the cart is empty', 'bug-fix'],
    ['Make the settings page responsive and fix the modal layout on small screens', 'ui'],
    [
      'Implement SSO: integrate the identity provider API, migrate the user schema, add the login endpoint and the database migration',
      'complex-feature',
    ],
    [
      'Write a design doc comparing architecture trade-offs for splitting billing out',
      'architecture',
    ],
    ['Review the changes on this branch for security problems', 'code-review'],
    ['Add unit tests for the CSV parser and increase coverage of edge cases', 'test-generation'],
  ])('%s → %s', (text, category) => {
    expect(classify(text).category).toBe(category);
  });

  it('explains every match with the rule and what matched', () => {
    const result = classify('Fix the crash in the login form');
    expect(result.scores).toEqual({ 'bug-fix': 4, 'simple-change': 1 });
    expect(result.matches).toEqual([
      {
        ruleId: 'bug-keywords',
        source: 'builtin',
        category: 'bug-fix',
        matched: ['fix', 'crash'],
        score: 4,
      },
      {
        ruleId: 'short-request',
        source: 'builtin',
        category: 'simple-change',
        matched: ['≤ 12 words'],
        score: 1,
      },
    ]);
    expect(result.confidence).toBe(0.75);
    expect(result.ambiguous).toBe(false);
  });

  it('matches whole words and phrases only, case-insensitively', () => {
    expect(classify('Update the prefix handling').scores['bug-fix']).toBeUndefined();
    expect(classify('FIX it').scores['bug-fix']).toBe(2);
    expect(classify("The upload doesn't work").matches[0]?.matched).toEqual(["doesn't work"]);
  });

  it('only scores allowed categories', () => {
    const result = classify('Fix the button layout', {
      allowed: ['bug-fix', 'test-generation'],
      ambiguityThreshold: 0.3,
    });
    expect(Object.keys(result.scores)).toEqual(['bug-fix']);
    expect(result.category).toBe('bug-fix');
  });

  it('flags ambiguity, and breaks ties by precedence (more checking first)', () => {
    const tie = classify('Fix the button', all);
    // bug-fix 2 vs ui 2 (+ simple-change 1): a tie.
    expect(tie.ambiguous).toBe(true);
    expect(tie.confidence).toBe(0);
    expect(tie.category).toBe('ui');
    expect(tie.tieBrokenAmong).toEqual(['ui', 'bug-fix']);
    const nothing = classify(
      'Please handle the thing we discussed in the meeting yesterday afternoon at length',
      all,
    );
    expect(nothing).toMatchObject({ category: null, ambiguous: true, confidence: 0 });
  });

  it('counts list items and long requests as complexity', () => {
    const list = 'Do these:\n- one\n- two\n- three';
    expect(classify(list).matches.map((m) => m.ruleId)).toContain('itemized-request');
    const long = Array.from({ length: 70 }, () => 'word').join(' ');
    expect(classify(long).category).toBe('complex-feature');
    expect(countWords('  a  b-c 3 — ! ')).toBe(3);
  });

  it('applies configured rules, including patterns and word limits', () => {
    const rules: ClassificationRule[] = [
      ...BUILTIN_RULES,
      { id: 'ticket', category: 'bug-fix', pattern: 'BUG-\\d+', weight: 5, source: 'config' },
      {
        id: 'storybook',
        category: 'ui',
        keywords: ['storybook'],
        weight: 3,
        maxWords: 20,
        source: 'project',
      },
    ];
    expect(classify('Handle BUG-1234 please', all, rules)).toMatchObject({ category: 'bug-fix' });
    expect(
      classify('Add a storybook entry for Avatar', all, rules).matches.find(
        (m) => m.ruleId === 'storybook',
      ),
    ).toMatchObject({
      source: 'project',
      score: 3,
    });
    const long = `storybook ${Array.from({ length: 25 }, () => 'word').join(' ')}`;
    expect(
      classify(long, all, rules).matches.find((m) => m.ruleId === 'storybook'),
    ).toBeUndefined();
  });

  it('is deterministic', () => {
    const text = 'Refactor the API client and fix the retry bug';
    expect(classify(text)).toEqual(classify(text));
  });
});

describe('routing config', () => {
  it('has provider-neutral defaults', () => {
    const config = RoutingConfigSchema.parse({});
    expect(config).toMatchObject({
      defaultCategory: 'complex-feature',
      builtinRules: true,
      fallbacks: {},
      categories: {},
      classifier: { enabled: false },
      rateLimit: { fallback: true, cooldownMs: 900000 },
      budget: {},
      limits: {},
    });
    expect(JSON.stringify(BUILTIN_RULES)).not.toMatch(/codex|claude/i);
  });

  it('rejects invalid rules and unsafe fallback codes', () => {
    expect(RoutingConfigSchema.safeParse({ rules: [{ id: 'x', category: 'ui' }] }).success).toBe(
      false,
    );
    expect(
      RoutingConfigSchema.safeParse({ rules: [{ id: 'x', category: 'ui', pattern: '(' }] }).success,
    ).toBe(false);
    expect(RoutingConfigSchema.safeParse({ rateLimit: { fallbackOn: ['TIMEOUT'] } }).success).toBe(
      false,
    );
    expect(
      RoutingConfigSchema.safeParse({ categories: { 'bug-fix': { workflow: 'deploy' } } }).success,
    ).toBe(false);
  });

  it('keeps repositories to safe keys: no regex rules, no workflow remapping, no limits or classifier', () => {
    for (const bad of [
      { rules: [{ id: 'x', category: 'ui', pattern: 'a+' }] },
      { categories: { 'bug-fix': { workflow: 'quick' } } },
      { limits: { maxCostUsd: 1000 } },
      { classifier: { enabled: true } },
      { fallbacks: { default: ['./evil'] } },
    ]) {
      expect(ProjectRoutingSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
    expect(
      ProjectRoutingSchema.safeParse({
        rules: [{ id: 'x', category: 'ui', keywords: ['storybook'] }],
        categories: { ui: { agents: { reviewer: 'codex' }, budget: { maxCostUsd: 2 } } },
        fallbacks: { default: ['claude-code'] },
        budget: { maxAgentAttempts: 10 },
      }).success,
    ).toBe(true);
  });
});
