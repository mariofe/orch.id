/**
 * Base class for all errors raised by the harness. `code` is a stable,
 * machine-readable identifier; `message` is for humans.
 */
export class HarnessError extends Error {
  readonly code: string;

  constructor(code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = new.target.name;
    this.code = code;
  }
}

/** Raised when user-supplied or file-based configuration is invalid. */
export class ConfigError extends HarnessError {
  constructor(message: string, options?: ErrorOptions) {
    super('CONFIG_INVALID', message, options);
  }
}

/** Raised by intentionally unimplemented code paths (scaffolding). */
export class NotImplementedError extends HarnessError {
  constructor(feature: string) {
    super('NOT_IMPLEMENTED', `${feature} is not implemented yet`);
  }
}
