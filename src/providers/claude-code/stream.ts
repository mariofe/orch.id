import { z } from 'zod';

import type { AgentProviderEvent } from '../../core/agent/events.js';
import type { TokenUsage } from '../../core/agent/response.js';
import type { ModelUsage, UsageBilling } from '../../core/agent/usage.js';

// Schemas cover only the fields the adapter uses; everything else is allowed
// through (`loose`) so new CLI versions adding fields don't break parsing.

const UsageSchema = z.looseObject({
  input_tokens: z.number(),
  output_tokens: z.number(),
  cache_read_input_tokens: z.number().optional(),
  cache_creation_input_tokens: z.number().optional(),
});

export const ClaudeResultSchema = z.looseObject({
  type: z.literal('result'),
  subtype: z.string(),
  uuid: z.string().optional(),
  is_error: z.boolean(),
  result: z.string().optional(),
  session_id: z.string().optional(),
  structured_output: z.unknown().optional(),
  usage: UsageSchema.optional(),
  total_cost_usd: z.number().optional(),
  api_error_status: z.number().nullable().optional(),
  permission_denials: z.array(z.unknown()).optional(),
});
export type ClaudeResult = z.infer<typeof ClaudeResultSchema>;

const InitSchema = z.looseObject({
  type: z.literal('system'),
  subtype: z.literal('init'),
  session_id: z.string(),
  model: z.string().optional(),
  /** "none" when signed in with a Claude subscription; otherwise where the API key came from. */
  apiKeySource: z.string().optional(),
});

const ApiRetrySchema = z.looseObject({
  type: z.literal('system'),
  subtype: z.literal('api_retry'),
  attempt: z.number().optional(),
  max_retries: z.number().optional(),
  error: z.string().optional(),
  error_status: z.number().nullable().optional(),
});

const AssistantSchema = z.looseObject({
  type: z.literal('assistant'),
  parent_tool_use_id: z.string().nullable().optional(),
  message: z.looseObject({
    content: z.array(z.looseObject({ type: z.string() })),
  }),
});

const RateLimitSchema = z.looseObject({
  type: z.literal('rate_limit_event'),
  rate_limit_info: z.looseObject({
    status: z.string(),
    rateLimitType: z.string().optional(),
  }),
});

const count = z.number().nonnegative().catch(0).default(0);
/**
 * One `modelUsage` entry. The CLI accumulates `modelUsage` (and `total_cost_usd`) per
 * session, restored on `--resume`; `model_usage_since_last_result` has the same shape
 * and covers only the turns since the previous result of this process.
 */
const ModelUsageEntrySchema = z.looseObject({
  inputTokens: count,
  outputTokens: count,
  cacheReadInputTokens: count,
  cacheCreationInputTokens: count,
  cacheCreationEphemeral1hInputTokens: z.number().nonnegative().optional().catch(undefined),
  costUSD: z.number().nonnegative().optional().catch(undefined),
  contextWindow: z.number().int().positive().optional().catch(undefined),
});
const ModelUsageSchema = z.record(z.string(), z.unknown());

const TextBlockSchema = z.looseObject({ type: z.literal('text'), text: z.string() });
const ToolUseBlockSchema = z.looseObject({
  type: z.literal('tool_use'),
  name: z.string(),
  input: z.unknown().optional(),
});

/**
 * Incremental parser for `claude -p --output-format stream-json --verbose`.
 * Feed it stdout lines; it emits normalised events and keeps the final state.
 */
export class ClaudeStreamParser {
  sessionId: string | undefined;
  #model: string | undefined;
  #billing: UsageBilling | undefined;
  /** `result` messages already taken, by uuid: a repeated line is not counted again. */
  readonly #seenResults = new Set<string>();
  /** This call's own usage: the sum of each result's `model_usage_since_last_result`. */
  readonly #callModels = new Map<string, ModelUsage>();
  /** False once a result lacks `model_usage_since_last_result` (older CLIs). */
  #callUsageComplete = true;
  /** The last `result` message (a task notification may start another turn). */
  result: ClaudeResult | undefined;
  /** Lines that were not JSON, e.g. plain-text errors printed before the stream. */
  readonly nonJsonLines: string[] = [];
  /** `result`-typed lines that did not match the expected shape. */
  invalidResultCount = 0;
  /** Most recent retryable API error reported by `api_retry` events. */
  lastApiRetryError: string | undefined;

  constructor(private readonly emit: (event: AgentProviderEvent) => void) {}

