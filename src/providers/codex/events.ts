import { z } from 'zod';

import type { AgentProviderEvent } from '../../core/agent/events.js';
import type { TokenUsage } from '../../core/agent/response.js';

const ThreadStartedSchema = z.looseObject({
  type: z.literal('thread.started'),
  thread_id: z.string(),
});

const TurnCompletedSchema = z.looseObject({
  type: z.literal('turn.completed'),
  usage: z
    .looseObject({
      input_tokens: z.number(),
      cached_input_tokens: z.number().optional(),
      output_tokens: z.number(),
    })
    .optional(),
});

const TurnFailedSchema = z.looseObject({
  type: z.literal('turn.failed'),
  error: z.looseObject({ message: z.string() }).optional(),
});

const ErrorEventSchema = z.looseObject({ type: z.literal('error'), message: z.string() });

const ItemEventSchema = z.looseObject({
  type: z.enum(['item.started', 'item.updated', 'item.completed']),
  item: z.looseObject({ id: z.string().optional(), type: z.string() }),
});

const AgentMessageSchema = z.looseObject({
  type: z.literal('agent_message'),
  text: z.string(),
  phase: z.string().optional(),
});

const CommandSchema = z.looseObject({ type: z.literal('command_execution'), command: z.string() });
const ErrorItemSchema = z.looseObject({ type: z.literal('error'), message: z.string() });

/** Item types reported as tool calls when they start (or complete, if never started). */
const TOOL_ITEM_TYPES = new Set([
  'command_execution',
  'file_change',
  'mcp_tool_call',
  'web_search',
]);

/**
 * Incremental parser for `codex exec --json` (JSONL). Feed it stdout lines;
 * it emits normalised events and keeps the final state.
 */
export class CodexEventParser {
  threadId: string | undefined;
  /** Last agent message marked as the final answer, else the last agent message. */
  #finalAnswer: string | undefined;
  #lastMessage: string | undefined;
  #usage: { input: number; cached: number; output: number } | undefined;
  turnFailedMessage: string | undefined;
  lastErrorMessage: string | undefined;
  completedTurns = 0;
  readonly nonJsonLines: string[] = [];
  readonly #announcedItems = new Set<string>();

  constructor(private readonly emit: (event: AgentProviderEvent) => void) {}

  get finalMessage(): string | undefined {
    return this.#finalAnswer ?? this.#lastMessage;
  }

  get usage(): TokenUsage | undefined {
    if (!this.#usage) return undefined;
    // Codex's input_tokens already include cached tokens.
    return {
      inputTokens: this.#usage.input,
      outputTokens: this.#usage.output,
      cacheReadInputTokens: this.#usage.cached,
    };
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
      case 'thread.started': {
        const parsed = ThreadStartedSchema.safeParse(json);
        if (parsed.success && parsed.data.thread_id !== this.threadId) {
          this.threadId = parsed.data.thread_id;
          this.emit({ type: 'session', sessionId: parsed.data.thread_id });
        }
        return;
      }
      case 'turn.completed': {
        const parsed = TurnCompletedSchema.safeParse(json);
        if (!parsed.success) return;
        this.completedTurns += 1;
        const u = parsed.data.usage;
        if (u) {
          const prev = this.#usage ?? { input: 0, cached: 0, output: 0 };
          this.#usage = {
            input: prev.input + u.input_tokens,
            cached: prev.cached + (u.cached_input_tokens ?? 0),
            output: prev.output + u.output_tokens,
          };
          const usage = this.usage;
          if (usage) this.emit({ type: 'usage', usage });
        }
        return;
      }
      case 'turn.failed': {
        const parsed = TurnFailedSchema.safeParse(json);
        const message = parsed.success ? parsed.data.error?.message : undefined;
        this.turnFailedMessage =
          message === undefined ? 'Codex turn failed' : unwrapApiError(message);
        return;
      }
      case 'error': {
        const parsed = ErrorEventSchema.safeParse(json);
        if (parsed.success) {
          this.lastErrorMessage = unwrapApiError(parsed.data.message);
          this.emit({ type: 'diagnostic', level: 'warn', message: this.lastErrorMessage });
        }
        return;
      }
      case 'item.started':
      case 'item.updated':
      case 'item.completed':
        this.#item(json);
        return;
      default:
        return;
    }
  }

  #item(json: unknown): void {
    const parsed = ItemEventSchema.safeParse(json);
    if (!parsed.success) return;
    const { type: eventType, item } = parsed.data;

    if (item.type === 'agent_message' && eventType === 'item.completed') {
      const message = AgentMessageSchema.safeParse(item);
      if (!message.success) return;
      this.#lastMessage = message.data.text;
      if (message.data.phase === 'final_answer') this.#finalAnswer = message.data.text;
      if (message.data.text.length > 0) this.emit({ type: 'text', text: message.data.text });
      return;
    }

    if (item.type === 'error' && eventType === 'item.completed') {
      const error = ErrorItemSchema.safeParse(item);
      if (error.success)
        this.emit({ type: 'diagnostic', level: 'warn', message: error.data.message });
      return;
    }

    if (TOOL_ITEM_TYPES.has(item.type) && eventType !== 'item.updated') {
      const key = item.id ?? `${item.type}:${String(this.#announcedItems.size)}`;
      if (this.#announcedItems.has(key)) return;
      this.#announcedItems.add(key);
      const command = CommandSchema.safeParse(item);
      this.emit({
        type: 'tool-call',
        toolName: item.type,
        input: command.success ? { command: command.data.command } : stripMeta(item),
      });
    }
  }
}

/**
 * Codex sometimes forwards the raw API error body as the message, e.g.
 * `{"type":"error","error":{"message":"...","code":"..."},"status":400}`.
 * Returns `message (code, HTTP status)` for those, the input otherwise.
 */
export function unwrapApiError(message: string): string {
  if (!message.trimStart().startsWith('{')) return message;
  const parsed = ApiErrorBodySchema.safeParse(safeJsonParse(message));
  if (!parsed.success) return message;
  const { error, status } = parsed.data;
  const meta = [error.code, status === undefined ? undefined : `HTTP ${String(status)}`]
    .filter((part) => part !== undefined && part !== null)
    .join(', ');
  return meta ? `${error.message} (${meta})` : error.message;
}

const ApiErrorBodySchema = z.looseObject({
  error: z.looseObject({ message: z.string(), code: z.string().nullable().optional() }),
  status: z.number().optional(),
});

function safeJsonParse(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function stripMeta(item: Record<string, unknown>): Record<string, unknown> {
  const { id: _id, type: _type, status: _status, ...rest } = item;
  return rest;
}
