import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

import { z } from 'zod';

import { HarnessError } from '../core/errors.js';

import {
  formatCommand,
  ValidationCommandListSchema,
  type ValidationCommand,
  type ValidationCommandInput,
} from './commands.js';

/**
 * Where a plan's commands came from:
 * - `code`: written by the developer in workflow code (trusted by definition);
 * - `project-config`: a repository's `.harness/config.json` (untrusted);
 * - `suggested`: detected from repository files (untrusted).
 */
export type ValidationPlanSource = 'code' | 'project-config' | 'suggested' | 'benchmark';

/** Not exported: only this module can construct plans. */
const PLAN_TOKEN = Symbol('validation-plan');

interface PlanFields {
  readonly commands: readonly ValidationCommand[];
  readonly source: ValidationPlanSource;
  readonly failFast: boolean;
  readonly authorization: ValidationPlan['authorization'];
  readonly repositoryRoot?: string;
}

/**
 * An authorized, immutable list of validation commands. The runner only
 * executes `ValidationPlan` instances. They come from
 * `ValidationPlan.fromCode` (commands in your own code) or from
 * `authorizeValidation` (repository commands, trusted or approved).
 */
export class ValidationPlan {
  readonly commands: readonly ValidationCommand[];
  readonly source: ValidationPlanSource;
  readonly fingerprint: string;
  readonly failFast: boolean;
  /** How it was authorized. */
  readonly authorization: 'code' | 'trust-store' | 'approved';
  readonly #repositoryRoot: string | undefined;

  /** @internal Requires a module-private token; use `fromCode` or `authorizeValidation`. */
  constructor(token: symbol, fields: PlanFields) {
    if (token !== PLAN_TOKEN) throw new Error('Use ValidationPlan.fromCode or authorizeValidation');
    this.commands = Object.freeze(fields.commands.map((c) => deepFreeze(structuredClone(c))));
    this.source = fields.source;
    this.failFast = fields.failFast;
    this.authorization = fields.authorization;
    this.fingerprint = fingerprintCommands(this.commands, fields.repositoryRoot);
    this.#repositoryRoot = fields.repositoryRoot;
    Object.freeze(this);
  }

  /** Code plans apply anywhere. Repository plans stay bound to the approved repository. */
  appliesTo(repositoryRoot: string): boolean {
    return (
      this.#repositoryRoot === undefined || this.#repositoryRoot === path.resolve(repositoryRoot)
    );
  }

  /**
   * A narrower plan: some of these already-authorized commands (by id, in
   * plan order) and/or a different `failFast`. It can only remove commands,
   * never add or change one, so it keeps this plan's authorization.
   */
  select(options: {
    readonly only?: readonly string[];
    readonly failFast?: boolean;
  }): ValidationPlan {
    const only = options.only;
    if (only) {
      const known = new Set(this.commands.map((c) => c.id));
      const unknown = only.filter((id) => !known.has(id));
      if (unknown.length > 0) {
        throw new HarnessError(
          'UNKNOWN_VALIDATION_COMMAND',
          `Unknown validation command(s): ${unknown.join(', ')}. Configured: ${[...known].join(', ') || 'none'}`,
        );
      }
      if (only.length === 0) {
        throw new HarnessError(
          'UNKNOWN_VALIDATION_COMMAND',
          'Select at least one validation command',
        );
      }
    }
    return new ValidationPlan(PLAN_TOKEN, {
      commands: only ? this.commands.filter((c) => only.includes(c.id)) : this.commands,
      source: this.source,
      failFast: options.failFast ?? this.failFast,
      authorization: this.authorization,
      ...(this.#repositoryRoot !== undefined && { repositoryRoot: this.#repositoryRoot }),
    });
  }

  /**
   * Commands written in your own code. Do NOT pass commands read from a
   * repository here: use `authorizeValidation` for those.
   */
  static fromCode(
    commands: readonly ValidationCommandInput[],
    options: { failFast?: boolean } = {},
  ): ValidationPlan {
    return new ValidationPlan(PLAN_TOKEN, {
      commands: ValidationCommandListSchema.parse(commands),
      source: 'code',
      failFast: options.failFast ?? false,
      authorization: 'code',
    });
  }
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const inner of Object.values(value)) deepFreeze(inner);
    Object.freeze(value);
  }
  return value;
}

export function isValidationPlan(value: unknown): value is ValidationPlan {
  return value instanceof ValidationPlan;
}

/** Stable hash of the commands (and repository), used to remember approvals. */
export function fingerprintCommands(
  commands: readonly ValidationCommand[],
  repositoryRoot?: string,
): string {
  const canonical = JSON.stringify({
    repository: repositoryRoot === undefined ? null : path.resolve(repositoryRoot),
    commands: commands.map((c) => ({
      id: c.id,
      kind: c.kind,
      run: c.run,
      cwd: c.cwd ?? null,
      timeoutMs: c.timeoutMs ?? null,
      env: c.env
        ? Object.fromEntries(Object.entries(c.env).sort(([a], [b]) => a.localeCompare(b)))
        : null,
    })),
  });
  return `sha256:${createHash('sha256').update(canonical).digest('hex')}`;
}

export interface ValidationApprovalRequest {
  readonly repositoryRoot: string;
  readonly source: Exclude<ValidationPlanSource, 'code'>;
  /** Where the commands were read from, e.g. `abc123:.harness/config.json`. */
  readonly origin?: string;
  readonly fingerprint: string;
  readonly commands: readonly (ValidationCommand & { readonly display: string })[];
}

/** Must return exactly `true` to authorize. */
export type ValidationApprover = (request: ValidationApprovalRequest) => boolean | Promise<boolean>;

