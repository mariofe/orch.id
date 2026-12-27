import { mkdir, readFile } from 'node:fs/promises';
import path from 'node:path';

import { HarnessConfigSchema, type HarnessConfig } from '../config/config.js';
import {
  ModelNameSchema,
  ROLES_OF,
  WORKFLOW_KINDS,
  WORKFLOW_ROLES,
  type WorkflowKind,
  type WorkflowRole,
} from '../config/settings.js';
import {
  REASONING_EFFORTS,
  ReasoningEffortSchema,
  type ReasoningEffort,
} from '../core/agent/request.js';
import { HarnessError } from '../core/errors.js';
import { writeFileAtomic } from '../persistence/atomic-file.js';
import { FileLeases, StoreError } from '../persistence/record-store.js';

export class ModelConfigError extends HarnessError {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super('MODEL_CONFIG', message);
  }
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** A model name the config accepts, or null for "the CLI's default". */
export function parseModelName(input: unknown): string | null {
  if (input === null) return null;
  if (typeof input !== 'string') throw new ModelConfigError(400, 'The model must be a string');
  const trimmed = input.trim();
  if (trimmed === '') return null;
  const parsed = ModelNameSchema.safeParse(trimmed);
  if (!parsed.success) {
    throw new ModelConfigError(
      400,
      `"${trimmed}" is not a valid model name: ${parsed.error.issues[0]?.message ?? 'invalid'}`,
    );
  }
  return parsed.data;
}

/** A reasoning effort the config accepts, or null for "the default". */
export function parseEffort(input: unknown): ReasoningEffort | null {
  if (input === null || input === '') return null;
  const parsed = ReasoningEffortSchema.safeParse(input);
  if (!parsed.success) {
    throw new ModelConfigError(
      400,
      `The reasoning effort must be one of: ${REASONING_EFFORTS.join(', ')}`,
    );
  }
  return parsed.data;
}

/**
 * Sets `providers.<id>.effort` (null removes it), like `writeProviderModel`.
 */
export async function writeProviderEffort(
  file: string,
  providerId: string,
  effort: ReasoningEffort | null,
): Promise<void> {
  await updateConfig(file, (raw) => {
    const providers = object(raw['providers']);
    const settings = { ...object(providers[providerId]) };
    if (effort === null) delete settings['effort'];
    else settings['effort'] = effort;
    return withBlock(raw, 'providers', withBlock(providers, providerId, settings));
  });
}

/** Sets `providers.claude-code.allowedTools`; an empty list removes the key. */
export async function writeClaudeAllowedTools(
  file: string,
  rules: readonly string[],
): Promise<void> {
  await updateConfig(file, (raw) => {
    const providers = object(raw['providers']);
    const settings = { ...object(providers['claude-code']) };
    if (rules.length === 0) delete settings['allowedTools'];
    else settings['allowedTools'] = [...rules];
    return withBlock(raw, 'providers', withBlock(providers, 'claude-code', settings));
  });
}

/**
 * Sets `providers.<id>.model` in a config file (null removes it), keeping every
 * other key as written. Refuses a file that isn't valid JSON instead of replacing
 * it, and writes only a result the config schema accepts. Atomic, mode 0600.
 */
export async function writeProviderModel(
  file: string,
  providerId: string,
  model: string | null,
): Promise<void> {
  await updateConfig(file, (raw) => {
    const providers = object(raw['providers']);
    const settings = { ...object(providers[providerId]) };
    if (model === null) delete settings['model'];
    else settings['model'] = model;
    return withBlock(raw, 'providers', withBlock(providers, providerId, settings));
  });
}

export async function writeRoleDefaults(
  file: string,
  scope: 'defaults' | WorkflowKind,
  role: WorkflowRole,
  agent: string | null,
  model: string | null,
  effort: ReasoningEffort | null = null,
): Promise<void> {
  await updateConfig(file, (raw) => {
    const workflows = object(raw['workflows']);
    let settings = { ...object(workflows[scope]) };
    for (const [field, value] of [
      ['agents', agent],
      ['models', model],
      ['efforts', effort],
    ] as const) {
      const entries = object(settings[field]);
      const { [role]: _removed, ...inherited } = entries;
      settings = withBlock(
        settings,
        field,
        value === null ? inherited : { ...entries, [role]: value },
      );
    }
    return withBlock(raw, 'workflows', withBlock(workflows, scope, settings));
  });
}

