import type { AgentErrorCode } from '../../core/agent/errors.js';

export interface ClassifiedError {
  readonly code: AgentErrorCode;
  readonly retryable: boolean;
}

interface Rule extends ClassifiedError {
  readonly pattern: RegExp;
}

/**
 * Message patterns observed from, or documented for, the Claude Code and Codex
 * CLIs. Order matters: the first match wins.
 */
const RULES: readonly Rule[] = [
  {
    // The CLI or API rejected the JSON Schema we generated from outputSchema.
    code: 'INVALID_REQUEST',
    retryable: false,
    pattern: /not a valid JSON Schema|invalid_json_schema|invalid schema for response_format/i,
  },
  {
    code: 'SESSION_UNAVAILABLE',
    retryable: false,
    pattern:
      /no conversation found|no rollout found|thread\/resume failed|session (?:id )?(?:\S+ )?not found/i,
  },
  {
    code: 'AUTHENTICATION_FAILED',
    retryable: false,
    pattern:
      /not logged in|please run \/login|login expired|invalid api key|invalid authentication|authentication[_ ]failed|unauthori[sz]ed|\b401\b|\b403\b|forbidden|apikeyhelper|token (?:has )?expired|log ?in again|codex login/i,
  },
  {
    // Rate limits, and used-up credits or plan allowances. Both mean "this
    // provider or model can't take work right now", which routing may hand to
    // another candidate before anything was changed.
    code: 'RATE_LIMITED',
    retryable: true,
    pattern:
      /rate[_ -]?limit|usage limit|session limit|weekly limit|hit your [\w .-]{1,30} limit|too many requests|\b429\b|limiting requests|quota|billing[_ ]error|insufficient[_ ]credits|credit balance|out of credits|no credits|credits? (?:are |have been |has been )?(?:exhausted|depleted|used up|run out)|purchase (?:more )?credits|spend(?:ing)? (?:cap|limit)/i,
  },
  {
    code: 'MODEL_UNAVAILABLE',
    retryable: false,
    pattern:
      /model[_ ]not[_ ]found|unrecognized[_ ]model|issue with the selected model|model\b.{0,80}\b(?:not found|not supported|not a recognized|does not exist|not available|doesn't recognize)|doesn't recognize the model/i,
  },
  {
    code: 'PROVIDER_FAILURE',
    retryable: true,
    pattern:
      /overloaded|\b529\b|\b50[0234]\b|internal server error|service unavailable|ECONNRESET|ETIMEDOUT|network error|stream disconnected/i,
  },
];

/** Classifies an error message (and optional HTTP status) from a CLI. */
export function classifyErrorMessage(message: string, httpStatus?: number): ClassifiedError {
  const byStatus = httpStatus === undefined ? undefined : classifyHttpStatus(httpStatus);
  if (byStatus) return byStatus;
  for (const rule of RULES) {
    if (rule.pattern.test(message)) return { code: rule.code, retryable: rule.retryable };
  }
  return { code: 'PROVIDER_FAILURE', retryable: false };
}

function classifyHttpStatus(status: number): ClassifiedError | undefined {
  if (status === 401 || status === 403) return { code: 'AUTHENTICATION_FAILED', retryable: false };
  if (status === 404) return { code: 'MODEL_UNAVAILABLE', retryable: false };
  if (status === 429) return { code: 'RATE_LIMITED', retryable: true };
  if (status === 529 || status >= 500) return { code: 'PROVIDER_FAILURE', retryable: true };
  return undefined;
}
