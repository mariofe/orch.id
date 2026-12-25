import { executeAgent } from '../../core/agent/execute.js';
import type { AgentExecutionEventListener } from '../../core/agent/events.js';
import type { AgentRegistry } from '../../core/agent/registry.js';
import type { ReasoningEffort } from '../../core/agent/request.js';
import type { AgentResponse } from '../../core/agent/response.js';
import { HarnessError } from '../../core/errors.js';
import type { Logger } from '../../core/logger.js';
import { collectTreeChanges } from '../../workspace/changes.js';
import type { FileChange } from '../../workspace/changes.js';
import type { GitClient } from '../../workspace/git.js';
import type { WorkspaceManager } from '../../workspace/manager.js';

export interface QuickEditRequest {
  /** Any directory inside the repository; the edit runs in its own checkout. */
  readonly repository: string;
  /** The agent the person chose. No fallback to another provider. */
  readonly providerId: string;
  readonly model?: string | undefined;
  /** Reasoning effort for this turn; the provider's default when absent. */
  readonly effort?: ReasoningEffort | undefined;
  /** What the person typed. */
  readonly prompt: string;
  /** Continue this provider session (a follow-up in the same quick-edit conversation). */
  readonly sessionId?: string | undefined;
  readonly signal?: AbortSignal | undefined;
  readonly onEvent?: AgentExecutionEventListener | undefined;
}

export interface QuickEditResult {
  readonly response: AgentResponse;
  readonly root: string;
  /** Branch checked out during the edit; undefined when HEAD is detached. */
  readonly branch: string | undefined;
  /** Files this edit changed (working state before → after), or null if Git couldn't tell. */
  readonly changes: readonly FileChange[] | null;
}

export class QuickEditError extends HarnessError {}

/**
 * Harness framing for a quick edit. The person's request follows as their own text:
 * they typed it, so it's not untrusted data.
 */
export const QUICK_EDIT_INSTRUCTIONS = [
  'You are making a quick edit in the Git repository in your working directory, on the branch that is checked out.',
  'Make the change the person asks for, directly in the files. Keep it focused on the request.',
  'Do not commit, push, switch or create branches, stash, reset, or discard changes: the person reviews and commits the result themselves.',
  'Files may already contain the person’s own uncommitted edits; keep them.',
  'Finish with a short summary of what you changed.',
].join('\n');

/**
 * One agent call in the repository's own checkout, on its current branch: no task,
 * no new branch, no validation, no commit. The agent runs in write mode, so this is
 * only for requests a person makes directly. Holds the checkout lease for the call,
 * so it never overlaps a task or a branch switch in the same checkout.
 */
export class QuickEditService {
  constructor(
    private readonly deps: {
      readonly agents: AgentRegistry;
      readonly workspaces: WorkspaceManager;
      readonly git: GitClient;
      readonly logger?: Logger;
    },
  ) {}

  async run(request: QuickEditRequest): Promise<QuickEditResult> {
    const provider = this.deps.agents.find(request.providerId);
    if (!provider) {
      throw new QuickEditError('PROVIDER_NOT_FOUND', `Unknown agent "${request.providerId}"`);
    }
    if (!provider.capabilities.writeMode) {
      throw new QuickEditError(
        'UNSUPPORTED_CAPABILITY',
        `${provider.displayName} can't edit files from orch.id`,
      );
    }
    return this.deps.workspaces.withRepositoryLease(request.repository, async (info) => {
      if (info.headCommit === undefined) {
        throw new QuickEditError('INVALID_STATE', `${info.root} has no commits yet`);
      }
      const before = await this.#tree(info.root);
      const response = await executeAgent(
        provider,
        {
          prompt: `${QUICK_EDIT_INSTRUCTIONS}\n\nRequest:\n${request.prompt.trim()}`,
          workingDirectory: info.root,
          mode: 'write',
          ...(request.model && { model: request.model }),
          ...(request.effort && { effort: request.effort }),
          ...(request.sessionId && { sessionId: request.sessionId }),
          ...(request.signal && { signal: request.signal }),
        },
        {
          ...(request.onEvent && { onEvent: request.onEvent }),
          ...(this.deps.logger && { logger: this.deps.logger }),
        },
      );
      const after = await this.#tree(info.root);
      const changes =
        before === null || after === null
          ? null
          : before === after
            ? []
            : (await collectTreeChanges(this.deps.git, info.root, before, after)).files;
      return { response, root: info.root, branch: info.branch, changes };
    });
  }

  /** The working state as a tree (`writeWorkingTree`: the real index is untouched). */
  async #tree(root: string): Promise<string | null> {
    try {
      return await this.deps.git.writeWorkingTree(root);
    } catch (error) {
      this.deps.logger?.warn('Could not snapshot the working tree', { error: String(error) });
      return null;
    }
  }
}
