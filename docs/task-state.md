# Task state, checkpoints and context compaction

Runs survive crashes, killed processes and lost approval handlers. A feature task keeps
a compact, durable record of where it stands. Long implementation sessions are
compacted into a fresh session instead of growing without limit.

## Where state lives

Everything is stored outside repositories, under `persistence.directory`. The default
is `~/.codexclaude-harness/state`:

| Path                                 | What                                                                             |
| ------------------------------------ | -------------------------------------------------------------------------------- |
| `runs/<id>.json`                     | Engine checkpoint of a run (`WorkflowRunState`), plus `.bak` of the previous one |
| `runs/locks/`                        | One lock file per active run (process id, host)                                  |
| `tasks/<id>.json`                    | Compact feature task state (`FeatureTaskState`)                                  |
| `archive/<task>.<step>.<visit>.json` | Verbose outputs: diffs, command output, agent reports                            |

Set `"persistence": { "backend": "memory" }` to keep everything in memory, for tests
and experiments.

## Atomic writes and recovery

- Every write goes to a temp file in the same directory, is fsynced and then renamed
  over the target. The directory is fsynced too. A reader sees the old or the new
  file, never a partial one.
- Each record is an envelope `{ format, id, revision, savedAt, checksum, data }`. The
  checksum (sha256 of `data`) catches torn or edited files. The data is checked
  against a schema on read.
- Before replacing a record, the store keeps the current good version as `.bak`. If
  the main file is missing, torn or invalid, the backup is used, the main file is
  repaired, and the issue is logged. If both are unusable, `get` fails with
  `STORE_CORRUPT`, and `list` skips that record and reports it.
- Temp files left by dead processes are removed the first time a store is used.
- `put(id, data, { expectedRevision })` is a compare-and-swap (`STORE_CONFLICT`).

The storage port is `RecordStore<T>` (`get`, `put`, `list`, `delete`, with revisions).
`FileRecordStore` is the lightweight implementation. A SQLite implementation (one
table per collection: id, revision, saved_at, data) can replace it without changing
callers. `FileWorkflowRunStore` and the task stores are built on it.

## Checkpoints and resuming

The engine saves the run state when a step starts and after every transition. The
state records a `resumePoint`:

- `{ stepId, started: false }`: everything before it completed (outputs, visits,
  sessions and the transition are durable). Resuming enters this step next.
- `{ stepId, started: true }`: the step was running (or waiting for approval) when the
  process stopped. It runs again in the same visit, and attempt numbers continue.

`engine.resume(workflow, runId, options)`:

- Loads the state and restores outputs, visits, sessions, attempts and transitions,
  then continues at the resume point. Completed steps are never repeated.
- **Refuses** (`NOT_RESUMABLE`) a finished run, a run without a checkpoint, a
  different workflow, or a changed definition. The definition fingerprint covers
  steps, kinds, modes, agents, models, bounds and transition targets. Prompts and
  code bodies can't be compared: keep them stable between the interruption and the
  resume.
- **Refuses** a run whose worktree was removed or finalized.
- Re-runs every preflight check: write permission, agents and capabilities.
  Approvals are asked again through the handler you pass. Nothing about permissions
  is read back from stored state.
- Holds a **lease** while it runs (`RUN_LOCKED` if a live process has it). A lease
  whose holder process died, on the same host, is taken over. Leases from another
  host are respected.
- Emits `run-resumed` and records each resume in `state.resumes`.

`run()` refuses an id that already has a stored run. `onCheckpoint(state)` is called
after every save. Errors in it are logged and never fail the run.

### Pausing for approval

An approval handler may answer `{ approved: false, deferred: true }`. The run then
stops at the gate with status `awaiting-approval` (`WorkflowRunResult` has
`stepId`), emits `run-paused`, keeps its `resumePoint` and records no decision. A
later `resume` asks the handler again. The CLI defers when it has no terminal, and
`harness resume <task> --approve` gives the approval.

### Cancelling

`engine.requestCancel(runId)` cancels from anywhere:

