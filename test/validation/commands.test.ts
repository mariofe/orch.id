import { describe, expect, it } from 'vitest';

import { formatCommand, ValidationCommandListSchema } from '../../src/validation/commands.js';
import { parseProjectConfig } from '../../src/validation/project-config.js';

describe('validation command schema', () => {
  it('accepts argv commands and applies defaults', () => {
    const [command] = ValidationCommandListSchema.parse([
      { id: 'lint', run: ['npm', 'run', 'lint'] },
    ]);
    expect(command).toEqual({ id: 'lint', kind: 'custom', run: ['npm', 'run', 'lint'] });
    expect(
      ValidationCommandListSchema.safeParse([
        { id: 'n', run: ['C:\\Program Files\\node.exe', 'x'] },
      ]).success,
    ).toBe(process.platform === 'win32');
  });

  it.each([
    ['a shell command line', { id: 'a', run: ['npm run test'] }, 'not a shell command line'],
    ['an empty argv', { id: 'a', run: [] }, ''],
    ['an absolute cwd', { id: 'a', run: ['x'], cwd: '/etc' }, 'relative path'],
    [
      'a cwd escaping the workspace',
      { id: 'a', run: ['x'], cwd: 'packages/../../x' },
      'relative path',
    ],
    ['a bad id', { id: 'Lint Me', run: ['x'] }, 'kebab-case'],
    ['an unknown kind', { id: 'a', kind: 'deploy', run: ['x'] }, ''],
    ['unknown keys', { id: 'a', run: ['x'], shell: true }, ''],
    ['a huge timeout', { id: 'a', run: ['x'], timeoutMs: 10 * 60 * 60 * 1000 }, ''],
  ])('rejects %s', (_name, command, message) => {
    const result = ValidationCommandListSchema.safeParse([command]);
    expect(result.success).toBe(false);
    if (message !== '') expect(JSON.stringify(result.error?.issues)).toContain(message);
  });

  it('rejects duplicate ids', () => {
    expect(
      ValidationCommandListSchema.safeParse([
        { id: 'a', run: ['x'] },
        { id: 'a', run: ['y'] },
      ]).success,
    ).toBe(false);
  });

  it('formats commands for display with quoting', () => {
    expect(formatCommand({ run: ['npm', 'run', 'test', '--', '--grep', 'two words'] })).toBe(
      'npm run test -- --grep "two words"',
    );
  });
});

describe('parseProjectConfig', () => {
  it('parses .harness/config.json', () => {
    const config = parseProjectConfig(
      JSON.stringify({
        validation: {
          failFast: true,
          commands: [{ id: 'build', kind: 'build', run: ['npm', 'run', 'build'] }],
        },
      }),
      'config.json',
    );
    expect(config.validation).toMatchObject({
      failFast: true,
      commands: [{ id: 'build', kind: 'build' }],
    });
    expect(parseProjectConfig('{}', 'c').validation).toEqual({ commands: [], failFast: false });
  });

  it('reports invalid JSON and schema errors with the source', () => {
    expect(() => parseProjectConfig('{', 'x/config.json')).toThrow(
      /x\/config.json is not valid JSON/,
    );
    expect(() => parseProjectConfig('{"validaton":{}}', 'x/config.json')).toThrow(
      expect.objectContaining({ code: 'INVALID_PROJECT_CONFIG' }),
    );
  });
});
