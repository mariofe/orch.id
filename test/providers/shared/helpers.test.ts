import { describe, expect, it } from 'vitest';

import { missingFlags, parseVersion } from '../../../src/providers/shared/cli-health.js';
import {
  captureProcessOutput,
  summarizeStderr,
} from '../../../src/providers/shared/process-output.js';
import { assertNoBypassFlags } from '../../../src/providers/shared/safety.js';

describe('assertNoBypassFlags', () => {
  it.each([
    ['--dangerously-skip-permissions'],
    ['--dangerously-bypass-approvals-and-sandbox'],
    ['bypassPermissions'],
    ['danger-full-access'],
    ['--full-auto'],
    ['--yolo=true'],
  ])('rejects %s', (flag) => {
    expect(() => {
      assertNoBypassFlags(['-p', flag]);
    }).toThrow(expect.objectContaining({ code: 'UNSAFE_ARGUMENTS' }));
  });

  it('accepts safe arguments', () => {
    expect(() => {
      assertNoBypassFlags(['--permission-mode', 'dontAsk', '--sandbox', 'read-only']);
    }).not.toThrow();
  });
});

describe('captureProcessOutput', () => {
  it('keeps the tail when output exceeds the limit and redacts', () => {
    const capture = captureProcessOutput('0123456789', 'token=abcdefgh', 4);
    expect(capture.stdout).toBe('6789');
    expect(capture.truncated).toBe(true);
    const full = captureProcessOutput('ok', 'API_TOKEN=abcdefgh');
    expect(full).toEqual({ stdout: 'ok', stderr: 'API_TOKEN=[REDACTED]', truncated: false });
  });
});

describe('summarizeStderr', () => {
  it('prefers a line mentioning an error', () => {
    expect(summarizeStderr('Reading input...\nError: boom\n')).toBe('Error: boom');
    expect(summarizeStderr('\nfirst line\nsecond')).toBe('first line');
    expect(summarizeStderr('')).toBe('');
  });
});

describe('cli-health helpers', () => {
  it('parses versions', () => {
    expect(parseVersion('2.1.348 (Claude Code)')).toBe('2.1.348');
    expect(parseVersion('codex-cli 0.177.4')).toBe('0.177.4');
    expect(parseVersion('dev build')).toBeUndefined();
  });

  it('detects missing flags without prefix false positives', () => {
    const help =
      '  --json\n  --json-schema <schema>\n  -r, --resume [value]\n  --allowedTools, --allowed-tools <t>';
    expect(missingFlags(help, ['--json', '--resume', '--allowedTools', '--model'])).toEqual([
      '--model',
    ]);
    expect(missingFlags('  --json-schema <s>', ['--json'])).toEqual(['--json']);
  });
});

describe('unwrapApiError', () => {
  it('leaves plain messages and non-matching JSON untouched', async () => {
    const { unwrapApiError } = await import('../../../src/providers/codex/events.js');
    expect(unwrapApiError('plain')).toBe('plain');
    expect(unwrapApiError('{"other":1}')).toBe('{"other":1}');
    expect(unwrapApiError('{not json')).toBe('{not json');
    expect(unwrapApiError('{"error":{"message":"m"}}')).toBe('m');
    expect(unwrapApiError('{"error":{"message":"slow down"},"status":429}')).toBe(
      'slow down (HTTP 429)',
    );
  });
});
