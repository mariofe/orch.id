import { z } from 'zod';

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
import { readOnlyClaudePrompt } from './read-only-skills.js';
import { buildClaudeArgs, CLAUDE_REASONING_EFFORTS, CLAUDE_REQUIRED_FLAGS } from './args.js';
import { readClaudeUsageLimits } from './account-usage.js';
import { ClaudeStreamParser } from './stream.js';

export interface ClaudeCodeProviderOptions {
  readonly processRunner: ProcessRunner;
  /** Defaults to `claude` on PATH. */
  readonly executable?: string;
  readonly defaultTimeoutMs?: number;
  readonly defaultModel?: string;
  readonly defaultEffort?: ReasoningEffort;
  /** Extra permission rules granted in write mode, e.g. `Bash(npm test)`. */
  readonly allowedTools?: readonly string[];
}

/** Only these fields of `claude auth status` are ever read; email/org are ignored. */
const AuthStatusSchema = z.looseObject({
  loggedIn: z.boolean(),
  authMethod: z.string().optional(),
  apiProvider: z.string().optional(),
});

/**
 * Adapter for the Claude Code CLI in print mode (`claude -p`), using the
 * user's existing Claude Code authentication (claude.ai login, API key or
 * cloud provider, whatever `claude` itself is configured with).
 */
export class ClaudeCodeProvider implements AgentProvider {
  readonly id = 'claude-code';
  readonly displayName = 'Claude Code CLI';
  readonly capabilities: AgentCapabilities = {
    modelSelection: true,
    sessionResume: true,
    structuredOutput: true,
    writeMode: true,
    streaming: true,
    tokenUsage: true,
    reasoningEfforts: CLAUDE_REASONING_EFFORTS,
  };
  readonly defaultTimeoutMs: number | undefined;
  /** The model for requests without one; changeable at runtime (e.g. from the dashboard). */
  defaultModel: string | undefined;
  /** The effort for requests without one; changeable at runtime too. */
  defaultEffort: ReasoningEffort | undefined;
  /** Extra permission rules for write mode; changeable at runtime (dashboard Settings). */
  allowedTools: readonly string[];
  readonly #executable: string;

  constructor(private readonly options: ClaudeCodeProviderOptions) {
    this.#executable = options.executable ?? 'claude';
    this.defaultTimeoutMs = options.defaultTimeoutMs;
    this.defaultModel = options.defaultModel;
    this.defaultEffort = options.defaultEffort;
    this.allowedTools = options.allowedTools ?? [];
  }

  async run(request: AgentRequest, context: AgentRunContext): Promise<AgentResponse> {
    const args = buildClaudeArgs(request, {
      allowedTools: this.allowedTools,
      ...(this.defaultModel !== undefined && { defaultModel: this.defaultModel }),
      ...(this.defaultEffort !== undefined && { defaultEffort: this.defaultEffort }),
      ...(context.outputJsonSchema && { outputJsonSchema: context.outputJsonSchema }),
    });
    assertNoBypassFlags(args);

    const parser = new ClaudeStreamParser((event) => {
      context.emit(event);
    });

    let result: ProcessResult;
    try {
      const input =
        request.mode === 'read-only'
          ? await readOnlyClaudePrompt(request.prompt, request.workingDirectory)
          : request.prompt;
      result = await this.options.processRunner.run({
        command: this.#executable,
        args,
        cwd: request.workingDirectory,
        input,
        signal: context.signal,
        onStdoutLine: (line) => {
          parser.push(line);
        },
        onStderrLine: (line) => {
          if (line.trim().length > 0) {
            context.emit({ type: 'diagnostic', level: 'info', message: redactSecrets(line) });
          }
        },
      });
    } catch (error) {
      if (error instanceof ProcessSpawnError) {
        throw new AgentExecutionError(
          'PROVIDER_UNAVAILABLE',
          `Claude Code CLI "${this.#executable}" could not be started. Is it installed and on PATH? (configure providers.claude-code.executable otherwise)`,
          { cause: error },
        );
      }
      throw error;
    }

    return this.#toResponse(result, parser, context.signal);
  }

  #toResponse(
    result: ProcessResult,
    parser: ClaudeStreamParser,
    signal: AbortSignal,
  ): AgentResponse {
    const final = parser.result;
    const base = responseBase(this.id, result, {
      output: final?.result ?? '',
      sessionId: parser.sessionId,
      usage: parser.usage,
    });

    if (wasAborted(result, signal)) return abortedResponse(base, signal);

    if (final) {
      if (!final.is_error && final.subtype === 'success') {
        return {
          ...base,
          status: 'succeeded',
          ...(final.structured_output !== undefined && {
            structuredOutput: final.structured_output,
          }),
        };
      }
      const details = { subtype: final.subtype, apiErrorStatus: final.api_error_status ?? null };
      if (final.subtype === 'error_max_structured_output_retries') {
        return failureResponse(
          base,
          'INVALID_OUTPUT',
          'Claude Code could not produce output matching the JSON schema',
          { details },
        );
      }
      const message = final.result ?? `Claude Code run ended with ${final.subtype}`;
      return classifiedFailure(base, message, final.api_error_status ?? undefined, details);
    }

    // No result message: the CLI failed before or outside the JSON stream.
    // `||` on purpose: empty strings fall through to the next source.
    const message =
      parser.nonJsonLines.join('\n').trim() ||
      summarizeStderr(result.stderr) ||
      (parser.lastApiRetryError ?? '');
    if (result.exitCode === 0) {
      return failureResponse(
        base,
        'INVALID_RESPONSE',
        parser.invalidResultCount > 0
          ? 'Claude Code returned a result message in an unexpected format'
          : 'Claude Code exited without a result message',
      );
    }
    return classifiedFailure(
      base,
      message || `Claude Code exited with code ${result.exitCode ?? 'unknown'}`,
    );
  }

  readUsageLimits(signal?: AbortSignal): Promise<readonly ProviderUsageWindow[]> {
    return readClaudeUsageLimits(this.options.processRunner, this.#executable, signal);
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
            ? `"${exe}" not found on PATH. Install Claude Code or set providers.claude-code.executable.`
            : `"${exe} --version" failed: ${summarizeStderr(versionRun.stderr)}`,
        ],
      };
    }
    const version = parseVersion(versionRun.stdout);

    const helpRun = await quickRun(runner, exe, ['--help'], signal);
    if (helpRun.kind === 'ran') {
      const missing = missingFlags(helpRun.stdout, CLAUDE_REQUIRED_FLAGS);
      if (missing.length > 0) {
        problems.push(
          `Installed Claude Code lacks required flags (${missing.join(', ')}); update it with "claude update".`,
        );
      }
    }

    let authenticated: boolean | undefined;
    let authMethod: string | undefined;
    const authRun = await quickRun(runner, exe, ['auth', 'status', '--json'], signal);
    if (authRun.kind === 'ran') {
      const parsed = parseJsonSafely(authRun.stdout, AuthStatusSchema);
      if (parsed) {
        authenticated = parsed.loggedIn;
        authMethod = parsed.authMethod ?? parsed.apiProvider;
        if (!parsed.loggedIn) problems.push('Not signed in. Run "claude auth login".');
      } else {
        problems.push('Could not determine authentication status ("claude auth status").');
      }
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

function parseJsonSafely<T>(text: string, schema: z.ZodType<T>): T | undefined {
  try {
    const parsed = schema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