/** Sets the shared agent and updates existing workflow-specific agent choices in one write. */
export async function writeAllPhaseAgents(
  file: string,
  agent: string,
  workflows: HarnessConfig['workflows'],
): Promise<void> {
  const agentDefaults = Object.fromEntries(WORKFLOW_ROLES.map((role) => [role, agent]));
  await updateConfig(file, (raw) => {
    let settings = object(raw['workflows']);
    for (const scope of ['defaults', ...WORKFLOW_KINDS] as const) {
      const {
        agents,
        models: _models,
        efforts: _efforts,
        ...otherSettings
      } = object(settings[scope]);
      const phaseAgents =
        scope === 'defaults'
          ? agentDefaults
          : Object.fromEntries(
              ROLES_OF[scope]
                .filter(
                  (role) =>
                    role in object(agents) || workflows[scope]?.agents?.[role] !== undefined,
                )
                .map((role) => [role, agent]),
            );
      settings = withBlock(settings, scope, withBlock(otherSettings, 'agents', phaseAgents));
    }
    return withBlock(raw, 'workflows', settings);
  });
}

function object(value: unknown): Record<string, unknown> {
  return isObject(value) ? value : {};
}

function withBlock(raw: Record<string, unknown>, key: string, value: Record<string, unknown>) {
  if (Object.keys(value).length > 0) return { ...raw, [key]: value };
  const { [key]: _removed, ...remaining } = raw;
  return remaining;
}

async function updateConfig(
  file: string,
  update: (raw: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  const leases = new FileLeases(path.join(path.dirname(file), '.orch-id-config-locks'));
  const lease = await leases.acquire('edit').catch((error: unknown) => {
    if (error instanceof StoreError && error.code === 'LEASE_HELD')
      throw new ModelConfigError(409, 'Configuration is being edited. Try saving again.');
    throw error;
  });
  try {
    await editConfig(file, update);
  } finally {
    await lease.release();
  }
}

async function editConfig(
  file: string,
  update: (raw: Record<string, unknown>) => Record<string, unknown>,
): Promise<void> {
  let raw: Record<string, unknown> = {};
  const text = await readFile(file, 'utf8').catch((error: unknown) => {
    if (isObject(error) && error['code'] === 'ENOENT') return undefined;
    throw error;
  });
  if (text !== undefined && text.trim() !== '') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new ModelConfigError(
        409,
        `${file} is not valid JSON. Fix it by hand first; it was left unchanged.`,
      );
    }
    if (!isObject(parsed)) {
      throw new ModelConfigError(409, `${file} must contain a JSON object; it was left unchanged.`);
    }
    raw = parsed;
  }
  const next = update(raw);
  const valid = HarnessConfigSchema.safeParse(next);
  if (!valid.success) {
    const issue = valid.error.issues[0];
    throw new ModelConfigError(
      409,
      `${file} would not be a valid config (${issue?.path.join('.') ?? ''}: ${issue?.message ?? 'invalid'}); it was left unchanged.`,
    );
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFileAtomic(file, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
}

/**
 * The command that shows `file` in the system file manager (its folder when the
 * file doesn't exist). Fixed executables, no shell; the path is an argument.
 */
export function revealCommand(
  platform: NodeJS.Platform,
  file: string,
  exists: boolean,
): { command: string; args: string[] } {
  const folder = path.dirname(file);
  if (platform === 'darwin') return { command: 'open', args: exists ? ['-R', file] : [folder] };
  if (platform === 'win32')
    return { command: 'explorer.exe', args: exists ? [`/select,${file}`] : [folder] };
  return { command: 'xdg-open', args: [folder] };
}
