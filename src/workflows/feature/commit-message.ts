import { stripVTControlCharacters } from 'node:util';

import { redactSecrets } from '../../core/redact.js';
import type { CorrectionRequest } from './schemas.js';

interface CommitMessageInput {
  readonly title?: string | undefined;
  readonly requirements: string;
  readonly correctionSource?: CorrectionRequest['source'] | undefined;
}

const SUBJECT_MAX = 50;
const segmenter = new Intl.Segmenter();

/** A single short subject. Detailed reports are retained in the task output. */
export function commitMessage({
  title,
  requirements,
  correctionSource,
}: CommitMessageInput): string {
  if (correctionSource === 'review') return 'Fix review findings';
  if (correctionSource === 'validation') return 'Fix failing checks';

  const line = requirements.trim().split('\n')[0] ?? '';
  const sentence = /^(.+?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  const taskTitle = title?.trim() ?? '';
  const topic =
    redactSecrets(stripVTControlCharacters(taskTitle === '' ? sentence : taskTitle))
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/[.]$/, '') || 'Task changes';
  const characters = Array.from(segmenter.segment(topic), ({ segment }) => segment);
  return characters.length > SUBJECT_MAX
    ? `${characters
        .slice(0, SUBJECT_MAX - 1)
        .join('')
        .trimEnd()}…`
    : topic;
}
