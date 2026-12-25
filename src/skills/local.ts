import { constants } from 'node:fs';
import { open, readFile, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

export interface LocalSkill {
  name: string;
  description: string;
  agent: 'codex' | 'claude-code';
  source: 'project' | 'personal' | 'built-in' | 'plugin';
  plugin?: string;
}

export type InstalledSkill = LocalSkill & { file: string };

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_METADATA_BYTES = 8192;
const MAX_SKILLS_PER_DIRECTORY = 150;
type SkillLocation = Pick<LocalSkill, 'agent' | 'source' | 'plugin'> & { root: string };

const PluginSettings = z.object({
  enabledPlugins: z.record(z.string(), z.boolean()).default({}),
});
const PluginRegistry = z.object({
  plugins: z.record(
    z.string(),
    z.array(
      z.object({ scope: z.string(), projectPath: z.string().optional(), installPath: z.string() }),
    ),
  ),
});

async function readJson(file: string, insideProject = false): Promise<unknown> {
  try {
    if (insideProject && (await realpath(file)) !== file) return undefined;
    return JSON.parse(await readFile(file, 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

async function claudePluginLocations(
  repository: string,
  claudeHome: string,
): Promise<SkillLocation[]> {
  const [registry, userSettings, projectSettings, localSettings, cache] = await Promise.all([
    readJson(path.join(claudeHome, 'plugins', 'installed_plugins.json')),
    readJson(path.join(claudeHome, 'settings.json')),
    readJson(path.join(repository, '.claude', 'settings.json'), true),
    readJson(path.join(repository, '.claude', 'settings.local.json'), true),
    realpath(path.join(claudeHome, 'plugins', 'cache')).catch(() => undefined),
  ]);
  if (!cache) return [];
  const installed = PluginRegistry.safeParse(registry).data;
  if (!installed) return [];
  const enabled = new Map(
    [userSettings, projectSettings, localSettings].flatMap((settings) =>
      Object.entries(PluginSettings.safeParse(settings).data?.enabledPlugins ?? {}),
    ),
  );

  const locations: SkillLocation[] = [];
  for (const [id, entries] of Object.entries(installed.plugins)) {
    const plugin = id.split('@')[0];
    if (enabled.get(id) !== true || !plugin || !SKILL_NAME.test(plugin)) continue;
    const install =
      entries.find((item) => item.scope === 'local' && item.projectPath === repository) ??
      entries.find((item) => item.scope === 'project' && item.projectPath === repository) ??
      entries.find((item) => item.scope === 'user');
    if (!install) continue;
    const root = await realpath(path.join(install.installPath, 'skills')).catch(() => undefined);
    if (root?.startsWith(cache + path.sep))
      locations.push({ agent: 'claude-code', source: 'plugin', plugin, root });
  }
  return locations;
}

const FRONTMATTER = /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/u;

async function readSkillFile(file: string, limit: number): Promise<string | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await handle.stat()).isFile()) return undefined;
    const buffer = Buffer.alloc(limit);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.toString('utf8', 0, bytesRead);
  } finally {
    await handle.close();
  }
}

async function readMetadata(file: string, fallbackName: string) {
  const text = await readSkillFile(file, MAX_METADATA_BYTES);
  if (text === undefined) return undefined;
  const header = FRONTMATTER.exec(text)?.[1];
  if (header === undefined) return { name: fallbackName, description: '' };
  const name = field(header, 'name') || fallbackName;
  const description = field(header, 'description').slice(0, 360);
  return SKILL_NAME.test(name) ? { name, description } : undefined;
}

export async function readSkillBody(
  skill: InstalledSkill,
  limit: number,
): Promise<string | undefined> {
  const text = await readSkillFile(skill.file, limit);
  return text?.replace(FRONTMATTER, '').trim();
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

export async function discoverLocalSkills(
  repository: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
  agent?: LocalSkill['agent'],
): Promise<InstalledSkill[]> {
  const codexConfig = env['CODEX_HOME'] ?? '';
  const claudeConfig = env['CLAUDE_CONFIG_DIR'] ?? '';
  const codexHome = path.resolve(codexConfig === '' ? path.join(home, '.codex') : codexConfig);
  const claudeHome = path.resolve(claudeConfig === '' ? path.join(home, '.claude') : claudeConfig);
  const locations: SkillLocation[] = [
    { agent: 'codex', source: 'project', root: path.join(repository, '.agents', 'skills') },
    { agent: 'codex', source: 'personal', root: path.join(home, '.agents', 'skills') },
    { agent: 'codex', source: 'personal', root: path.join(codexHome, 'skills') },
    { agent: 'codex', source: 'built-in', root: path.join(codexHome, 'skills', '.system') },
    { agent: 'claude-code', source: 'personal', root: path.join(claudeHome, 'skills') },
    { agent: 'claude-code', source: 'project', root: path.join(repository, '.claude', 'skills') },
    ...(await claudePluginLocations(repository, claudeHome)),
  ];
  const groups = await Promise.all(
    locations
      .filter((location) => agent === undefined || agent === location.agent)
      .map(async ({ root, ...location }) => {
        const { source } = location;
        const canonical = await realpath(root).catch(() => undefined);
        // Repository-supplied links must not redirect the dashboard outside the checkout.
        const restrictLinks = source === 'project' || source === 'plugin';
        if (!canonical || (restrictLinks && canonical !== root)) return [];
        const entries = await readdir(canonical, { withFileTypes: true }).catch(() => []);
        const directories = entries
          .filter(
            (entry) =>
              (entry.isDirectory() || (!restrictLinks && entry.isSymbolicLink())) &&
              SKILL_NAME.test(entry.name),
          )
          .sort((a, b) => a.name.localeCompare(b.name))
          .slice(0, MAX_SKILLS_PER_DIRECTORY);
        const skills: InstalledSkill[] = [];
        for (const { name } of directories) {
          const directory = path.join(canonical, name);
          if (restrictLinks && (await realpath(directory).catch(() => undefined)) !== directory)
            continue;
          const file = path.join(directory, 'SKILL.md');
          const metadata = await readMetadata(file, name).catch(() => undefined);
          if (metadata) skills.push({ ...metadata, ...location, file });
        }
        return skills;
      }),
  );
  const unique = new Map<string, InstalledSkill>();
  for (const skill of groups.flat()) {
    const key = `${skill.agent}:${skill.plugin ?? ''}:${skill.name}`;
    if (!unique.has(key)) unique.set(key, skill);
  }
  return [...unique.values()].sort(
    (a, b) => a.name.localeCompare(b.name) || a.agent.localeCompare(b.agent),
  );
}
