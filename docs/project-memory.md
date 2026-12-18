# Project memory

Project memory is durable knowledge about a repository that coding agents get with
every task. It is independent of any agent conversation. It lives in the repository,
so it is versioned and shared with the code, and it changes only through reviewed,
structured updates.

## Files

All memory files live in the repository's `.harness/` directory:

| File                       | Holds                                                            |
| -------------------------- | ---------------------------------------------------------------- |
| `.harness/project.md`      | Purpose, technology stack, known limitations, recurring problems |
| `.harness/architecture.md` | Architecture overview, architectural constraints                 |
| `.harness/conventions.md`  | Coding conventions                                               |
| `.harness/decisions.json`  | Architectural decisions                                          |
| `.harness/config.json`     | Validation commands (see the README); proposed only if missing   |
| `.harness/tasks/<id>.json` | Summaries of completed tasks                                     |

The Markdown files are ordinary Markdown with one bullet per entry. A trailing
`<!-- mem {...} -->` marker on each bullet carries the entry's metadata:

- `id`
- the evidence `paths`
- the commit it was `verified` at
- when it was `recorded`
- a `stale` mark, if it has one

People can edit the files by hand. Bullets without a marker get an id derived from
their text, and sections the harness doesn't know about are kept as they are. Applying
an update re-renders the whole file, so formatting changes show up in the update's
preview.

Each decision has the following fields:

- `id` (`ADR-n`), `title`, `decision`, `rationale`
- `status`: proposed, accepted, superseded, deprecated or rejected
- `source`: who proposed it
- `createdAt`, `updatedAt`
- optionally: `statusReason`, `supersededBy`, evidence `paths`, `verifiedAt`, and a `stale` mark

Task records contain these fields and nothing else; there is no diff, code or
conversation:

- title and outcome
- a summary of up to 2000 characters
- the changed files
- branch and commits
- completion time

## What memory never contains

Every update is checked before anything is written. An update is refused if any of its
text:

- looks like a secret: known token formats, secret assignments, the values of
  sensitive environment variables, or `[REDACTED]` markers;
- looks like copied code, such as code blocks or several code-like lines;
- looks like a conversation transcript (`User:`/`Assistant:` turns);
- cites a sensitive file (`.env`, keys, credentials) or a path outside the repository.

Entries are short: one fact per bullet.

## Changing memory

Memory changes only through a `MemoryUpdate`: a list of operations plus a summary and a
source. These are the operations:

| Operation             | Effect                                                   |
| --------------------- | -------------------------------------------------------- |
| `add-entry`           | Adds a fact to a section, with evidence paths            |
| `update-entry`        | Changes an entry's text or paths (and clears `stale`)    |
| `remove-entry`        | Removes an entry (with a reason)                         |
| `mark-stale`          | Marks an entry or decision as outdated (with a reason)   |
| `confirm`             | Re-verifies an entry or decision at the current commit   |
| `add-decision`        | Records a decision (`proposed` or `accepted`)            |
| `set-decision-status` | Accepts, deprecates, rejects or supersedes a decision    |
| `record-task`         | Adds a task summary; existing records are never replaced |
| `create-config`       | Creates `.harness/config.json` only if it does not exist |

```ts
const { memory } = createContainer(config);
const update = await memory.propose(repoRoot, {
  summary: 'Record the queue decision',
  source: { kind: 'user' },
  operations: [
    {
      op: 'add-decision',
      title: 'Jobs go through the queue',
      decision: 'Background work is enqueued, never run inline in requests.',
      rationale: 'Request latency and retries.',
      status: 'accepted',
      paths: ['src/queue'],
    },
  ],
});
const preview = await memory.preview(repoRoot, update); // files, line diffs, conflicts
await memory.apply(repoRoot, update, { approve: (review) => askTheUser(review) });
```

Applying works like this:

- It needs an approver that returns exactly `true`. Anything else, including an
  exception, refuses with `MEMORY_UPDATE_REJECTED`.
- It is compare-and-swap. The update records each file's hash at proposal time. If a
  file changed since then, for example through a hand edit or a pull, applying fails
  with `MEMORY_CONFLICT` and writes nothing. The same check runs again right before
  writing.
