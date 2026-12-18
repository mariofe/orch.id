import { redactSecrets } from '../core/redact.js';

/** Environment variable names whose values are treated as secrets. */
export const SENSITIVE_ENV_NAME =
  /(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|PASSPHRASE|CREDENTIAL|AUTH|COOKIE|SESSION|PRIVATE|SIGNATURE|DSN|CONNECTION_STRING|DATABASE_URL)/i;

/**
 * Removes credentials from text that goes into a prompt: known token shapes
 * (`redactSecrets`), secret-looking assignments, and the literal values of
 * sensitive environment variables in `env` (e.g. an API key echoed by a
 * test). Returns the text and how many replacements were made.
 */
export class ContextSanitizer {
  readonly #envValues: readonly string[];

  constructor(env: Readonly<Record<string, string | undefined>> = process.env) {
    this.#envValues = Object.entries(env)
      .flatMap(([name, value]) =>
        SENSITIVE_ENV_NAME.test(name) && value !== undefined && value.length >= 8 ? [value] : [],
      )
      .sort((a, b) => b.length - a.length);
  }

  sanitize(text: string): { text: string; redactions: number } {
    let redactions = 0;
    let result = text;
    for (const value of this.#envValues) {
      if (result.includes(value)) {
        redactions += result.split(value).length - 1;
        result = result.split(value).join('[REDACTED]');
      }
    }
    const before = countMarkers(result);
    result = redactSecrets(result);
    redactions += countMarkers(result) - before;
    return { text: result, redactions };
  }
}

function countMarkers(text: string): number {
  return text.split('[REDACTED]').length - 1;
}

/**
 * Repository files that are never read into context: credentials, keys and
 * environment files. Matched against the repository-relative path.
 */
const SENSITIVE_FILES: readonly RegExp[] = [
  /(^|\/)\.env(\..*)?$/i,
  /(^|\/)\.envrc$/i,
  /\.(pem|key|p12|pfx|jks|keystore|asc|gpg|kdbx)$/i,
  /(^|\/)id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/i,
  /(^|\/)\.(npmrc|pypirc|netrc|git-credentials|htpasswd|pgpass)$/i,
  /(^|\/)(credentials|secrets?)(\.[a-z]+)?$/i,
  /(^|\/)\.aws\/|(^|\/)\.ssh\/|(^|\/)\.gnupg\/|(^|\/)\.docker\/config\.json$/i,
  /service[-_]?account.*\.json$/i,
  /(^|\/)terraform\.tfstate(\.backup)?$/i,
  /(^|\/)\.harness\/.*trust/i,
];

export function isSensitivePath(relativePath: string): boolean {
  const normalized = relativePath.replace(/\\/g, '/');
  return SENSITIVE_FILES.some((pattern) => pattern.test(normalized));
}
