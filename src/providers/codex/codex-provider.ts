import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { AgentExecutionError } from '../../core/agent/errors.js';
import type {
  AgentCapabilities,
  AgentProvider,
  AgentRunContext,
  ProviderHealth,
  ProviderUsageWindow,
} from '../../core/agent/provider.js';
import type { AgentRequest, ReasoningEffort } from '../../core/agent/request.js';
import type { AgentResponse } from '../../core/agent/response.js';
import { redactSecrets } from '../../core/redact.js';
import { ProcessSpawnError } from '../../infrastructure/process/execa-process-runner.js';
import type { ProcessResult, ProcessRunner } from '../../infrastructure/process/process-runner.js';
import { missingFlags, parseVersion, quickRun } from '../shared/cli-health.js';
import { summarizeStderr } from '../shared/process-output.js';
import {
  abortedResponse,
  classifiedFailure,
  failureResponse,
  responseBase,
  wasAborted,
} from '../shared/responses.js';
import { assertNoBypassFlags } from '../shared/safety.js';
import { readCodexUsageLimits } from './account-usage.js';
import {
  assertOnlyEffortOverride,
  buildCodexArgs,
  CODEX_EXEC_REQUIRED_FLAGS,
  CODEX_REASONING_EFFORTS,
  CODEX_RESUME_REQUIRED_FLAGS,
} from './args.js';
import { CodexEventParser } from './events.js';

export interface CodexProviderOptions {
  readonly processRunner: ProcessRunner;
  /** Defaults to `codex` on PATH. */
  readonly executable?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultModel?: string;
  readonly defaultEffort?: ReasoningEffort;
  /** Pass `--skip-git-repo-check`. Off by default. */
  readonly skipGitRepoCheck?: boolean;
}

const UNTRUSTED_DIRECTORY = /not inside a trusted directory|skip-git-repo-check/i;
const APPROVAL_REJECTED =
  /codex_app_server::bespoke_event_handling: client approval request failed|codex_core::tools::router: error=exec_command failed: CreateProcess.*Rejected\(\\?"approval request failed\\?"\)/;

/**
 * Adapter for `codex exec`, using the user's existing Codex login (ChatGPT
 * account or a key stored via `codex login`).
 */
export class CodexProvider implements AgentProvider {
  readonly id = 'codex';
  readonly displayName = 'Codex CLI';
  readonly capabilities: AgentCapabilities = {
    modelSelection: true,
    sessionResume: true,
    structuredOutput: true,
    writeMode: true,
    streaming: true,
    tokenUsage: true,
    reasoningEfforts: CODEX_REASONING_EFFORTS,
  };
  readonly defaultTimeoutMs: number | undefined;
  /** The model for requests without one; changeable at runtime (e.g. from the dashboard). */
  defaultModel: string | undefined;
  /** The effort for requests without one; changeable at runtime too. */
  defaultEffort: ReasoningEffort | undefined;
  readonly #executable: string;

  constructor(private readonly options: CodexProviderOptions) {
    this.#executable = options.executable ?? 'codex';
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.defaultModel = options.defaultModel;
    this.defaultEffort = options.defaultEffort;
  }

  async run(request: AgentRequest, context: AgentRunContext): Promise<AgentResponse> {
    // --output-schema takes a file path, so the schema goes to a private temp dir.
    const schemaDir = context.outputJsonSchema
      ? await mkdtemp(path.join(tmpdir(), 'harness-codex-'))
      : undefined;
    try {
      let outputSchemaPath: string | undefined;
      if (schemaDir && context.outputJsonSchema) {
        outputSchemaPath = path.join(schemaDir, 'output-schema.json');
        await writeFile(outputSchemaPath, JSON.stringify(context.outputJsonSchema), {
          mode: 0o600,
        });
      }
      return await this.#run(request, context, outputSchemaPath);
    } finally {
      if (schemaDir) await rm(schemaDir, { recursive: true, force: true });
    }
  }

