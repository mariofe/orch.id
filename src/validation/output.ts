/**
 * Turns raw terminal output into something an agent can act on: ANSI codes and
 * progress-bar redraws removed, the lines around errors kept, everything else
 * summarised as "… N lines omitted …", and hard caps on lines and characters.
 */

export interface ExtractOptions {
  /** Default 60. */
  readonly maxLines?: number;
  /** Default 6000. */
  readonly maxChars?: number;
  /** Context lines kept before / after each matching line. Default 2 / 4. */
  readonly contextBefore?: number;
  readonly contextAfter?: number;
  /** Lines from the end always kept (summaries like "Tests 3 failed"). Default 8. */
  readonly tailLines?: number;
}

export interface ExtractedOutput {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalLines: number;
  /** Lines that looked like errors. */
  readonly matchedLines: number;
}

const ANSI_PATTERN =
  // eslint-disable-next-line no-control-regex -- matching terminal escape codes is the point
  /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;

const ERROR_PATTERNS: readonly RegExp[] = [
  /\berror\b/i,
  /\bERR!/,
  /\b(?:fail|failed|failing|failure|failures)\b/i,
  /[✖×✗✘]/,
  /\bTS\d{4,5}\b/,
  /\b(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError)\b/,
  /^\s*(?:Expected|Received|expected|received)\b/,
  /\bpanicked at\b|^\s*panic:/,
  /\bException\b/,
];
/** Lines that mention errors but report none ("0 errors", "no failures"). */
const NEGATIVE_PATTERNS: readonly RegExp[] = [
  /\b(?:0|no|zero)\s+(?:errors?|failed|failures?|failing)\b/i,
  /\bfailed:\s*0\b/i,
];

export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}

/** Normalises line endings and keeps only the final state of `\r` redraws. */
export function normalizeOutput(text: string): string[] {
  const lines = stripAnsi(text).replace(/\r\n/g, '\n').split('\n');
  const result = lines.map((line) => {
    const index = line.lastIndexOf('\r');
    return (index === -1 ? line : line.slice(index + 1)).trimEnd();
  });
  while (result.length > 0 && result.at(-1) === '') result.pop();
  return result;
}

export function isErrorLine(line: string): boolean {
  return ERROR_PATTERNS.some((p) => p.test(line)) && !NEGATIVE_PATTERNS.some((p) => p.test(line));
}

export function extractRelevantOutput(text: string, options: ExtractOptions = {}): ExtractedOutput {
  const maxLines = options.maxLines ?? 60;
  const maxChars = options.maxChars ?? 6000;
  const before = options.contextBefore ?? 2;
  const after = options.contextAfter ?? 4;
  const lines = collapseRepeats(normalizeOutput(text));
  const totalLines = lines.length;

  const matches: number[] = [];
  lines.forEach((line, i) => {
    if (isErrorLine(line)) matches.push(i);
  });

  const keep = new Set<number>();
  const tailCount = Math.min(options.tailLines ?? 8, maxLines);
  const tailStart = Math.max(0, totalLines - tailCount);
  // Error windows first, in order, until the budget (minus the tail) is used.
  const windowBudget = maxLines - Math.min(tailCount, totalLines);
  for (const index of matches) {
    for (
      let i = Math.max(0, index - before);
      i <= Math.min(totalLines - 1, index + after);
      i += 1
    ) {
      if (i >= tailStart || keep.has(i)) continue;
      if (keep.size >= windowBudget) break;
      keep.add(i);
    }
    if (keep.size >= windowBudget) break;
  }
  for (let i = tailStart; i < totalLines; i += 1) keep.add(i);

  const out: string[] = [];
  let previous = -1;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i > previous + 1) out.push(omitted(i - previous - 1));
    out.push(lines[i] ?? '');
    previous = i;
  }
  let truncated = keep.size < totalLines;

  let result = out.join('\n');
  if (result.length > maxChars) {
    const marker = `\n… output truncated to ${String(maxChars)} characters …`;
    result = result.slice(0, Math.max(0, maxChars - marker.length)) + marker;
    truncated = true;
  }
  return { text: result, truncated, totalLines, matchedLines: matches.length };
}

