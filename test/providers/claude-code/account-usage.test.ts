import { Readable } from 'node:stream';

import { describe, expect, it } from 'vitest';

import {
  parseClaudeUsageWindows,
  readClaudeUsageLimits,
} from '../../../src/providers/claude-code/account-usage.js';
import { FakeProcessRunner } from '../../helpers/fake-process-runner.js';

const SCREEN = [
  'Session',
  'Usage: 0 input, 0 output',
  'Currentsession',
  '\u001b[38;5;4m█████\u001b[0m90%used',
  'Resets7:20pm(Europe/Vienna)·3h46mof5h',
  'Currentweek(allmodels)',
  '█████30%used',
  'ResetsDec19at4am(Europe/Vienna)·day7of7',
  'Current week (Sonnet only)',
  '█████100% used',
  'Current week (Unrecognized model)',
  '█████0% used',
].join('\r\n');

describe('Claude Code /usage', () => {
  it('extracts quota windows and reset labels from the terminal screen', () => {
    expect(parseClaudeUsageWindows(SCREEN)).toEqual([
      {
        bucket: 'claude-code',
        windowMinutes: 300,
        remainingPercent: 10,
        resetsAt: null,
        resetLabel: '7:20pm (Europe/Vienna)',
      },
      {
        bucket: 'claude-code',
        windowMinutes: 10_080,
        remainingPercent: 70,
        resetsAt: null,
        resetLabel: 'Dec 19, 4am (Europe/Vienna)',
      },
      { bucket: 'Sonnet', windowMinutes: 10_080, remainingPercent: 0, resetsAt: null },
    ]);
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'submits only after the terminal recognizes the built-in slash command',
    async () => {
      const runner = new FakeProcessRunner(() => ({
        during(request) {
          const { input, onStdoutLine } = request;
          if (!(input instanceof Readable) || !onStdoutLine)
            throw new Error('Missing terminal streams');
          const frame = (screen: string) => {
            onStdoutLine(Buffer.from(screen).toString('base64'));
          };
          const received = () => {
            const chunk: unknown = input.read();
            return Buffer.isBuffer(chunk) ? chunk.toString() : '';
          };
          frame('❯ 1. Yes, I trust this folder.');
          expect(received()).toBe('');
          frame('\n❯ ');
          expect(received()).toBe('/usage');
          frame('Unknown command');
          expect(received()).toBe('');
          frame('/usage             Show session cost, plan usage, and activity stats');
          expect(received()).toBe('\r');
          frame(SCREEN);
        },
      }));
      expect(await readClaudeUsageLimits(runner, 'claude')).toEqual(
        parseClaudeUsageWindows(SCREEN),
      );
    },
  );
});
