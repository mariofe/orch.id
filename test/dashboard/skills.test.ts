import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { expect, it } from 'vitest';

import { listDashboardSkills } from '../../src/dashboard/skills.js';

it('lists local skills and enabled plugin skills and skips external project links', async () => {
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
    const plugins = path.join(home, '.claude/plugins');
    const enabled = path.join(plugins, 'cache/formatter/1.0');
    const disabled = path.join(plugins, 'cache/disabled/1.0');
    await make(path.join(enabled, 'skills/format'), 'name: format\ndescription: Format files');
    await make(path.join(disabled, 'skills/hidden'), 'name: hidden');
    await writeFile(
      path.join(plugins, 'installed_plugins.json'),
      JSON.stringify({
        plugins: {
          'formatter@local': [{ scope: 'user', installPath: enabled }],
          'disabled@local': [{ scope: 'user', installPath: disabled }],
        },
      }),
    );
    await writeFile(
      path.join(home, '.claude/settings.json'),
      JSON.stringify({
        enabledPlugins: { 'formatter@local': true, 'disabled@local': false },
      }),
    );
    await make(path.join(home, '.codex/skills/.system/skill-creator'), 'name: skill-creator');
    await make(path.join(root, 'external'), 'name: external\ndescription: Excluded');
    if (process.platform !== 'win32') {
      await symlink(path.join(root, 'external'), path.join(project, '.agents/skills/external'));
    }

    expect(await listDashboardSkills(project, home, {})).toEqual([
      { agent: 'codex', source: 'project', name: 'design', description: 'Build clear interfaces.' },
      {
        agent: 'claude-code',
        source: 'plugin',
        plugin: 'formatter',
        name: 'format',
        description: 'Format files',
      },
      { agent: 'claude-code', source: 'personal', name: 'review', description: 'Review changes' },
      { agent: 'codex', source: 'built-in', name: 'skill-creator', description: '' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
