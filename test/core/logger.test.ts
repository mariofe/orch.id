import { describe, expect, it } from 'vitest';

import { createStreamLogger } from '../../src/core/logger.js';

describe('createStreamLogger', () => {
  it('filters below the configured level and serialises fields', () => {
    const lines: string[] = [];
    const logger = createStreamLogger({ level: 'warn', write: (l) => lines.push(l) });

    logger.info('ignored');
    logger.warn('careful', { step: 'plan' });

    expect(lines).toEqual(['[warn] careful {"step":"plan"}\n']);
  });

  it('redacts secrets at the sink', () => {
    const lines: string[] = [];
    const logger = createStreamLogger({ write: (l) => lines.push(l) });
    logger.info('env', { ANTHROPIC_API_KEY: 'sk-ant-abcdefghijklmnopqrstu' });
    expect(lines[0]).not.toContain('abcdefghijklmnopqrstu');
  });
});
