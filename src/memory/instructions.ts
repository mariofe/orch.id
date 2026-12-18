import { existsSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { GitClient } from '../workspace/git.js';

/**
 * Agent instruction files the coding CLIs load by themselves. Project memory
 * must not repeat or contradict them: they take precedence, and memory only
 * holds what they do not say.
 */
export const INSTRUCTION_FILES = [
  'AGENTS.md',
  'CLAUDE.md',
  '.claude/CLAUDE.md',
  'CLAUDE.local.md',
  '.github/copilot-instructions.md',
] as const;

const MAX_INSTRUCTION_BYTES = 256 * 1024;

export interface InstructionStatement {
  /** Repository-relative file. */
  readonly file: string;
  readonly line: number;
  readonly text: string;
}

/**
 * Reads statements (bullets and sentences) from the instruction files, at a
 * commit (`ref`) or in the working tree. Follows `@path` imports one level
 * (as CLAUDE.md uses them), only to Markdown files inside the repository.
 */
export async function readInstructionStatements(options: {
  root: string;
  ref?: string;
  git?: GitClient;
}): Promise<InstructionStatement[]> {
  const read = async (file: string): Promise<string | undefined> => {
    if (options.ref !== undefined) {
      if (!options.git) throw new Error('Reading instructions at a ref needs a GitClient');
      const result = await options.git.run(['cat-file', 'blob', `${options.ref}:${file}`], {
        cwd: options.root,
        allowFailure: true,
      });
      return result.exitCode === 0 ? result.stdout.slice(0, MAX_INSTRUCTION_BYTES) : undefined;
    }
    const full = path.join(options.root, file);
    if (!existsSync(full)) return undefined;
    const info = await lstat(full);
    if (!info.isFile() && !info.isSymbolicLink()) return undefined;
    const resolved = await realpath(full);
    const root = await realpath(options.root);
    if (path.relative(root, resolved).startsWith('..')) return undefined; // symlink out of the repo
    return (await readFile(resolved, 'utf8')).slice(0, MAX_INSTRUCTION_BYTES);
  };

  const statements: InstructionStatement[] = [];
  const seen = new Set<string>();
  const visit = async (file: string, depth: number) => {
    if (seen.has(file)) return;
    seen.add(file);
    const text = await read(file);
    if (text === undefined) return;
    const { statements: found, imports } = extractStatements(file, text);
    statements.push(...found);
    if (depth > 0) return;
    for (const imported of imports) {
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(file), imported));
      if (target.startsWith('..') || path.posix.isAbsolute(target) || !target.endsWith('.md'))
        continue;
      await visit(target, depth + 1);
    }
  };
  for (const file of INSTRUCTION_FILES) await visit(file, 0);
  return statements;
}

/** Splits Markdown into statements; returns `@path` imports separately. */
export function extractStatements(
  file: string,
  text: string,
): { statements: InstructionStatement[]; imports: string[] } {
  const statements: InstructionStatement[] = [];
  const imports: string[] = [];
  let inFence = false;
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (/^(```|~~~)/.test(line)) {
      inFence = !inFence;
      return;
    }
    if (
      inFence ||
      line === '' ||
      line.startsWith('#') ||
      /^<!--.*-->$/.test(line) ||
      line.startsWith('|')
    ) {
      return;
    }
    const imported = /^@(\S+)$/.exec(line);
    if (imported?.[1] !== undefined) {
      imports.push(imported[1]);
      return;
    }
    const content = line.replace(/^([-*+]|\d+[.)])\s+/, '');
    for (const sentence of content.split(/(?<=[.!?])\s+(?=[A-Z`*_])/)) {
      if (tokens(sentence).length >= 3) statements.push({ file, line: index + 1, text: sentence });
    }
  });
  return { statements, imports };
}

const NEGATIONS = new Set([
  'not',
  'never',
  'no',
  'dont',
  'avoid',
  'without',
  'cannot',
  'mustnt',
  'shouldnt',
  'nor',
  'forbidden',
  'disallow',
  'disallowed',
]);
const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'and',
  'or',
  'to',
  'of',
  'in',
  'on',
  'for',
  'is',
  'are',
  'be',
  'by',
  'with',
  'as',
  'at',
  'it',
  'this',
  'that',
  'use',
  'uses',
  'used',
  'using',
  'always',
  'must',
  'should',
  'do',
  'does',
]);

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/n['’]t\b/g, 'nt')
    .replace(/\bdo not\b/g, 'dont')
    .replace(/\bmust not\b/g, 'mustnt')
    .replace(/\bshould not\b/g, 'shouldnt')
    .replace(/[`*_~[\](){}"'.,:;!?<>|]/g, ' ')
    .split(/\s+/)
    .filter((t) => t !== '');
}

function signature(text: string): { words: Set<string>; negated: boolean } {
  const all = tokens(text);
  const negations = all.filter((t) => NEGATIONS.has(t)).length;
  return {
    words: new Set(all.filter((t) => !NEGATIONS.has(t) && !STOPWORDS.has(t))),
    negated: negations % 2 === 1,
  };
}

function similarity(a: Set<string>, b: Set<string>): number {
  if (a.size === 0 || b.size === 0) return 0;
  let shared = 0;
  for (const word of a) if (b.has(word)) shared += 1;
  return shared / (a.size + b.size - shared);
}

export type InstructionOverlap =
  | { readonly kind: 'duplicate'; readonly statement: InstructionStatement }
  | { readonly kind: 'conflict'; readonly statement: InstructionStatement };

/**
 * Whether a memory text repeats an instruction statement (same words) or
 * contradicts it (same words, opposite polarity: "use X" vs "never use X").
 * This is a lexical heuristic: it catches restatements and simple negations,
 * not every semantic conflict, so the review step still shows everything.
 */
export function compareWithInstructions(
  text: string,
  statements: readonly InstructionStatement[],
  threshold = 0.7,
): InstructionOverlap | undefined {
  const own = signature(text);
  let best: { score: number; statement: InstructionStatement; negated: boolean } | undefined;
  for (const statement of statements) {
    const other = signature(statement.text);
    const score = similarity(own.words, other.words);
    if (score >= threshold && (!best || score > best.score)) {
      best = { score, statement, negated: other.negated };
    }
  }
  if (!best) return undefined;
  return best.negated === own.negated
    ? { kind: 'duplicate', statement: best.statement }
    : { kind: 'conflict', statement: best.statement };
}
