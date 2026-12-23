import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { listDashboardSkills } from '../../src/dashboard/skills.js';

it('lists project and personal skills with descriptions and skips external project links', async () => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'orch-skills-')));
  const project = path.join(root, 'project');
  const home = path.join(root, 'home');
  const make = async (directory: string, metadata: string) => {
    await mkdir(directory, { recursive: true });
    await writeFile(
      path.join(directory, 'SKILL.md'),
      `---\n${metadata}\n---\nInstructions stay in the file.\n`,
    );
  };
  try {
    await make(
      path.join(project, '.agents/skills/design'),
      'name: design\ndescription: >\n  Build clear\n  interfaces.',
    );
    await make(path.join(home, '.agents/skills/design'), 'name: design\ndescription: Personal');
    await make(
      path.join(home, '.claude/skills/review'),
      'name: review\ndescription: "Review changes"',
    );
    await make(path.join(home, '.codex/skills/.system/skill-creator'), 'name: skill-creator');
    await make(path.join(root, 'external'), 'name: external\ndescription: Excluded');
    if (process.platform !== 'win32') {
      await symlink(path.join(root, 'external'), path.join(project, '.agents/skills/external'));
    }

    expect(await listDashboardSkills(project, home, {})).toEqual([
      { agent: 'codex', source: 'project', name: 'design', description: 'Build clear interfaces.' },
      { agent: 'claude-code', source: 'personal', name: 'review', description: 'Review changes' },
      { agent: 'codex', source: 'built-in', name: 'skill-creator', description: '' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
