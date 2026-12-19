import { CATEGORY_PRECEDENCE, TASK_CATEGORIES, type TaskCategory } from './categories.js';

/** A deterministic classification rule. Scores add up per category. */
export interface ClassificationRule {
  readonly id: string;
  readonly category: TaskCategory;
  readonly keywords?: readonly string[];
  readonly pattern?: string;
  readonly weight: number;
  readonly minWords?: number;
  readonly maxWords?: number;
  readonly source: 'builtin' | 'config' | 'project';
}

const rule = (
  id: string,
  category: TaskCategory,
  weight: number,
  extra: Omit<ClassificationRule, 'id' | 'category' | 'weight' | 'source'>,
): ClassificationRule => ({ id, category, weight, source: 'builtin', ...extra });

/**
 * Built-in rules: keywords per category, plus request-size signals. They
 * describe the work, never which provider is better at it.
 */
export const BUILTIN_RULES: readonly ClassificationRule[] = [
  rule('review-keywords', 'code-review', 3, {
    keywords: ['review', 'code review', 'look over', 'audit', 'critique', 'second opinion'],
  }),
  rule('architecture-keywords', 'architecture', 3, {
    keywords: [
      'architecture',
      'architectural',
      'design doc',
      'system design',
      'high-level design',
      'proposal',
      'rfc',
      'adr',
      'trade-off',
      'trade-offs',
      'tradeoffs',
    ],
  }),
  rule('test-keywords', 'test-generation', 3, {
    keywords: [
      'write tests',
      'add tests',
      'unit tests',
      'unit test',
      'integration tests',
      'e2e tests',
      'test coverage',
      'test cases',
      'tests for',
      'increase coverage',
      'missing tests',
    ],
  }),
  rule('bug-keywords', 'bug-fix', 2, {
    keywords: [
      'fix',
      'fixes',
      'bug',
      'bugs',
      'crash',
      'crashes',
      'exception',
      'regression',
      'broken',
      'fails',
      'failing',
      'error',
      'incorrect',
      'wrong',
      "doesn't work",
      'does not work',
      'not working',
    ],
  }),
  rule('ui-keywords', 'ui', 2, {
    keywords: [
      'ui',
      'ux',
      'css',
      'style',
      'styling',
      'layout',
      'component',
      'button',
      'modal',
      'dialog',
      'page',
      'screen',
      'frontend',
      'front-end',
      'responsive',
      'dark mode',
      'accessibility',
      'a11y',
      'react',
      'vue',
      'svelte',
      'tailwind',
      'html',
      'animation',
    ],
  }),
  rule('feature-keywords', 'complex-feature', 1, {
    keywords: [
      'implement',
      'feature',
      'add support',
      'support for',
      'integrate',
      'integration',
      'migrate',
      'migration',
      'refactor',
      'redesign',
      'end-to-end',
      'api',
      'endpoint',
      'database',
      'schema',
      'authentication',
    ],
  }),
  rule('long-request', 'complex-feature', 2, { minWords: 60 }),
  rule('itemized-request', 'complex-feature', 2, {
    // Three or more list items.
    pattern:
      '(?:^|\\n)\\s*(?:[-*]|\\d+[.)])\\s.*\\n\\s*(?:[-*]|\\d+[.)])\\s.*\\n\\s*(?:[-*]|\\d+[.)])\\s',
  }),
  rule('simple-keywords', 'simple-change', 2, {
    keywords: [
      'rename',
      'typo',
      'bump',
      'wording',
      'reword',
      'comment',
      'comments',
      'docstring',
      'small',
      'tiny',
      'trivial',
      'one-line',
      'one line',
      'constant',
    ],
  }),
  rule('short-request', 'simple-change', 1, { maxWords: 12 }),
];

export interface RuleMatch {
  readonly ruleId: string;
  readonly source: ClassificationRule['source'];
  readonly category: TaskCategory;
  /** What matched: keywords, `pattern`, or the word-count condition. */
  readonly matched: readonly string[];
  readonly score: number;
}

export interface RuleClassification {
  /** Best-scoring allowed category; null when nothing matched. */
  readonly category: TaskCategory | null;
  /** (best − second best) / best, in [0, 1]; 0 when nothing matched. */
  readonly confidence: number;
  readonly ambiguous: boolean;
  readonly scores: Readonly<Partial<Record<TaskCategory, number>>>;
  readonly matches: readonly RuleMatch[];
  readonly words: number;
  /** Set when the top score was tied and precedence decided. */
  readonly tieBrokenAmong?: readonly TaskCategory[];
}

export function countWords(text: string): number {
  return text.split(/\s+/).filter((w) => /[\p{L}\p{N}]/u.test(w)).length;
}

