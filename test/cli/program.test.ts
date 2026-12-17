import { describe, expect, it } from 'vitest';

import { createProgram } from '../../src/cli/program.js';
import { parseConfig } from '../../src/config/config.js';
import { createContainer } from '../../src/container.js';
import type { ProcessRunner } from '../../src/infrastructure/process/process-runner.js';

const unusedRunner: ProcessRunner = {
  run: () => Promise.reject(new Error('process runner should not be called')),
};

function setup() {
  const out: string[] = [];
  const program = createProgram({
    version: '0.0.0-test',
    io: { out: (t) => out.push(t), err: () => undefined },
    createContainer: () =>
      Promise.resolve(createContainer(parseConfig({}), { processRunner: unusedRunner })),
  }).exitOverride();
  return { program, out };
}

describe('CLI', () => {
  it('lists providers as JSON', async () => {
    const { program, out } = setup();
    await program.parseAsync(['providers', '--json'], { from: 'user' });
    const rows = JSON.parse(out.join('')) as {
      id: string;
      default: boolean;
      capabilities: object;
    }[];
    expect(rows.map((r) => [r.id, r.default])).toEqual([
      ['claude-code', true],
      ['codex', false],
    ]);
    expect(rows[0]?.capabilities).toHaveProperty('sessionResume');
  });

  it('prints the version', async () => {
    const { program, out } = setup();
    await expect(program.parseAsync(['--version'], { from: 'user' })).rejects.toMatchObject({
      exitCode: 0,
    });
    expect(out.join('')).toContain('0.0.0-test');
  });
});