/** Replaces runs of identical lines with one line plus a count. */
function collapseRepeats(lines: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < lines.length;) {
    let j = i + 1;
    while (j < lines.length && lines[j] === lines[i]) j += 1;
    const line = lines[i] ?? '';
    out.push(j - i > 2 && line !== '' ? `${line}  [repeated ${String(j - i)}×]` : line);
    if (j - i <= 2) for (let k = i + 1; k < j; k += 1) out.push(line);
    i = j;
  }
  return out;
}

function omitted(count: number): string {
  return `… ${String(count)} line${count === 1 ? '' : 's'} omitted …`;
}

export interface Diagnostic {
  readonly file?: string;
  readonly line?: number;
  readonly column?: number;
  readonly severity: 'error' | 'warning';
  /** E.g. `TS2322` or an ESLint rule id. */
  readonly code?: string;
  readonly message: string;
}

const TSC = /^(.+?)\((\d+),(\d+)\): (error|warning) (TS\d+): (.*)$/;
const TSC_PRETTY = /^(.+?):(\d+):(\d+) - (error|warning) (TS\d+): (.*)$/;
const ESLINT_ENTRY = /^\s+(\d+):(\d+)\s+(error|warning)\s+(.+?)(?:\s{2,}(\S+))?$/;
const GENERIC = /^(.+?):(\d+):(\d+):\s*(error|warning)(?:\[(\S+)\])?:?\s*(.*)$/i;

/**
 * Extracts file/line diagnostics from tsc, ESLint (stylish) and
 * compiler-style (`file:line:col: error: …`) output.
 */
export function parseDiagnostics(
  text: string,
  options: { max?: number; cwd?: string } = {},
): Diagnostic[] {
  const max = options.max ?? 50;
  const result: Diagnostic[] = [];
  let eslintFile: string | undefined;
  const file = (f: string) => relativeTo(f.trim(), options.cwd);

  for (const line of normalizeOutput(text)) {
    if (result.length >= max) break;
    let m = TSC.exec(line) ?? TSC_PRETTY.exec(line);
    if (m) {
      result.push({
        file: file(m[1] ?? ''),
        line: Number(m[2]),
        column: Number(m[3]),
        severity: m[4] === 'warning' ? 'warning' : 'error',
        code: m[5] ?? '',
        message: m[6] ?? '',
      });
      continue;
    }
    m = GENERIC.exec(line);
    if (m && !line.startsWith(' ')) {
      result.push({
        file: file(m[1] ?? ''),
        line: Number(m[2]),
        column: Number(m[3]),
        severity: (m[4] ?? '').toLowerCase() === 'warning' ? 'warning' : 'error',
        ...(m[5] !== undefined && { code: m[5] }),
        message: m[6] ?? '',
      });
      continue;
    }
    if (/^(?:[A-Za-z]:)?[/\\]\S.*$/.test(line) && !line.includes(' - ')) {
      eslintFile = line; // stylish formatter: an absolute file path heading its problems
      continue;
    }
    m = ESLINT_ENTRY.exec(line);
    if (m && eslintFile !== undefined) {
      result.push({
        file: file(eslintFile),
        line: Number(m[1]),
        column: Number(m[2]),
        severity: m[3] === 'warning' ? 'warning' : 'error',
        ...(m[5] !== undefined && { code: m[5] }),
        message: m[4] ?? '',
      });
      continue;
    }
    if (line.trim() === '') eslintFile = undefined;
  }
  return result;
}

function relativeTo(file: string, cwd: string | undefined): string {
  if (cwd === undefined) return file;
  const normalized = cwd.endsWith('/') || cwd.endsWith('\\') ? cwd : `${cwd}/`;
  return file.startsWith(normalized) ? file.slice(normalized.length) : file;
}
