import { z } from 'zod';

/**
 * Shell commands a write-mode Claude Code agent may run, as Claude Code permission
 * rules (`providers.claude-code.allowedTools`). Nothing is allowed by default: the
 * person picks presets or writes rules. Read-only runs never get them.
 *
 * Verified with Claude Code 2.1.348: each rule is passed as one `--allowedTools`
 * argument; `Bash(npm run *)` allowed `npm run hello` while `npm test` stayed denied.
 */
export interface CommandPreset {
  id: string;
  label: string;
  hint: string;
  rules: readonly string[];
}

export const COMMAND_PRESETS: readonly CommandPreset[] = [
  {
    id: 'npm-test',
    label: 'npm test',
    hint: 'Runs the test script from package.json, with or without arguments.',
    rules: ['Bash(npm test)', 'Bash(npm test *)'],
  },
  {
    id: 'npm-run',
    label: 'npm run <script>',
    hint: 'Any script in package.json, such as build, lint or typecheck.',
    rules: ['Bash(npm run *)'],
  },
  {
    id: 'pnpm',
    label: 'pnpm test and pnpm run',
    hint: 'The same for pnpm projects.',
    rules: ['Bash(pnpm test)', 'Bash(pnpm test *)', 'Bash(pnpm run *)'],
  },
  {
    id: 'yarn',
    label: 'yarn test and yarn run',
    hint: 'The same for Yarn projects.',
    rules: ['Bash(yarn test)', 'Bash(yarn test *)', 'Bash(yarn run *)'],
  },
  {
    id: 'git-read',
    label: 'git status, diff and log',
    hint: 'Exact read-only commands, no extra options. Commits stay with orch.id.',
    // Exact commands only: `git diff *` would also allow `--output=<file>` (writes
    // anywhere) and `--ext-diff` (runs another program).
    rules: [
      'Bash(git status)',
      'Bash(git status --short)',
      'Bash(git diff)',
      'Bash(git diff --stat)',
      'Bash(git diff --cached)',
      'Bash(git log)',
      'Bash(git log --oneline)',
    ],
  },
];

export const MAX_COMMAND_RULES = 40;

/** `Bash(<command>)` with a concrete command: no bare `*`, no nested parentheses. */
const RULE = /^Bash\([^()\r\n]{1,200}\)$/u;

function problem(rule: string): string | undefined {
  if (!RULE.test(rule)) return 'use the form Bash(command), for example Bash(npm test)';
  const command = rule.slice(5, -1).trim();
  if (command === '' || /^[*\s:]+$/u.test(command))
    return 'allowing every command is not offered here';
  if (/^(sudo|su|doas)\b/u.test(command)) return 'commands run as another user are refused';
  if (/dangerously|bypass|--yolo|full-auto/iu.test(command))
    return 'rules that switch off protections are refused';
  return undefined;
}

export class CommandRuleError extends Error {}

/** Validates rules from the dashboard; trims, drops duplicates and keeps the order. */
export function parseCommandRules(input: unknown): string[] {
  const list = z.array(z.string().max(220)).max(MAX_COMMAND_RULES).safeParse(input);
  if (!list.success)
    throw new CommandRuleError(`Send at most ${String(MAX_COMMAND_RULES)} rules as a list.`);
  const rules = [...new Set(list.data.map((rule) => rule.trim()).filter(Boolean))];
  for (const rule of rules) {
    const reason = problem(rule);
    if (reason) throw new CommandRuleError(`"${rule}": ${reason}.`);
  }
  return rules;
}
