import { describe, expect, it } from 'vitest';

import {
  compareWithInstructions,
  extractStatements,
  readInstructionStatements,
} from '../../src/memory/instructions.js';
import { useGitSandbox } from '../workspace/git-repo.js';

const { createRepo, git } = useGitSandbox();

describe('instruction files', () => {
  it('extracts statements, skipping headings, tables and code, and collects imports', () => {
    const { statements, imports } = extractStatements(
      'CLAUDE.md',
      [
        '# Title',
        '@AGENTS.md',
        '- Use pnpm for every install.',
        '| a | b |',
        '```',
        'npm install',
        '```',
        'Run tests often. Keep PRs small please.',
      ].join('\n'),
    );
    expect(imports).toEqual(['AGENTS.md']);
    expect(statements.map((s) => [s.line, s.text])).toEqual([
      [3, 'Use pnpm for every install.'],
      [8, 'Run tests often.'],
      [8, 'Keep PRs small please.'],
    ]);
  });

  it('detects restatements and simple contradictions', () => {
    const statements = extractStatements(
      'AGENTS.md',
      '- Use pnpm for every install.\n- Never commit generated files in dist.',
    ).statements;
    expect(compareWithInstructions('Always use pnpm for every install', statements)).toMatchObject({
      kind: 'duplicate',
      statement: { line: 1 },
    });
    expect(compareWithInstructions('Do not use pnpm for every install', statements)).toMatchObject({
      kind: 'conflict',
      statement: { line: 1 },
    });
    expect(compareWithInstructions('Commit generated files in dist', statements)).toMatchObject({
      kind: 'conflict',
      statement: { line: 2 },
    });
    expect(
      compareWithInstructions('The API layer lives in packages/api', statements),
    ).toBeUndefined();
  });

  it('reads AGENTS.md and CLAUDE.md (following one import level) at a commit or in the working tree', async () => {
    const repo = await createRepo();
    await repo.write('AGENTS.md', '- Run npm run check before finishing.\n');
    await repo.write('CLAUDE.md', '@AGENTS.md\n@../outside.md\n- Prefer small commits always.\n');
    const commit = await repo.commitAll('instructions');
    await repo.write('AGENTS.md', '- Changed in the working tree only.\n');

    const atCommit = await readInstructionStatements({ root: repo.root, ref: commit, git });
    expect(atCommit.map((s) => `${s.file}: ${s.text}`)).toEqual([
      'AGENTS.md: Run npm run check before finishing.',
      'CLAUDE.md: Prefer small commits always.',
    ]);
    const working = await readInstructionStatements({ root: repo.root });
    expect(working[0]?.text).toBe('Changed in the working tree only.');
  });
});