- It writes only the memory files it touches. It never writes AGENTS.md or
  CLAUDE.md, and it never commits: you review and commit the changes yourself.
- It refuses a `.harness` directory or memory file that is a symbolic link.

## Review and trust

Memory is authoritative only once a user has reviewed it. The harness records the
hash of every file content you approved in a file outside the repository
(`~/.codexclaude-harness/memory-approvals.json`, mode 0600; config `memory.approvalsFile`).

- **Reviewed memory** reaches agents as user-provided project knowledge.
- **Memory that changed outside the harness** reaches agents as untrusted data, marked
  "not reviewed". This covers hand edits, a teammate's commit, or an agent writing
  files. To mark the current contents as reviewed after reading them, call
  `memory.approveCurrent(repoRoot, { approve })`.

Feature runs read memory **from the base commit**. Edits an agent makes to
`.harness/` in its worktree therefore never change what counts as memory; the
reviewer sees them in the diff like any other change.

All memory is a _historical_ description. If memory and the current repository
disagree, the repository wins. Memory also has a lower budget priority than current
repository state and results.

## Initializing memory

`runProjectInit` (also available as `createProjectInitWorkflow`) proposes initial
memory for a repository:

1. **inspect.** A read-only agent (default `claude-code`; config `memory.initAgent`)
   inspects the repository and returns a structured proposal. Every fact must cite
   evidence files. The agent sees the repository state and any existing memory, not
   task material.
2. **normalize.** A deterministic step that:
   - drops facts without tracked evidence files, and facts citing sensitive files;
   - drops secrets, code, and duplicates of existing or other proposed memory;
   - drops anything that repeats or contradicts AGENTS.md/CLAUDE.md;
   - proposes `.harness/config.json` from the detected commands if there is none.

   Every dropped item is listed with its reason, with secrets redacted.

3. **review.** An approval gate. It shows the update, each file's new content and
   diff, the dropped items, and possible conflicts with instruction files. Nothing is
   written before this.
4. **apply.** Writes exactly the approved update (compare-and-swap).

```ts
const { workflows, memory } = createContainer(config);
const result = await runProjectInit(
  { engine: workflows, manager: memory },
  {
    repository: '/path/to/repo',
    approve: async (request) => ({ approved: await askTheUser(request) }),
  },
);
```

Without an `approve` handler the review is rejected and nothing is written.

## Keeping memory current

Entries and decisions cite evidence paths and record the commit they were verified
at. `detectStaleMemory` uses Git to find items whose evidence changed since that
commit, or no longer exists. It reads no file contents.

- **Automatically, in every feature run:** stale items are still shown to agents, but
  marked "possibly outdated" with the reason.
- **To make it durable:** `memory.proposeInvalidation(repoRoot)` proposes
  `mark-stale` operations for review. Later, `confirm` re-verifies an item and
  `update-entry` or `remove-entry` fixes it.

Entries without evidence paths can't be checked automatically.

## AGENTS.md and CLAUDE.md

Coding CLIs load their instruction files themselves, and those files take precedence
over memory.

- **What is compared.** The harness reads `AGENTS.md`, `CLAUDE.md`,
  `.claude/CLAUDE.md`, `CLAUDE.local.md` and `.github/copilot-instructions.md`, and
  follows `@path` imports one level deep.
- **At init and in agent prompts,** memory that restates or contradicts these files is
  left out. Contradictions are reported in the init review.
- **How contradictions are found.** The check is lexical: the same words with opposite
  polarity, such as "use X" against "never use X". It catches restatements and simple
  negations, not every semantic conflict, which is why the review shows everything.
- The harness never writes these files.

## Feature workflow integration

- Pass `memory` (and `git`) in `runFeatureWorkflow`'s dependencies. Every role then
  gets the reviewed memory, as allowed by its context profile. That covers sections,
  accepted decisions, and the latest `memory.maxTaskRecordsInContext` task summaries
  (default 5).
- After a successful run, call `featureTaskRecordOperations(result.output, { title })`
  to get a `record-task` operation. Propose and apply it like any other update.