| Situation                           | What happens                                                                                                                                    | Outcome            |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ |
| Run is active in this engine        | aborted through its signal                                                                                                                      | `signaled`         |
| Run is held by another live process | a request file `<state>/cancel/<runId>.cancel` is written. That engine polls it (`cancelPollMs`, default 1 s), aborts, and removes the request. | `requested`        |
| Run is paused, or its process died  | the lease is taken; the run is marked `canceled`, the workspace finalized as canceled (kept), and the resume point dropped                      | `canceled`         |
| Run already finished                | nothing                                                                                                                                         | `already-finished` |

Without a `cancellations` store, the second case is `RUN_LOCKED`. `harness cancel`
waits for a `requested` cancellation to take effect (`--wait`, default 30 s).

## Task state (all CLI workflows)

`runFeatureWorkflow` with `tasks` and `archive` stores (the container provides both)
keeps a `FeatureTaskState` per task, updated at every checkpoint:

- task id, run id
- original requirements (verbatim) and title
- acceptance criteria and plan
- current stage, completed stages and provider session ids per step
- worktree path, branch and base commit
- validation results: status, exit codes, diagnostic counts, log paths
- review verdict, findings and criteria
- corrections used, the maximum, and every round (what was tried and why it failed)
- compactions
- final status, head commit and error
- the options needed to rebuild the same workflow (agents, models, cleanup, the
  validation plan fingerprint) and the routing decision (`options.routing`: category
  and its source, fallback chains per role, fallback codes, budget)

Verbose material goes to the archive and is referenced by id: implementation and
correction reports, diffs, command output excerpts and full reviews. Conversations
are never stored; the CLIs keep their own sessions.

```ts
const result = await resumeFeatureWorkflow(deps, {
  taskId: 'greet',
  // Re-prepared, and it must authorize the same commands as the original run.
  validationPlan: await prepareFeatureValidation({ git, repository, base, approve }),
  approve: askHuman,
});
```

A different validation plan is refused (`VALIDATION_NOT_AUTHORIZED`), because
resuming must not change what validates the work.

Resuming also re-registers the stored fallback chains (their ids are derived from
their members, so the workflow fingerprint matches) and enforces the stored budget.
The run state records `budget` and `activeMs`, the active time used so far, so a
duration budget covers every activation of the task, not just the current one. Time
spent paused for approval or between processes doesn't count.

`TaskService` (`container.taskService`, used by the CLI) records every workflow this
way. Records are keyed by task id: the workspace task id for `quick`/`fix`/`feature`,
and `review-…`/`architect-…` (equal to the run id) for the read-only workflows.
`options.workflow` says which workflow to rebuild on resume. It also stores the
resolved timeouts, the validation selection and, for reviews, the reviewed target.
A task that ran without validation stores a `null` fingerprint and resumes without
a plan. `list()` combines records with lease holders, so a task whose process died
shows as `interrupted` rather than `running`.

## Context compaction

Only a correction continues an earlier session: the latest one of the implementation
lineage (`correct`, else `implement`), on the same provider. Before continuing, the
harness estimates the session's size from the recorded turns since it last started
fresh. The estimate adds prompt tokens (from the context manifests) and output
tokens, and uses the largest reported input (including cache reads) if that is
higher.

The limit comes from configuration and provider capabilities. There is no universal
size:

```json
{
  "context": {
    "compaction": {
      "enabled": true,
      "triggerRatio": 0.6,
      "contextWindows": { "codex": 272000, "claude-code": 200000 },
      "maxSessionTokens": 100000
    }
  }
}
```

- The limit is `contextWindows[provider]` (or the adapter's `contextWindowTokens`)
  × `triggerRatio`. If neither is known, it is `maxSessionTokens`.
- A provider without session resume always starts fresh.

When the estimate reaches the limit, the correction starts a **fresh session**
(`AgentPrompt.freshSession`). It gets a deterministic summary built from validated
workflow data, never written by an LLM:

- decisions already made: plan approach, steps, risks
- current implementation state: last reviewed commit, latest validation and
  review, corrections used
- unresolved issues: current diagnostics or blocking findings and unmet criteria
- relevant file references
- failed approaches: earlier correction rounds and why they failed

The summary has no requirements or acceptance-criteria fields. Those are always sent
as their own required context items, verbatim, so compaction can't lose or rewrite
them. The summary is rendered as untrusted `task-progress` data. The manifest
records the compaction: reason, estimate, limit and the session left behind. Raw
command output, full feedback and earlier agent replies are not carried over. They
remain in the archive.
