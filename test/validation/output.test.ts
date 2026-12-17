import { describe, expect, it } from 'vitest';

import {
  extractRelevantOutput,
  isErrorLine,
  normalizeOutput,
  parseDiagnostics,
  stripAnsi,
} from '../../src/validation/output.js';

const noise = (n: number, prefix = 'ok') =>
  Array.from({ length: n }, (_, i) => `${prefix} line ${String(i)}`).join('\n');

describe('normalizeOutput', () => {
  it('strips ANSI codes, CRLF and progress-bar redraws', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m \u001b]8;;http://x\u0007link\u001b]8;;\u0007')).toBe(
      'red link',
    );
    expect(normalizeOutput('a\r\nprogress 10%\rprogress 100%\n\n\n')).toEqual([
      'a',
      'progress 100%',
    ]);
  });
});

describe('isErrorLine', () => {
  it.each([
    'src/a.ts(3,5): error TS2322: Type mismatch',
    ' FAIL  test/a.test.ts > adds',
    '  ✖ 3 problems',
    'AssertionError: expected 1 to be 2',
    "thread 'main' panicked at src/main.rs:3:5",
    'npm ERR! code ELIFECYCLE',
  ])('matches %j', (line) => {
    expect(isErrorLine(line)).toBe(true);
  });

  it.each(['Found 0 errors.', 'Tests  12 passed, 0 failed', 'no failures', 'compiling module'])(
    'ignores %j',
    (line) => {
      expect(isErrorLine(line)).toBe(false);
    },
  );
});

describe('extractRelevantOutput', () => {
  it('keeps error context and the tail, omitting the rest', () => {
    const text = [
      noise(500),
      'context before',
      'src/x.ts:3:1: error: broken',
      'detail 1',
      noise(500, 'more'),
      'Summary: 1 failed',
    ].join('\n');
    const out = extractRelevantOutput(text, { contextBefore: 1, contextAfter: 1, tailLines: 2 });
    expect(out.truncated).toBe(true);
    expect(out.totalLines).toBe(1004);
    expect(out.matchedLines).toBe(2);
    expect(out.text.split('\n')).toEqual([
      '… 500 lines omitted …',
      'context before',
      'src/x.ts:3:1: error: broken',
      'detail 1',
      '… 499 lines omitted …',
      'more line 499',
      'Summary: 1 failed',
    ]);
  });

  it('falls back to the tail when nothing looks like an error', () => {
    const out = extractRelevantOutput(noise(100), { maxLines: 5, tailLines: 5 });
    expect(out.text.split('\n')).toEqual([
      '… 95 lines omitted …',
      'ok line 95',
      'ok line 96',
      'ok line 97',
      'ok line 98',
      'ok line 99',
    ]);
  });

  it('caps lines even with thousands of errors', () => {
    const text = Array.from(
      { length: 5000 },
      (_, i) => `file${String(i)}.ts:1:1: error: e${String(i)}`,
    ).join('\n');
    const out = extractRelevantOutput(text, { maxLines: 40 });
    const kept = out.text.split('\n').filter((l) => !l.startsWith('…'));
    expect(kept.length).toBeLessThanOrEqual(40);
    expect(kept[0]).toContain('e0');
    expect(out.text).toContain('e4999'); // the tail is always kept
  });

  it('caps characters', () => {
    const out = extractRelevantOutput(`error: ${'x'.repeat(50_000)}`, { maxChars: 1000 });
    expect(out.text.length).toBeLessThanOrEqual(1000);
    expect(out.text).toMatch(/output truncated to 1000 characters/);
    expect(out.truncated).toBe(true);
  });

  it('collapses repeated lines and returns short output unchanged', () => {
    expect(extractRelevantOutput('warn\nwarn\nwarn\nwarn\ndone').text).toBe(
      'warn  [repeated 4×]\ndone',
    );
    expect(extractRelevantOutput('one\ntwo')).toMatchObject({ text: 'one\ntwo', truncated: false });
  });
});

describe('parseDiagnostics', () => {
  it('parses tsc output (plain and pretty), relative to cwd', () => {
    const text = [
      "/repo/src/a.ts(3,7): error TS2322: Type 'string' is not assignable to type 'number'.",
      "src/b.ts:10:2 - error TS2304: Cannot find name 'foo'.",
      'Found 2 errors.',
    ].join('\n');
    expect(parseDiagnostics(text, { cwd: '/repo' })).toEqual([
      {
        file: 'src/a.ts',
        line: 3,
        column: 7,
        severity: 'error',
        code: 'TS2322',
        message: "Type 'string' is not assignable to type 'number'.",
      },
      {
        file: 'src/b.ts',
        line: 10,
        column: 2,
        severity: 'error',
        code: 'TS2304',
        message: "Cannot find name 'foo'.",
      },
    ]);
  });

  it('parses ESLint stylish output', () => {
    const text = [
      '',
      '/repo/src/a.ts',
      "   3:7   error    'x' is assigned a value but never used  @typescript-eslint/no-unused-vars",
      '  12:1   warning  Unexpected console statement            no-console',
      '',
      '✖ 2 problems (1 error, 1 warning)',
    ].join('\n');
    expect(parseDiagnostics(text, { cwd: '/repo' })).toEqual([
      {
        file: 'src/a.ts',
        line: 3,
        column: 7,
        severity: 'error',
        code: '@typescript-eslint/no-unused-vars',
        message: "'x' is assigned a value but never used",
      },
      {
        file: 'src/a.ts',
        line: 12,
        column: 1,
        severity: 'warning',
        code: 'no-console',
        message: 'Unexpected console statement',
      },
    ]);
  });

  it('parses compiler-style lines and caps the count', () => {
    const text = Array.from(
      { length: 10 },
      (_, i) => `main.c:${String(i + 1)}:2: error: bad thing`,
    ).join('\n');
    const diagnostics = parseDiagnostics(text, { max: 3 });
    expect(diagnostics).toHaveLength(3);
    expect(diagnostics[0]).toEqual({
      file: 'main.c',
      line: 1,
      column: 2,
      severity: 'error',
      message: 'bad thing',
    });
  });
});
