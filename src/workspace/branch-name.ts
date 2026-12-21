import { createHash } from 'node:crypto';

/** A branch type such as `feature` or `bugfix`: lowercase letters, digits and dashes. */
export const BRANCH_TYPE_PATTERN = /^[a-z][a-z0-9-]{0,19}$/;

const MAX_WORDS = 3;
const MAX_WORD_LENGTH = 16;

/** Words that say nothing about the change; skipped in branch descriptions. */
const FILLER = new Set([
  'a',
  'an',
  'the',
  'and',
  'or',
  'of',
  'to',
  'in',
  'on',
  'for',
  'with',
  'by',
  'at',
  'from',
  'into',
  'is',
  'are',
  'be',
  'it',
  'its',
  'this',
  'that',
  'these',
  'those',
  'my',
  'our',
  'your',
  'we',
  'i',
  'me',
  'you',
  'please',
  'should',
  'must',
  'can',
  'could',
  'would',
  'will',
  'so',
  'when',
  'if',
  'then',
  'also',
  'just',
  'some',
  'all',
  'any',
  'make',
  'sure',
  'want',
  'need',
  'let',
  'lets',
]);

/** Two or three words from a description, lowercase and joined by dashes. Never empty. */
export function branchSlug(description: string | undefined): string {
  const words = (description ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word !== '' && !FILLER.has(word))
    .slice(0, MAX_WORDS)
    .map((word) => word.slice(0, MAX_WORD_LENGTH));
  return words.length > 0 ? words.join('-') : 'changes';
}

/** Seven hex characters derived from the task id: stable for the task, distinct across tasks. */
export function branchHash(taskId: string): string {
  return createHash('sha256').update(taskId).digest('hex').slice(0, 7);
}

/**
 * The branch of a task: `<type>/<two or three words>-<hash>`, e.g.
 * `feature/retry-button-dashboard-3f9a2c1`. Built from data only; no agent is asked.
 */
export function taskBranchName(options: {
  readonly type: string;
  readonly description?: string | undefined;
  readonly taskId: string;
}): string {
  return `${options.type}/${branchSlug(options.description)}-${branchHash(options.taskId)}`;
}