  async #run(
    request: AgentRequest,
    context: AgentRunContext,
    outputSchemaPath: string | undefined,
  ): Promise<AgentResponse> {
    const args = buildCodexArgs(request, {
      skipGitRepoCheck: this.options.skipGitRepoCheck ?? false,
      ...(this.defaultModel !== undefined && { defaultModel: this.defaultModel }),
      ...(this.defaultEffort !== undefined && { defaultEffort: this.defaultEffort }),
      ...(outputSchemaPath !== undefined && { outputSchemaPath }),
    });
    assertNoBypassFlags(args);
    assertOnlyEffortOverride(args);

    const parser = new CodexEventParser((event) => {
      context.emit(event);
    });

    let approvalReported = false;
    let result: ProcessResult;
    try {
      result = await this.options.processRunner.run({
        command: this.#executable,
        args,
        cwd: request.workingDirectory,
        input: request.prompt,
        signal: context.signal,
        onStdoutLine: (line) => {
          parser.push(line);
        },
        onStderrLine: (line) => {
          const text = line.trim();
          if (text.length === 0 || text === 'Reading additional input from stdin...') return;
          if (APPROVAL_REJECTED.test(text)) {
            if (!approvalReported) {
              approvalReported = true;
              context.emit({
                type: 'diagnostic',
                level: 'warn',
                message:
                  'Codex blocked a command that needed approval. Run browser or local server checks as approved project validation commands.',
              });
            }
            return;
          }
          context.emit({
            type: 'diagnostic',
            level: /\b(ERROR|WARN(ING)?)\b/.test(text) ? 'warn' : 'info',
            message: redactSecrets(text),
          });
        },
      });
    } catch (error) {
      if (error instanceof ProcessSpawnError) {
        throw new AgentExecutionError(
          'PROVIDER_UNAVAILABLE',
          `Codex CLI "${this.#executable}" could not be started. Is it installed and on PATH? (configure providers.codex.executable otherwise)`,
          { cause: error },
        );
      }
      throw error;
    }

    return this.#toResponse(result, parser, context);
  }

  #toResponse(
    result: ProcessResult,
    parser: CodexEventParser,
    context: AgentRunContext,
  ): AgentResponse {
    const output = parser.finalMessage ?? '';
    const base = responseBase(this.id, result, {
      output,
      sessionId: parser.threadId,
      usage: parser.usage,
    });

    if (wasAborted(result, context.signal)) return abortedResponse(base, context.signal);

    const failed = result.exitCode !== 0 || parser.turnFailedMessage !== undefined;
    if (failed) {
      const message =
        parser.turnFailedMessage ??
        parser.lastErrorMessage ??
        (summarizeStderr(result.stderr) ||
          parser.nonJsonLines.join('\n').trim() ||
          `Codex exited with code ${result.exitCode ?? 'unknown'}`);
      if (UNTRUSTED_DIRECTORY.test(message) || UNTRUSTED_DIRECTORY.test(result.stderr)) {
        return failureResponse(
          base,
          'PROVIDER_FAILURE',
          'Codex refuses to run outside a Git repository or trusted directory. Run it in a Git repository, or set providers.codex.skipGitRepoCheck to true.',
          { details: { reason: 'untrusted-directory' } },
        );
      }
      return classifiedFailure(base, message);
    }

    if (parser.finalMessage === undefined) {
      return failureResponse(
        base,
        'INVALID_RESPONSE',
        parser.completedTurns > 0
          ? 'Codex completed without an agent message'
          : 'Codex exited without emitting any turn events',
      );
    }

    if (context.outputJsonSchema) {
      try {
        return { ...base, status: 'succeeded', structuredOutput: JSON.parse(output) as unknown };
      } catch {
        return failureResponse(base, 'INVALID_OUTPUT', 'Codex final answer is not valid JSON');
      }
    }
    return { ...base, status: 'succeeded' };
  }

  readUsageLimits(signal?: AbortSignal): Promise<readonly ProviderUsageWindow[]> {
    return readCodexUsageLimits(this.options.processRunner, this.#executable, signal);
  }

  async checkHealth(signal?: AbortSignal): Promise<ProviderHealth> {
    const runner = this.options.processRunner;
    const exe = this.#executable;
    const problems: string[] = [];

    const versionRun = await quickRun(runner, exe, ['--version'], signal);
    if (versionRun.kind === 'missing' || versionRun.exitCode !== 0) {
      return {
        providerId: this.id,
        installed: false,
        authenticated: undefined,
        available: false,
        problems: [
          versionRun.kind === 'missing'
            ? `"${exe}" not found on PATH. Install the Codex CLI or set providers.codex.executable.`
            : `"${exe} --version" failed: ${summarizeStderr(versionRun.stderr)}`,
        ],
      };
    }
    const version = parseVersion(versionRun.stdout);

    for (const [args, flags] of [
      [['exec', '--help'], CODEX_EXEC_REQUIRED_FLAGS],
      [['exec', 'resume', '--help'], CODEX_RESUME_REQUIRED_FLAGS],
    ] as const) {
      const help = await quickRun(runner, exe, args, signal);
      if (help.kind !== 'ran') continue;
      const missing = missingFlags(help.stdout, flags);
      if (missing.length > 0) {
        problems.push(
          `"codex ${args.slice(0, -1).join(' ')}" lacks required flags (${missing.join(', ')}); update with "codex update".`,
        );
      }
    }

    // `codex login status` exits 0 when logged in. Only the auth *kind* is
    // derived from its output; the text itself is never shown (it may contain
    // a partially masked key).
    let authenticated: boolean | undefined;
    let authMethod: string | undefined;
    const login = await quickRun(runner, exe, ['login', 'status'], signal);
    if (login.kind === 'ran' && !login.timedOut) {
      authenticated = login.exitCode === 0;
      const text = `${login.stdout}\n${login.stderr}`;
      if (authenticated) {
        authMethod = /chatgpt/i.test(text)
          ? 'chatgpt'
          : /api key/i.test(text)
            ? 'api-key'
            : /access token/i.test(text)
              ? 'access-token'
              : undefined;
      } else {
        problems.push('Not logged in. Run "codex login".');
      }
    } else {
      problems.push('Could not determine login status ("codex login status").');
    }

    return {
      providerId: this.id,
      installed: true,
      ...(version !== undefined && { version }),
      authenticated,
      ...(authMethod !== undefined && { authMethod }),
      available: problems.length === 0 && authenticated === true,
      problems,
    };
  }
}
