import { z } from 'zod';

import type { AgentProviderEvent } from '../../core/agent/events.js';
import type { TokenUsage } from '../../core/agent/response.js';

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

const ModelWindowSchema = z.object({ contextWindow: z.number().int().positive() });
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
    return this.result && normalizeClaudeUsage(this.result, this.#model);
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
        this.result = parsed.data;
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

/** Claude reports uncached input separately; `inputTokens` is the total. */
function normalizeClaudeUsage(
  result: ClaudeResult,
  model: string | undefined,
): TokenUsage | undefined {
  const usage = result.usage;
  if (!usage) return undefined;
  const cacheRead = usage.cache_read_input_tokens ?? 0;
  const cacheCreation = usage.cache_creation_input_tokens ?? 0;
  const modelUsage = ModelUsageSchema.safeParse(result['modelUsage']).data;
  const entries = Object.values(modelUsage ?? {});
  const primary =
    (model === undefined ? undefined : modelUsage?.[model]) ??
    (entries.length === 1 ? entries[0] : undefined);
  const window = ModelWindowSchema.safeParse(primary).data?.contextWindow;
  return {
    ...(window !== undefined && { contextWindowTokens: window }),
    inputTokens: usage.input_tokens + cacheRead + cacheCreation,
    outputTokens: usage.output_tokens,
    cacheReadInputTokens: cacheRead,
    cacheCreationInputTokens: cacheCreation,
    ...(result.total_cost_usd !== undefined && { costUsd: result.total_cost_usd }),
  };
}

function describeDenial(denial: unknown): string {
  if (typeof denial === 'object' && denial !== null && 'tool_name' in denial) {
    return String(denial.tool_name);
  }
  return 'tool call';
}