// Only direct, unqualified instructions count. A request to implement a
// read-only feature or to leave a particular file alone can still need edits.
const READ_ONLY_DIRECTIVES = [
  /^(?:do not|don['’]?t) implement(?: anything| any changes)?$/iu,
  /^(?:do not|don['’]?t) (?:edit|modify|change|touch|write) (?:any |the )?(?:code|files|project files|anything|repository|repo)$/iu,
  /^(?:do not|don['’]?t) make (?:any )?(?:code )?changes(?: to (?:the )?(?:code|files|project))?$/iu,
  /^no (?:code changes|file edits|edits|implementation)$/iu,
  /^leave (?:the )?(?:code|files|project files|repository|repo) (?:untouched|unchanged)$/iu,
  /^(?:read[- ]only(?: (?:analysis|assessment|review))?|(?:analysis|advice) only)$/iu,
  /\bwithout (?:implementing anything|making (?:any )?(?:code )?changes|(?:editing|modifying|changing) (?:any |the )?(?:code|files|project files))$/iu,
];

/** Detect explicit limits on what the task may change before scoring its topic. */
export function requestsReadOnly(text: string): boolean {
  const prose = text.replace(/(`{3}|~{3})[\s\S]*?(?:\1|$)/gu, '');
  return prose.split(/[\n.!?;,:()]/u).some((clause) => {
    const directive = clause
      .trim()
      .replace(/\s+/gu, ' ')
      .replace(/^(?:(?:[-*+]|#{1,6}) )?(?:please )?/iu, '')
      .replace(/ (?:yet\b|for now\b|just\b).*$/iu, '');
    return READ_ONLY_DIRECTIVES.some((pattern) => pattern.test(directive));
  });
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function keywordMatches(text: string, keyword: string): boolean {
  // Word boundaries that also work for keywords starting or ending in punctuation.
  return new RegExp(`(?<![\\p{L}\\p{N}_])${escape(keyword)}(?![\\p{L}\\p{N}_])`, 'iu').test(text);
}

/**
 * Scores the request with the rules, considering only `allowed` categories.
 * Pure and deterministic: the same text and rules always give the same answer.
 */
export function classifyByRules(
  text: string,
  rules: readonly ClassificationRule[],
  options: { allowed: readonly TaskCategory[]; ambiguityThreshold: number },
): RuleClassification {
  const words = countWords(text);
  const allowed = new Set(options.allowed);
  const scores: Partial<Record<TaskCategory, number>> = {};
  const matches: RuleMatch[] = [];

  for (const r of rules) {
    if (!allowed.has(r.category)) continue;
    if (r.minWords !== undefined && words < r.minWords) continue;
    if (r.maxWords !== undefined && words > r.maxWords) continue;
    const matched: string[] = [];
    let score = 0;
    if (r.keywords) {
      for (const keyword of r.keywords) {
        if (keywordMatches(text, keyword)) {
          matched.push(keyword);
          score += r.weight;
        }
      }
      if (matched.length === 0) continue;
    }
    if (r.pattern !== undefined) {
      if (!new RegExp(r.pattern, 'i').test(text)) continue;
      matched.push('pattern');
      if (!r.keywords) score += r.weight;
    }
    if (!r.keywords && r.pattern === undefined) {
      matched.push(
        r.minWords !== undefined
          ? `≥ ${String(r.minWords)} words`
          : `≤ ${String(r.maxWords)} words`,
      );
      score += r.weight;
    }
    scores[r.category] = (scores[r.category] ?? 0) + score;
    matches.push({ ruleId: r.id, source: r.source, category: r.category, matched, score });
  }

  const ranked = TASK_CATEGORIES.filter((c) => (scores[c] ?? 0) > 0).sort(
    (a, b) =>
      (scores[b] ?? 0) - (scores[a] ?? 0) ||
      CATEGORY_PRECEDENCE.indexOf(a) - CATEGORY_PRECEDENCE.indexOf(b),
  );
  const best = ranked[0];
  if (best === undefined) {
    return { category: null, confidence: 0, ambiguous: true, scores, matches, words };
  }
  const top = scores[best] ?? 0;
  const second = ranked[1] === undefined ? 0 : (scores[ranked[1]] ?? 0);
  const confidence = Math.round(((top - second) / top) * 100) / 100;
  const tied = ranked.filter((c) => scores[c] === top);
  return {
    category: best,
    confidence,
    ambiguous: confidence < options.ambiguityThreshold,
    scores,
    matches,
    words,
    ...(tied.length > 1 && { tieBrokenAmong: tied }),
  };
}
