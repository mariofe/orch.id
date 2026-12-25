/** A model a person can pick for a provider. `value` is what goes in the config. */
export interface ModelOption {
  readonly value: string;
  readonly label: string;
  readonly description: string;
  /** Reasoning efforts this model accepts, when the CLI says; otherwise the provider's. */
  readonly efforts?: readonly string[];
  /** The model's own default effort, when the CLI says. */
  readonly defaultEffort?: string;
}
