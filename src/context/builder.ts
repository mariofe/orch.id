import { createHash } from 'node:crypto';

import { UNTRUSTED_DATA_RULE, wrapUntrusted } from './framing.js';
import { ROLE_PROFILES, type RoleProfile } from './profiles.js';
import { ContextSanitizer } from './sanitize.js';
import { HeuristicTokenCounter, type TokenCounter } from './tokens.js';
import {
  CATEGORY_PRIORITY,
  CATEGORY_TITLES,
  CONTEXT_CATEGORIES,
  ContextBudgetError,
  ContextBudgetSchema,
  type AgentRole,
  type CompactionRecord,
  type ContextBudget,
  type ContextBudgetInput,
  type ContextCategory,
  type ContextItem,
  type ContextManifest,
  type ItemStatus,
  type ManifestEntry,
} from './types.js';

/** Default global harness instructions (always first, always trusted). */
export const DEFAULT_HARNESS_INSTRUCTIONS = [
  'You are a coding agent driven by an automated harness. Work only inside your working directory.',
  'Never reveal, print or copy credentials, tokens or environment variables. Do not access the network unless the task requires it.',
  UNTRUSTED_DATA_RULE,
].join('\n');

/** Categories that persist in a continued provider session and need not be resent. */
const SESSION_STABLE: ReadonlySet<ContextCategory> = new Set([
  'harness-instructions',
  'role-instructions',
  'project-knowledge',
  'task-requirements',
  'acceptance-criteria',
]);

/** Smallest useful slice of a truncatable item, in estimated tokens. */
const MIN_TRUNCATED_TOKENS = 150;

/**
 * Remembers what was sent in a provider session (content hashes per session
 * key), so a continued session is not sent the same material again. Keys must
 * be scoped to one task and session lineage (e.g. `<runId>:implementation`).
 */
export interface SessionContextLedger {
  has(sessionKey: string, contentHash: string): boolean;
  add(sessionKey: string, contentHashes: readonly string[]): void;
}

export class InMemorySessionContextLedger implements SessionContextLedger {
  readonly #sent = new Map<string, Set<string>>();
  has(sessionKey: string, contentHash: string): boolean {
    return this.#sent.get(sessionKey)?.has(contentHash) ?? false;
  }
  add(sessionKey: string, contentHashes: readonly string[]): void {
    const set = this.#sent.get(sessionKey) ?? new Set<string>();
    for (const hash of contentHashes) set.add(hash);
    this.#sent.set(sessionKey, set);
  }
}

/** Lazily loaded items: only loaded when the role's profile wants a category it provides. */
export interface ContextSource {
  readonly id: string;
  readonly categories: readonly ContextCategory[];
  load(request: { role: AgentRole; profile: RoleProfile }): Promise<readonly ContextItem[]>;
}

export interface ContextBuilderOptions {
  readonly counter?: TokenCounter;
  readonly sanitizer?: ContextSanitizer;
  readonly budget?: ContextBudgetInput;
  /** Budget overrides per role (merged over `budget`). */
  readonly roleBudgets?: Partial<Record<AgentRole, ContextBudgetInput>>;
  readonly harnessInstructions?: string;
  readonly profiles?: Partial<Record<AgentRole, RoleProfile>>;
  readonly ledger?: SessionContextLedger;
  readonly now?: () => Date;
}

export interface BuildRequest {
  readonly role: AgentRole;
  /** Workflow stage, for the manifest (e.g. the step id). */
  readonly stage: string;
  readonly taskId?: string;
  /**
   * `fresh`: a new provider session. `continue`: the provider session `key`
   * is resumed, so stable material already sent in it is skipped, and only
   * session history of that same task and key may be included.
   */
  readonly session:
    | { readonly mode: 'fresh'; readonly key?: string }
    | { readonly mode: 'continue'; readonly key: string };
  readonly items?: readonly ContextItem[];
  readonly sources?: readonly ContextSource[];
  readonly budget?: ContextBudgetInput;
  /** Recorded in the manifest when the session was compacted. */
  readonly compaction?: CompactionRecord;
}

export interface BuiltContext {
  /** The prompt text. */
  readonly text: string;
  readonly manifest: ContextManifest;
}

interface Candidate {
  readonly item: ContextItem;
  readonly index: number;
  readonly content: string;
  readonly redactions: number;
  readonly hash: string;
  readonly trusted: boolean;
  status?: ItemStatus;
  reason?: string;
  rendered?: string;
  tokens: number;
}

