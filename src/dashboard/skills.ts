import { discoverLocalSkills, type LocalSkill } from '../skills/local.js';

export async function listDashboardSkills(
  repository: string,
  home: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<LocalSkill[]> {
  const skills = await discoverLocalSkills(repository, home, env);
  return skills.map(({ file: _file, ...skill }) => skill);
}