export type AuthorizationResult =
  | { readonly authorized: true; readonly plan: ValidationPlan }
  | {
      readonly authorized: false;
      readonly reason: 'no-commands' | 'not-approved';
      readonly request: ValidationApprovalRequest;
    };

/**
 * Authorizes commands that came from a repository. They are authorized if
 * the same commands for the same repository were approved before (trust
 * store), or if `approve` returns `true` (then remembered when `remember`).
 * Nothing is executed here.
 */
export async function authorizeValidation(options: {
  repositoryRoot: string;
  commands: readonly ValidationCommandInput[];
  source: Exclude<ValidationPlanSource, 'code'>;
  origin?: string;
  failFast?: boolean;
  trustStore?: ValidationTrustStore;
  approve?: ValidationApprover;
  /** Remember an approval in the trust store. Default true. */
  remember?: boolean;
}): Promise<AuthorizationResult> {
  const commands = ValidationCommandListSchema.parse(options.commands);
  const repositoryRoot = path.resolve(options.repositoryRoot);
  const fingerprint = fingerprintCommands(commands, repositoryRoot);
  const request: ValidationApprovalRequest = {
    repositoryRoot,
    source: options.source,
    ...(options.origin !== undefined && { origin: options.origin }),
    fingerprint,
    commands: commands.map((c) => ({ ...c, display: formatCommand(c) })),
  };
  if (commands.length === 0) return { authorized: false, reason: 'no-commands', request };

  const make = (authorization: 'trust-store' | 'approved') =>
    new ValidationPlan(PLAN_TOKEN, {
      commands,
      source: options.source,
      failFast: options.failFast ?? false,
      authorization,
      repositoryRoot,
    });

  if (await options.trustStore?.isTrusted(fingerprint)) {
    return { authorized: true, plan: make('trust-store') };
  }
  let approved = false;
  if (options.approve) {
    try {
      const answer: unknown = await options.approve(request);
      approved = answer === true;
    } catch {
      approved = false;
    }
  }
  if (!approved) return { authorized: false, reason: 'not-approved', request };
  if (options.remember !== false && options.trustStore) {
    await options.trustStore.trust({
      fingerprint,
      repositoryRoot,
      commands: request.commands.map((c) => c.display),
    });
  }
  return { authorized: true, plan: make('approved') };
}

export interface TrustedCommandSet {
  readonly fingerprint: string;
  readonly repositoryRoot: string;
  /** Display form, for review. */
  readonly commands: readonly string[];
  readonly approvedAt: string;
}

export interface ValidationTrustStore {
  isTrusted(fingerprint: string): Promise<boolean>;
  trust(entry: Omit<TrustedCommandSet, 'approvedAt'>): Promise<void>;
  revoke(fingerprint: string): Promise<boolean>;
  list(): Promise<readonly TrustedCommandSet[]>;
}

const TrustFileSchema = z.object({
  version: z.literal(1),
  trusted: z.array(
    z.object({
      fingerprint: z.string(),
      repositoryRoot: z.string(),
      commands: z.array(z.string()),
      approvedAt: z.string(),
    }),
  ),
});

/**
 * Approved command sets in a JSON file outside every repository (mode 0600),
 * so repository content can never mark itself trusted.
 */
export class FileValidationTrustStore implements ValidationTrustStore {
  constructor(
    readonly file: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!path.isAbsolute(file)) throw new Error('Trust store path must be absolute');
  }

  async isTrusted(fingerprint: string): Promise<boolean> {
    return (await this.list()).some((e) => e.fingerprint === fingerprint);
  }

  async trust(entry: Omit<TrustedCommandSet, 'approvedAt'>): Promise<void> {
    const entries = (await this.list()).filter((e) => e.fingerprint !== entry.fingerprint);
    entries.push({ ...entry, commands: [...entry.commands], approvedAt: this.now().toISOString() });
    await this.#write(entries);
  }

  async revoke(fingerprint: string): Promise<boolean> {
    const entries = await this.list();
    const kept = entries.filter((e) => e.fingerprint !== fingerprint);
    if (kept.length === entries.length) return false;
    await this.#write(kept);
    return true;
  }

  async list(): Promise<readonly TrustedCommandSet[]> {
    if (!existsSync(this.file)) return [];
    const parsed = TrustFileSchema.safeParse(JSON.parse(await readFile(this.file, 'utf8')));
    if (!parsed.success) throw new Error(`Corrupt validation trust store: ${this.file}`);
    return parsed.data.trusted;
  }

  async #write(trusted: readonly TrustedCommandSet[]): Promise<void> {
    await mkdir(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${String(process.pid)}.tmp`;
    await writeFile(temp, `${JSON.stringify({ version: 1, trusted }, null, 2)}\n`, { mode: 0o600 });
    await rename(temp, this.file);
    await chmod(this.file, 0o600).catch(() => undefined);
  }
}

/** For tests and short-lived processes. */
export class InMemoryValidationTrustStore implements ValidationTrustStore {
  readonly #entries = new Map<string, TrustedCommandSet>();
  isTrusted(fingerprint: string): Promise<boolean> {
    return Promise.resolve(this.#entries.has(fingerprint));
  }
  trust(entry: Omit<TrustedCommandSet, 'approvedAt'>): Promise<void> {
    this.#entries.set(entry.fingerprint, { ...entry, approvedAt: new Date().toISOString() });
    return Promise.resolve();
  }
  revoke(fingerprint: string): Promise<boolean> {
    return Promise.resolve(this.#entries.delete(fingerprint));
  }
  list(): Promise<readonly TrustedCommandSet[]> {
    return Promise.resolve([...this.#entries.values()]);
  }
}
