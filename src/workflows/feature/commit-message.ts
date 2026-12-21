import { redactSecrets } from '../../core/redact.js';
import type { CorrectionRequest, ImplementationPlan } from './schemas.js';

export interface CommitMessageInput {
  readonly taskId: string;
  readonly title?: string | undefined;
  readonly requirements: string;
  /** 1 for the implementation, 2 for the correction. */
  readonly round: number;
  readonly plan?: ImplementationPlan | undefined;
  /** The implementing (or correcting) agent's own account of its changes. */
  readonly report?: string | undefined;
  readonly correction?: CorrectionRequest | undefined;
  readonly files: readonly {
    readonly path: string;
    readonly status: string;
    readonly additions: number | null;
    readonly deletions: number | null;
  }[];
}

const SUBJECT_MAX = 72;
const REPORT_MAX = 1500;
const MAX_FILES = 30;

const STATUS_LETTER: Record<string, string> = {
  added: 'A',
  untracked: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  copied: 'C',
  'type-changed': 'T',
};

/**
 * A descriptive commit message for a task round, built deterministically
 * from validated workflow data (no extra agent call): a subject from the task,
 * then the plan summary, the agent's account of what it changed, what a
 * correction addressed, and the changed files.
 *
 * The agent's report is untrusted text: it is redacted, stripped of control
 * characters and capped, and it only ever becomes one argv element.
 */
export function commitMessage(input: CommitMessageInput): string {
  const topic = oneLine(input.title ?? firstSentence(input.requirements));
  const subject =
    input.round > 1 && input.correction
      ? `Fix ${input.correction.source === 'review' ? 'review findings' : 'failing checks'}: ${topic}`
      : topic;

  const sections: string[] = [];
  if (input.round === 1 && input.plan) sections.push(wrap(clean(input.plan.summary, 600)));
  if (input.round > 1 && input.correction) {
    const findings = input.correction.rounds.at(-1)?.summary;
    if (findings) sections.push(wrap(`Addresses: ${clean(findings, 600)}`));
  }
  const report = input.report === undefined ? '' : clean(input.report, REPORT_MAX);
  if (report !== '') sections.push(report);
  if (input.files.length > 0) {
    const lines = input.files.slice(0, MAX_FILES).map((f) => {
      const counts =
        f.additions === null ? '' : ` (+${String(f.additions)}/-${String(f.deletions ?? 0)})`;
      return `${STATUS_LETTER[f.status] ?? 'M'} ${f.path}${counts}`;
    });
    if (input.files.length > MAX_FILES) {
      lines.push(`… and ${String(input.files.length - MAX_FILES)} more`);
    }
    sections.push(lines.join('\n'));
  }
  sections.push(`Task: ${input.taskId}`);
  return [truncate(subject, SUBJECT_MAX), ...sections].join('\n\n');
}

function firstSentence(text: string): string {
  const line = text.trim().split('\n')[0] ?? '';
  const sentence = /^(.+?[.!?])(\s|$)/.exec(line)?.[1] ?? line;
  return sentence.replace(/[.]$/, '') || 'Task changes';
}

function oneLine(text: string): string {
  const value = redactSecrets(text).replace(/\s+/g, ' ').trim();
  return value === '' ? 'Task changes' : value;
}

/** Redacted, control characters removed, blank-line runs collapsed, capped. */
function clean(text: string, max: number): string {
  const value = redactSecrets(text)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return truncate(value, max);
}

function truncate(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1).trimEnd()}…` : text;
}

/** Wraps prose at 72 columns; leaves lines that are already short alone. */
function wrap(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (line.length <= SUBJECT_MAX) return line;
      const out: string[] = [];
      let current = '';
      for (const word of line.split(' ')) {
        if (current !== '' && current.length + 1 + word.length > SUBJECT_MAX) {
          out.push(current);
          current = word;
        } else {
          current = current === '' ? word : `${current} ${word}`;
        }
      }
      if (current !== '') out.push(current);
      return out.join('\n');
    })
    .join('\n');
}