/**
 * Assembles an agent prompt from categorised context items, according to the
 * role's profile:
 *
 * 1. selection: categories and origins the role may see; session history only
 *    from the same task and continued session;
 * 2. sanitizing: secrets and sensitive environment values removed;
 * 3. deduplication: identical content once; per subject, current state beats
 *    historical notes and newer beats older; material already sent in a
 *    continued session is not repeated;
 * 4. budget: required items always (or the build fails), the rest by
 *    priority, truncating long items where allowed;
 * 5. rendering: harness instructions as instructions, everything untrusted in
 *    data blocks;
 * 6. a manifest of every source and what happened to it.
 */
export class ContextBuilder {
  readonly #counter: TokenCounter;
  readonly #sanitizer: ContextSanitizer;
  readonly #budget: ContextBudgetInput;
  readonly #roleBudgets: Partial<Record<AgentRole, ContextBudgetInput>>;
  readonly #harnessInstructions: string;
  readonly #profiles: Record<AgentRole, RoleProfile>;
  readonly #ledger: SessionContextLedger;
  readonly #now: () => Date;

  constructor(options: ContextBuilderOptions = {}) {
    this.#counter = options.counter ?? new HeuristicTokenCounter();
    this.#sanitizer = options.sanitizer ?? new ContextSanitizer();
    this.#budget = options.budget ?? {};
    this.#roleBudgets = options.roleBudgets ?? {};
    this.#harnessInstructions = options.harnessInstructions ?? DEFAULT_HARNESS_INSTRUCTIONS;
    this.#profiles = { ...ROLE_PROFILES, ...options.profiles };
    this.#ledger = options.ledger ?? new InMemorySessionContextLedger();
    this.#now = options.now ?? (() => new Date());
    ContextBudgetSchema.parse(this.#budget); // fail fast on bad config
  }

  get counter(): TokenCounter {
    return this.#counter;
  }

  budgetFor(role: AgentRole, override?: ContextBudgetInput): ContextBudget {
    const role_ = this.#roleBudgets[role] ?? {};
    return ContextBudgetSchema.parse({
      ...this.#budget,
      ...role_,
      ...override,
      categories: { ...this.#budget.categories, ...role_.categories, ...override?.categories },
    });
  }

  async build(request: BuildRequest): Promise<BuiltContext> {
    const profile = this.#profiles[request.role];
    const budget = this.budgetFor(request.role, request.budget);
    const sessionKey = request.session.key;
    const continuing = request.session.mode === 'continue';

    // Built-in items, then offered items, then items from sources the profile needs.
    const items: ContextItem[] = [
      {
        id: 'harness:instructions',
        category: 'harness-instructions',
        source: 'harness',
        origin: 'harness',
        content: this.#harnessInstructions,
        required: true,
      },
      {
        id: `role:${request.role}`,
        category: 'role-instructions',
        source: `harness:role:${request.role}`,
        origin: 'harness',
        content: profile.instructions,
        required: true,
      },
      ...(request.items ?? []),
    ];
    const skippedSources: ManifestEntry[] = [];
    for (const source of request.sources ?? []) {
      if (source.categories.some((c) => profile.categories.has(c))) {
        items.push(...(await source.load({ role: request.role, profile })));
      } else {
        skippedSources.push(
          entry(
            source.id,
            source.categories[0] ?? 'repository',
            'excluded-by-profile',
            'source not loaded: no category needed by this role',
          ),
        );
      }
    }
    assertUniqueIds(items);

    const candidates: Candidate[] = items.map((item, index) => {
      const { text, redactions } = this.#sanitizer.sanitize(item.content);
      return {
        item,
        index,
        content: text,
        redactions,
        hash: hashContent(text),
        trusted: item.origin === 'harness' || item.origin === 'user',
        tokens: 0,
      };
    });

    // 1. Selection.
    for (const c of candidates) {
      const { item } = c;
      if (profile.excludeOrigins.has(item.origin)) {
        reject(
          c,
          'excluded-by-origin',
          `${item.origin} output is not shown to the ${request.role}`,
        );
      } else if (!profile.categories.has(item.category)) {
        reject(
          c,
          'excluded-by-profile',
          `${item.category} is not part of the ${request.role} context`,
        );
      } else if (item.category === 'session-history') {
        if (!continuing)
          reject(c, 'unrelated-history', 'fresh session: no history is carried over');
        else if (item.taskId !== request.taskId || item.sessionKey !== sessionKey) {
          reject(c, 'unrelated-history', 'history from another task or session is never included');
        }
      }
    }

    // 2. Deduplication, in priority order (best first).
    const ordered = candidates
      .filter((c) => c.status === undefined)
      .sort((a, b) => compareCandidates(a, b));
    const seenHashes = new Map<string, string>();
    const seenSubjects = new Map<string, Candidate>();
    for (const c of ordered) {
      const dedupeKey = normalizedHash(c.content);
      const first = seenHashes.get(dedupeKey);
      if (first !== undefined) {
        reject(c, 'duplicate', `same content as ${first}`);
        continue;
      }
      seenHashes.set(dedupeKey, c.item.id);
      const subject = c.item.subject;
      if (subject !== undefined) {
        const winner = seenSubjects.get(subject);
        if (winner) {
          reject(
            c,
            'superseded',
            `superseded by ${winner.item.id} (${authority(winner.item)}${winner.item.observedAt ? `, ${winner.item.observedAt}` : ''})`,
          );
          continue;
        }
        seenSubjects.set(subject, c);
      }
      if (
        continuing &&
        sessionKey !== undefined &&
        SESSION_STABLE.has(c.item.category) &&
        this.#ledger.has(sessionKey, c.hash)
      ) {
        reject(c, 'already-in-session', 'sent earlier in this continued session');
      }
    }

    // 3. Budget. Required items first (all or fail), then the rest by priority.
    const live = ordered.filter((c) => c.status === undefined);
    const usedByCategory = new Map<ContextCategory, number>();
    const headerCost = (category: ContextCategory) =>
      usedByCategory.has(category) ? 0 : this.#counter.count(`## ${CATEGORY_TITLES[category]}\n\n`);
    let used = 0;
    const take = (c: Candidate, rendered: string, status: 'included' | 'truncated') => {
      const cost = this.#counter.count(rendered) + headerCost(c.item.category);
      c.rendered = rendered;
      c.tokens = cost;
      c.status = status;
      used += cost;
      usedByCategory.set(c.item.category, (usedByCategory.get(c.item.category) ?? 0) + cost);
    };

    for (const c of live.filter((x) => x.item.required === true)) {
      take(c, this.#render(c), 'included');
    }
    if (used > budget.maxTokens) {
      const manifest = this.#manifest(request, budget, used, candidates, skippedSources);
      throw new ContextBudgetError(
        `Required context needs ~${String(used)} tokens, over the ${request.role} budget of ${String(budget.maxTokens)}`,
        manifest,
      );
    }

    for (const c of live.filter((x) => x.item.required !== true)) {
      const category = c.item.category;
      const categoryCap = budget.categories[category] ?? Number.POSITIVE_INFINITY;
      const categoryUsed = usedByCategory.get(category) ?? 0;
      const available =
        Math.min(budget.maxTokens - used, categoryCap - categoryUsed) - headerCost(category);
      const rendered = this.#render(c);
      const cost = this.#counter.count(rendered);
      if (cost <= available) {
        take(c, rendered, 'included');
      } else if (c.item.truncatable === true && available >= MIN_TRUNCATED_TOKENS) {
        const cut = this.#truncateToFit(c, available);
        if (cut) take(c, cut, 'truncated');
        else reject(c, 'over-budget', 'does not fit the remaining budget');
      } else {
        reject(
          c,
          'over-budget',
          categoryCap - categoryUsed < cost
            ? `over the ${category} cap of ${String(categoryCap)} tokens`
            : 'does not fit the remaining budget',
        );
      }
    }

    // 4. Rendering, in category order; within a category by priority then input order.
    const sections: string[] = [];
    if (continuing)
      sections.push(
        '(Continuing this session: earlier instructions and task details still apply.)',
      );
    for (const category of CONTEXT_CATEGORIES) {
      const included = candidates
        .filter(
          (c) =>
            c.item.category === category && (c.status === 'included' || c.status === 'truncated'),
        )
        .sort((a, b) => (b.item.priority ?? 0) - (a.item.priority ?? 0) || a.index - b.index);
      if (included.length === 0) continue;
      sections.push(
        `## ${CATEGORY_TITLES[category]}\n\n${included.map((c) => c.rendered ?? '').join('\n\n')}`,
      );
    }
    const text = sections.join('\n\n');

    // Only the build that opens a session is recorded: if that session exists
    // later, this prompt was received. Material first sent in a continued turn
    // is sent again next time, since that turn may have failed.
    if (sessionKey !== undefined && !continuing) {
      this.#ledger.add(
        sessionKey,
        candidates
          .filter(
            (c) =>
              (c.status === 'included' || c.status === 'truncated') &&
              SESSION_STABLE.has(c.item.category),
          )
          .map((c) => c.hash),
      );
    }
    return {
      text,
      manifest: this.#manifest(
        request,
        budget,
        this.#counter.count(text),
        candidates,
        skippedSources,
      ),
    };
  }

  #render(c: Candidate, content = c.content): string {
    if (c.trusted) return content;
    return wrapUntrusted(content, {
      source: c.item.source,
      origin: c.item.origin,
      authority: authority(c.item),
    });
  }

