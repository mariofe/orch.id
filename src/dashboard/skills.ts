import { constants } from 'node:fs';
import { open, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import type { DashboardSkill } from './types.js';

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_METADATA_BYTES = 8192;
const MAX_SKILLS_PER_DIRECTORY = 150;

async function readMetadata(file: string, fallbackName: string) {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    const buffer = Buffer.alloc(MAX_METADATA_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const text = buffer.toString('utf8', 0, bytesRead);
    const header = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u.exec(text)?.[1];
    if (header === undefined) return { name: fallbackName, description: '' };
    const name = field(header, 'name') || fallbackName;
    const description = field(header, 'description').slice(0, 360);
    return SKILL_NAME.test(name) ? { name, description } : undefined;
  } finally {
    await handle.close();
  }
}

function field(header: string, name: 'name' | 'description'): string {
  const lines = header.split(/\r?\n/u);
  const index = lines.findIndex((line) => line.startsWith(`${name}:`));
  const first = lines[index];
  if (first === undefined) return '';
  const value = first.slice(name.length + 1).trim();
  if (/^[>|][+-]?$/u.test(value)) {
    const block: string[] = [];
    for (const line of lines.slice(index + 1)) {
      if (line && !/^\s/u.test(line)) break;
      if (line.trim()) block.push(line.trim());
    }
    return block.join(' ');
  }
  return value.replace(/^(['"])(.*)\1$/u, '$2');
}

export async function listDashboardSkills(
  repository: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DashboardSkill[]> {
  const codexConfig = env['CODEX_HOME'] ?? '';
  const claudeConfig = env['CLAUDE_CONFIG_DIR'] ?? '';
  const codexHome = path.resolve(codexConfig === '' ? path.join(home, '.codex') : codexConfig);
  const claudeHome = path.resolve(claudeConfig === '' ? path.join(home, '.claude') : claudeConfig);
  const locations = [
    { agent: 'codex', source: 'project', root: path.join(repository, '.agents', 'skills') },
    { agent: 'codex', source: 'personal', root: path.join(home, '.agents', 'skills') },
    { agent: 'codex', source: 'personal', root: path.join(codexHome, 'skills') },
    { agent: 'codex', source: 'built-in', root: path.join(codexHome, 'skills', '.system') },
    { agent: 'claude-code', source: 'personal', root: path.join(claudeHome, 'skills') },
    { agent: 'claude-code', source: 'project', root: path.join(repository, '.claude', 'skills') },
  ] as const;
  const groups = await Promise.all(
    locations.map(async ({ agent, source, root }) => {
      const canonical = await realpath(root).catch(() => undefined);
      // Repository-supplied links must not redirect the dashboard outside the checkout.
      if (!canonical || (source === 'project' && canonical !== root)) return [];
      const entries = await readdir(canonical, { withFileTypes: true }).catch(() => []);
      const directories = entries
        .filter(
          (entry) =>
            (entry.isDirectory() || (source !== 'project' && entry.isSymbolicLink())) &&
            SKILL_NAME.test(entry.name),
        )
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, MAX_SKILLS_PER_DIRECTORY);
      const skills: DashboardSkill[] = [];
      for (const { name } of directories) {
        const directory = path.join(canonical, name);
        if (
          source === 'project' &&
          (await realpath(directory).catch(() => undefined)) !== directory
        )
          continue;
        const metadata = await readMetadata(path.join(directory, 'SKILL.md'), name).catch(
          () => undefined,
        );
        if (metadata) skills.push({ ...metadata, agent, source });
      }
      return skills;
    }),
  );
  const unique = new Map<string, DashboardSkill>();
  for (const skill of groups.flat()) {
    const key = `${skill.agent}:${skill.name}`;
    if (!unique.has(key)) unique.set(key, skill);
  }
  return [...unique.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.agent.localeCompare(b.agent),
  );
}