  get usage(): TokenUsage | undefined {
    const call =
      this.#callUsageComplete && this.#callModels.size > 0
        ? [...this.#callModels.values()]
        : undefined;
    return this.result && normalizeClaudeUsage(this.result, this.#model, this.#billing, call);
  }

  push(line: string): void {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;

    let json: unknown;
    try {
      json = JSON.parse(trimmed);
    } catch {
      this.nonJsonLines.push(trimmed);
      return;
    }
    if (typeof json !== 'object' || json === null || !('type' in json)) return;

    switch (json.type) {
      case 'result': {
        const parsed = ClaudeResultSchema.safeParse(json);
        if (!parsed.success) {
          this.invalidResultCount += 1;
          return;
        }
        if (parsed.data.uuid !== undefined) {
          if (this.#seenResults.has(parsed.data.uuid)) return;
          this.#seenResults.add(parsed.data.uuid);
        }
        // A later result (a task notification can start another turn) carries totals
        // that include the earlier ones: replace, never add. Its increments do add up.
        this.result = parsed.data;
        const since = parseModelUsage(parsed.data['model_usage_since_last_result']);
        if (since === undefined) this.#callUsageComplete = false;
        else
          for (const m of since)
            this.#callModels.set(m.model, addModel(this.#callModels.get(m.model), m));
        if (parsed.data.session_id !== undefined) this.sessionId = parsed.data.session_id;
        const usage = this.usage;
        if (usage) this.emit({ type: 'usage', usage });
        for (const denial of parsed.data.permission_denials ?? []) {
          this.emit({
            type: 'diagnostic',
            level: 'warn',
            message: `Permission denied: ${describeDenial(denial)}`,
          });
        }
        return;
      }
      case 'system':
        this.#system(json);
        return;
      case 'assistant':
        this.#assistant(json);
        return;
      case 'rate_limit_event': {
        const parsed = RateLimitSchema.safeParse(json);
        if (parsed.success && parsed.data.rate_limit_info.status !== 'allowed') {
          const info = parsed.data.rate_limit_info;
          this.emit({
            type: 'diagnostic',
            level: 'warn',
            message: `Rate limit status: ${info.status}${info.rateLimitType ? ` (${info.rateLimitType})` : ''}`,
          });
        }
        return;
      }
      default:
        return;
    }
  }

  #system(json: unknown): void {
    const init = InitSchema.safeParse(json);
    if (init.success) {
      this.#model = init.data.model;
      if (init.data.apiKeySource !== undefined)
        this.#billing = init.data.apiKeySource === 'none' ? 'subscription' : 'api-key';
      if (this.sessionId !== init.data.session_id) {
        this.sessionId = init.data.session_id;
        this.emit({ type: 'session', sessionId: init.data.session_id });
      }
      return;
    }
    const retry = ApiRetrySchema.safeParse(json);
    if (retry.success) {
      const { attempt, max_retries: max, error, error_status: status } = retry.data;
      this.lastApiRetryError = error ?? (status == null ? undefined : `HTTP ${status}`);
      this.emit({
        type: 'diagnostic',
        level: 'warn',
        message: `API retry ${attempt ?? '?'}/${max ?? '?'}: ${this.lastApiRetryError ?? 'unknown error'}`,
      });
    }
  }

  #assistant(json: unknown): void {
    const parsed = AssistantSchema.safeParse(json);
    // Only the main conversation; subagent traffic has a parent_tool_use_id.
    if (!parsed.success || (parsed.data.parent_tool_use_id ?? null) !== null) return;
    for (const block of parsed.data.message.content) {
      const text = TextBlockSchema.safeParse(block);
      if (text.success) {
        if (text.data.text.length > 0) this.emit({ type: 'text', text: text.data.text });
        continue;
      }
      const tool = ToolUseBlockSchema.safeParse(block);
      if (tool.success) {
        this.emit({ type: 'tool-call', toolName: tool.data.name, input: tool.data.input });
      }
    }
  }
}

/** Per-model usage entries; undefined when the field is absent or not an object. */
function parseModelUsage(value: unknown): ModelUsage[] | undefined {
  const raw = ModelUsageSchema.safeParse(value);
  if (!raw.success) return undefined;
  const models: ModelUsage[] = [];
  for (const [name, entry] of Object.entries(raw.data)) {
    const parsed = ModelUsageEntrySchema.safeParse(entry);
    if (!parsed.success) continue;
    const e = parsed.data;
    const tokens =
      e.inputTokens + e.outputTokens + e.cacheReadInputTokens + e.cacheCreationInputTokens;
    // Entries without counts (only a context window) are not usage.
    if (tokens === 0 && e.costUSD === undefined) continue;
    models.push({
      model: name,
      inputTokens: e.inputTokens,
      outputTokens: e.outputTokens,
      cacheReadInputTokens: e.cacheReadInputTokens,
      cacheCreationInputTokens: e.cacheCreationInputTokens,
      ...(e.cacheCreationEphemeral1hInputTokens !== undefined && {
        cacheCreation1hInputTokens: e.cacheCreationEphemeral1hInputTokens,
      }),
      ...(e.costUSD !== undefined && { costUsd: e.costUSD }),
    });
  }
  return models;
}

function addModel(a: ModelUsage | undefined, b: ModelUsage): ModelUsage {
  if (!a) return b;
  const oneHour =
    a.cacheCreation1hInputTokens === undefined && b.cacheCreation1hInputTokens === undefined
      ? undefined
      : (a.cacheCreation1hInputTokens ?? 0) + (b.cacheCreation1hInputTokens ?? 0);
  const cost =
    a.costUsd === undefined || b.costUsd === undefined ? undefined : a.costUsd + b.costUsd;
  return {
    model: a.model,
    inputTokens: a.inputTokens + b.inputTokens,
    outputTokens: a.outputTokens + b.outputTokens,
    cacheReadInputTokens: a.cacheReadInputTokens + b.cacheReadInputTokens,
    cacheCreationInputTokens: a.cacheCreationInputTokens + b.cacheCreationInputTokens,
    ...(oneHour !== undefined && { cacheCreation1hInputTokens: oneHour }),
    ...(cost !== undefined && { costUsd: cost }),
  };
}

/**
 * Claude reports uncached input separately; `inputTokens` here is the total.
 *
 * `total_cost_usd` and `modelUsage` are session totals: the CLI restores them on
 * `--resume` (verified with 2.1.348), so they are reported as `session`, never as the
 * call's cost. The call's own usage comes from `model_usage_since_last_result`, summed
 * over the call's results (`attribution: 'provider'`). CLIs without that field leave
 * the engine to subtract the session's previous totals. `usage` covers the last turn
 * only (`turnTokens`).
 */
function normalizeClaudeUsage(
  result: ClaudeResult,
  model: string | undefined,
  billing: UsageBilling | undefined,
  call: ModelUsage[] | undefined,
): TokenUsage | undefined {
  const usage = result.usage;
  const sessionModels = parseModelUsage(result['modelUsage']) ?? [];
  const rawUsage = ModelUsageSchema.safeParse(result['modelUsage']).data ?? {};
  let window: number | undefined;
  for (const [name, value] of Object.entries(rawUsage)) {
    const contextWindow = ModelUsageEntrySchema.safeParse(value).data?.contextWindow;
    if (contextWindow !== undefined && (name === model || Object.keys(rawUsage).length === 1))
      window = contextWindow;
  }
  const own = call?.every((m) => m.costUsd !== undefined) ? call : undefined;
  const models = own ?? sessionModels;
  if (!usage && models.length === 0) return undefined;
  const turnCacheRead = usage?.cache_read_input_tokens ?? 0;
  const turnCacheCreation = usage?.cache_creation_input_tokens ?? 0;
  const turnTokens = usage
    ? usage.input_tokens + usage.output_tokens + turnCacheRead + turnCacheCreation
    : undefined;
  const sum = (
    key: 'inputTokens' | 'outputTokens' | 'cacheReadInputTokens' | 'cacheCreationInputTokens',
  ) => models.reduce((total, m) => total + m[key], 0);
  const totals =
    models.length > 0
      ? {
          cacheRead: sum('cacheReadInputTokens'),
          cacheCreation: sum('cacheCreationInputTokens'),
          input: sum('inputTokens'),
          output: sum('outputTokens'),
        }
      : {
          cacheRead: turnCacheRead,
          cacheCreation: turnCacheCreation,
          input: usage?.input_tokens ?? 0,
          output: usage?.output_tokens ?? 0,
        };
  const costUsd = own
    ? own.reduce((total, m) => total + (m.costUsd ?? 0), 0)
    : result.total_cost_usd;
  return {
    ...(window !== undefined && { contextWindowTokens: window }),
    inputTokens: totals.input + totals.cacheRead + totals.cacheCreation,
    outputTokens: totals.output,
    cacheReadInputTokens: totals.cacheRead,
    cacheCreationInputTokens: totals.cacheCreation,
    ...(costUsd !== undefined && { costUsd }),
    ...(models.length > 0 && { models }),
    ...(sessionModels.length > 0 && {
      session: {
        ...(result.total_cost_usd !== undefined && { costUsd: result.total_cost_usd }),
        models: sessionModels,
        ...(turnTokens !== undefined && { turnTokens }),
      },
    }),
    ...(own && { attribution: 'provider' as const }),
    ...(billing && { billing }),
  };
}

function describeDenial(denial: unknown): string {
  if (typeof denial === 'object' && denial !== null && 'tool_name' in denial) {
    return String(denial.tool_name);
  }
  return 'tool call';
}