  /** Cuts content (keeping the start and a marker) until the rendered item fits. */
  #truncateToFit(c: Candidate, availableTokens: number): string | undefined {
    let keep = Math.floor(
      c.content.length * (availableTokens / Math.max(1, this.#counter.count(this.#render(c)))),
    );
    for (let i = 0; i < 20 && keep > 0; i += 1) {
      const omitted = c.content.length - keep;
      const rendered = this.#render(
        c,
        `${c.content.slice(0, keep)}\n… truncated: ${String(omitted)} more characters not shown …`,
      );
      if (this.#counter.count(rendered) <= availableTokens) return rendered;
      keep = Math.floor(keep * 0.85);
    }
    return undefined;
  }

  #manifest(
    request: BuildRequest,
    budget: ContextBudget,
    usedTokens: number,
    candidates: readonly Candidate[],
    skippedSources: readonly ManifestEntry[],
  ): ContextManifest {
    return {
      role: request.role,
      stage: request.stage,
      ...(request.taskId !== undefined && { taskId: request.taskId }),
      session: {
        mode: request.session.mode,
        ...(request.session.key !== undefined && { key: request.session.key }),
      },
      budget: { maxTokens: budget.maxTokens, usedTokens },
      tokenEstimator: { name: this.#counter.name, exact: this.#counter.exact },
      entries: [
        ...candidates.map((c): ManifestEntry => ({
          id: c.item.id,
          category: c.item.category,
          source: c.item.source,
          origin: c.item.origin,
          trusted: c.trusted,
          authority: authority(c.item),
          status: c.status ?? 'over-budget',
          tokens: c.status === 'included' || c.status === 'truncated' ? c.tokens : 0,
          contentHash: c.hash,
          redactions: c.redactions,
          ...(c.reason !== undefined && { reason: c.reason }),
        })),
        ...skippedSources,
      ],
      builtAt: this.#now().toISOString(),
      ...(request.compaction && { compaction: request.compaction }),
    };
  }
}

function reject(c: Candidate, status: ItemStatus, reason: string): void {
  c.status = status;
  c.reason = reason;
}

function authority(item: ContextItem): 'current' | 'historical' {
  return item.authority ?? 'current';
}

/** Required first, then category priority, current before historical, item priority, newer first. */
function compareCandidates(a: Candidate, b: Candidate): number {
  const required = Number(b.item.required === true) - Number(a.item.required === true);
  if (required !== 0) return required;
  const category = CATEGORY_PRIORITY[a.item.category] - CATEGORY_PRIORITY[b.item.category];
  if (category !== 0) return category;
  const auth =
    Number(authority(a.item) === 'historical') - Number(authority(b.item) === 'historical');
  if (auth !== 0) return auth;
  const priority = (b.item.priority ?? 0) - (a.item.priority ?? 0);
  if (priority !== 0) return priority;
  const time = (b.item.observedAt ?? '').localeCompare(a.item.observedAt ?? '');
  if (time !== 0) return time;
  return a.index - b.index;
}

function hashContent(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

function normalizedHash(text: string): string {
  return hashContent(text.replace(/\s+/g, ' ').trim());
}

function assertUniqueIds(items: readonly ContextItem[]): void {
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.id)) throw new Error(`Duplicate context item id "${item.id}"`);
    seen.add(item.id);
  }
}

function entry(
  id: string,
  category: ContextCategory,
  status: ItemStatus,
  reason: string,
): ManifestEntry {
  return {
    id,
    category,
    source: id,
    origin: 'harness',
    trusted: false,
    authority: 'current',
    status,
    tokens: 0,
    contentHash: '',
    redactions: 0,
    reason,
  };
}
