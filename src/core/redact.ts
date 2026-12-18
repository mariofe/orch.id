/**
 * Best-effort removal of credentials from text before it is logged, emitted
 * as an event or stored. Defence in depth: adapters should also avoid putting
 * secrets into captured output in the first place.
 */
const REDACTED = '[REDACTED]';

const PATTERNS: readonly RegExp[] = [
  // Anthropic / OpenAI style keys: sk-ant-..., sk-proj-..., sk-...
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  // Bearer / Basic authorization values.
  /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  // JSON Web Tokens and OAuth-style tokens.
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g,
  // GitHub tokens.
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  // PEM private keys (whole block).
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  // AWS access key ids, Google API keys, Slack and Stripe tokens.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{35}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_live_[A-Za-z0-9]{16,}/g,
  // Credentials embedded in URLs: scheme://user:password@host
  /(?<=:\/\/[^\s/:@]+:)[^\s/@]{3,}(?=@)/g,
];

/** `NAME=value`, `"name": "value"` or `name: value` where the name looks secret. */
const SECRET_ASSIGNMENT =
  /(["']?)([A-Za-z0-9_.-]*(?:api[_-]?key|access[_-]?key|private[_-]?key|token|secret|password|passwd|credential|authorization|client[_-]?secret)[A-Za-z0-9_.-]*)\1(\s*[:=]\s*)(["']?)([^\s"',;}]{4,})\4/gi;

export function redactSecrets(text: string): string {
  let result = text;
  for (const pattern of PATTERNS) {
    result = result.replace(pattern, (_match, scheme?: string) =>
      typeof scheme === 'string' && /^(bearer|basic)$/i.test(scheme)
        ? `${scheme} ${REDACTED}`
        : REDACTED,
    );
  }
  return result.replace(
    SECRET_ASSIGNMENT,
    (_m, q: string, name: string, sep: string, vq: string) =>
      `${q}${name}${q}${sep}${vq}${REDACTED}${vq}`,
  );
}
