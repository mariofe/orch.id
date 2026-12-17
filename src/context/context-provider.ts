/**
 * Context management: gathers the information an agent needs about a target
 * repository (conventions files, relevant source, previous step outputs) and
 * shapes it into prompt material. Provisional port — refine when the first
 * workflow needs it.
 */
export interface ContextScope {
  /** Absolute path of the target repository. */
  readonly repositoryRoot: string;
}

export interface ContextFragment {
  /** Where the fragment came from, e.g. `file:AGENTS.md` or `step:plan`. */
  readonly source: string;
  readonly content: string;
}

export interface ContextProvider {
  readonly id: string;
  collect(scope: ContextScope): Promise<readonly ContextFragment[]>;
}
