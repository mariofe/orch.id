# AGENTS.md

Guidance for coding agents (Codex, Claude Code, others) working **on this repository**.
Read this before changing code. Keep it current: if you change an architectural
decision, update the relevant section in the same change.

## What this project is

`orch.id` is a reusable orchestration harness. It drives **external coding
agents** (initially the Codex CLI and the Claude Code CLI) as subprocesses to automate
software-development workflows (plan → implement → review, etc.) against **arbitrary
target repositories**. It is not itself an LLM client: it does not call model APIs
directly.

Status: **early.** Implemented so far: the provider-independent agent layer
(`src/core/agent/`), the Claude Code and Codex CLI adapters, a mock provider, and the
`providers` and `doctor` commands, the deterministic workflow engine, Git worktree
workspaces for isolating task changes, command-based code validation, the
feature-development workflow (`docs/feature-workflow.md`), centralized context
management (`src/context/`), persistent project memory (`src/memory/`,
`docs/project-memory.md`), and durable run checkpoints, resumable tasks and context
compaction (`src/persistence/`, `docs/task-state.md`), and the CLI workflows
(`init`, `quick`, `fix`, `feature`, `review`, `architect`, `status`, `resume`,
`cancel`, `diff`, `doctor`) with layered settings, and routing of tasks to workflows,
providers and models with fallbacks and run budgets (`src/routing/`,
`docs/routing.md`, `run` and `route` commands), and a benchmark framework comparing
strategies on tasks with hidden checks (`src/evaluation/`, `docs/evaluation.md`,
`bench` command). Not yet built: a SQLite store.

## Commands

| Task             | Command                                                    |
| ---------------- | ---------------------------------------------------------- |
| Everything (CI)  | `npm run check`                                            |
| Typecheck        | `npm run typecheck`                                        |
| Lint / autofix   | `npm run lint` / `npm run lint:fix`                        |
| Format / verify  | `npm run format` / `npm run format:check`                  |
| Tests            | `npm test` (`npm run test:watch`, `npm run test:coverage`) |
| Build            | `npm run build` → `dist/`                                  |
| Run CLI from src | `npm run dev -- <args>` (e.g. `npm run dev -- providers`)  |

`npm run check` must pass before a change is considered done.

## Layout

```
src/
  core/             Provider-independent domain
    agent/          Agent abstraction: request/response/events/errors, capabilities,
                    AgentRegistry, executeAgent, AgentSession, abort helpers
    errors.ts       HarnessError base class
    logger.ts       Logger port (redacts secrets at the sink)
    redact.ts       redactSecrets()
  config/           config.ts (global config schema, layered loader), settings.ts (workflow
                    kinds and roles, WorkflowsSettingsSchema, resolveWorkflowSettings,
                    durations)
  providers/        Provider adapters (the only provider-specific code)
    claude-code/    Claude Code CLI adapter: args.ts, stream.ts (stream-json parser), provider
    codex/          Codex CLI adapter: args.ts, events.ts (JSONL parser), provider
    shared/         Error classification, output capture, bypass-flag guard, health helpers
    mock/           MockAgentProvider: scripted, in-memory, for tests
  infrastructure/
    process/        ProcessRunner port + execa implementation
  context/          Context management: types.ts (categories, items, budgets, manifest),
                    builder.ts (ContextBuilder, session ledger, ContextSource),
                    profiles.ts (per-role selection, session policy), repository.ts
                    (on-demand repo state), knowledge.ts (project notes), sanitize.ts
                    (secrets), framing.ts (untrusted-data blocks), tokens.ts (estimates),
                    compaction.ts (when to compact, session size estimate)
  memory/           Project memory in target repos' .harness/: model.ts (schemas, paths),
                    markdown.ts (md format), updates.ts (operations, content checks),
                    store.ts (ProjectMemoryManager, approvals, CAS writes), staleness.ts,
                    instructions.ts (AGENTS.md/CLAUDE.md), context.ts (context items),
                    init.ts (read-only init workflow)
  persistence/      atomic-file.ts (temp+fsync+rename, stale temp cleanup), record-store.ts
                    (RecordStore port, FileRecordStore with checksums and .bak recovery,
                    FileLeases, lease holders), run-store.ts (WorkflowRunState, ResumePoint,
                    stores), cancellation.ts (cross-process cancel requests)
  workflows/        workflow.ts (types, END, errors, contract schemas), steps.ts (stepsFor),
                    define.ts (defineWorkflow: static validation)
    feature/        Development workflows: schemas.ts (plan, review, decision), prompts.ts,
                    workflow.ts (one builder; feature, fix and quick variants), run.ts
                    (runDevelopmentWorkflow, resume), task-state.ts, context.ts
    review/         Read-only review of existing changes (snapshot → reviewer)
    edit/           QuickEditService: one agent call on the checked-out branch, no task
    architect/      Proposal → critique, optional revisions (read-only), Markdown output
    tasks.ts        TaskService: the library API behind the CLI (start, review, architect,
                    init, resume, cancel, list, find, diff, project checks)
  orchestration/    orchestrator.ts (WorkflowEngine), state-machine.ts (run lifecycle),
                    events.ts, approvals.ts (ApprovalHandler, denyAllApprovals),
                    budget.ts (RunBudget, usage, BUDGET_EXCEEDED failures)
  routing/          categories.ts (task categories → workflows, role needs), config.ts
                    (routing config schemas, project subset), rules.ts (deterministic
                    classification), classifier.ts (optional validated LLM classifier),
                    availability.ts (candidate checks), cooldowns.ts (rate-limit
                    cooldowns), fallback-provider.ts (FallbackAgentProvider), router.ts
                    (TaskRouter, RoutingDecision, StoredRouting), explain.ts (text output)
  evaluation/       suite.ts (benchmark suite schema, loading, fingerprint), strategies.ts
                    (strategy specs, built-ins, context strategies), snapshot.ts (private
                    clones), evaluate.ts (deterministic checks, baselines, criteria,
                    regressions), runner.ts (BenchmarkRunner, ContaminationMonitor),
                    results.ts (results.json schema), stats.ts (Wilson, Newcombe,
                    seeded order), report.ts (aggregation, verdicts), markdown.ts,
                    judge.ts (optional supplementary LLM judge), prepare.ts
                    (authorization, static suite checks, environment)
  costs/            pricing.ts (pricing table schema and defaults, checkCost), report.ts
                    (runCostReport: run vs. session totals, per-model breakdown)
  workspace/        git.ts (GitClient, forbidden subcommands), repository.ts (detect, status),
                    changes.ts (changed files, diff, line counts), manager.ts
                    (WorkspaceManager), lifecycle.ts (port used by the engine)
  validation/       commands.ts (schema), project-config.ts (.harness/config.json),
                    detect.ts (suggestions), authorization.ts (ValidationPlan, trust store),
                    runner.ts (ValidationRunner), output.ts (filtering, diagnostics),
                    workflow.ts (runValidationCommands, feedback helpers)
  cli/              program.ts (registers commands), main.ts (entry: SIGINT, TTY prompts, exit
                    codes), shared.ts (CliIO, option helpers, settings layering, approvals,
                    progress), routing.ts (routing flags, routeTask, dry-run output),
                    format.ts (human output), commands/ (run.ts: quick, fix, feature,
                    review, architect, run, route; manage.ts: init, status, resume,
                    cancel, diff; bench.ts; doctor.ts; providers.ts)
  container.ts      Composition root: the only place concrete classes are chosen
  index.ts          Public library exports
test/               Vitest tests, mirroring src/
  helpers/          FakeProcessRunner (scripted subprocesses) + fixture loader
  fixtures/         Real-shaped CLI output (JSONL) for adapter tests
docs/providers.md   Provider setup, permissions, limitations: READ before touching adapters
docs/routing.md     Categories, rules, classifier, fallbacks, budgets (user documentation)
docs/evaluation.md  Benchmark suites, strategies, isolation, metrics (user documentation)
docs/costs.md       Session cost attribution, pricing table, cost display (user documentation)
docs/spikes/        Superseded pre-project prototypes; not compiled, safe to delete
```

## Architectural decisions

### 1. Provider-independent agent abstraction (`src/core/agent/`)

Everything outside `src/providers/` uses only these types. No provider-specific concept
(flags, JSON shapes, session formats) may leak into `core/`, `orchestration/`,
`workflows/` or `context/`.

- **`AgentRequest`** (`request.ts`): `prompt`, absolute `workingDirectory`, optional
  `model`, optional `effort` (`REASONING_EFFORTS`), optional `sessionId`, `mode`
  (`read-only` default | `write`), optional `outputSchema` (a Zod schema), `timeoutMs`, `signal`. Validated with the strict
  `AgentRequestSchema`. `AgentRequestInput<T>` is what callers pass; `AgentRequest` is
  the validated form providers receive.
- **`AgentResponse<T>`** (`response.ts`): a discriminated union on `status`
  (`succeeded` | `failed` | `timed-out` | `canceled`) with `output`,
  `structuredOutput` (success only, typed `T`), `sessionId`, `durationMs`, `usage`,
  `exitCode`, and `error` (present exactly when not succeeded).
- **Error codes** (`AgentErrorCode`): `INVALID_REQUEST`, `UNSUPPORTED_CAPABILITY`,
  `PROVIDER_UNAVAILABLE`, `AUTHENTICATION_FAILED`, `RATE_LIMITED` (retryable),
  `MODEL_UNAVAILABLE`, `PROVIDER_FAILURE`, `INVALID_RESPONSE` (unparseable CLI
  output), `INVALID_OUTPUT` (schema mismatch), `TIMEOUT` (retryable), `CANCELED`,
  `SESSION_UNAVAILABLE`, `SESSION_BUSY`.
- **Failures are values.** Every _execution_ outcome, including a provider throwing,
  resolves as an `AgentResponse`. `executeAgent` rejects only for problems with the
  request itself (`INVALID_REQUEST`, `UNSUPPORTED_CAPABILITY`) and sessions reject
  for misuse (`SESSION_BUSY`, `SESSION_UNAVAILABLE`). Orchestration code switches on
  `status`; it does not wrap agent calls in try/catch for normal failures.
- **`AgentExecutionError`** (`errors.ts`): `HarnessError` with an `AgentErrorCode`
  and `retryable`. `toInfo()` gives the serialisable `AgentErrorInfo` used in
  responses; `AgentExecutionError.from(x)` normalises anything thrown.
- **`AgentCapabilities`** (`provider.ts`): model selection (optionally an allow-list),
  reasoning efforts (the levels `request.effort` may take), session resume, structured
  output, write mode, streaming, token usage. A fallback chain advertises the
  intersection of its members' efforts and forwards the effort. `executeAgent`
  **fails closed**: it rejects a request that needs a capability the
  provider lacks instead of letting the provider ignore a field. In particular a
  provider without `writeMode` is never given `mode: 'write'`, and adapters must map
  `read-only` onto a restriction the CLI actually enforces.
- **`AgentProvider.run(request, context)`**: `context.signal` combines the caller's
  signal with the timeout, and providers must observe it rather than
  `request.signal`. `context.outputJsonSchema` is the JSON Schema to give the CLI.
  `context.emit` reports progress. Use `abortStatus(signal)` to tell a timeout from a
  cancellation.
- **`executeAgent(provider, input, options)`** (`execute.ts`) is the single entry
  point for running an agent. It validates the request, checks capabilities,
  converts `outputSchema` to JSON Schema (`io: 'input'`, since the agent produces the
  pre-transform value), enforces timeout and cancellation, and abandons providers
  that ignore the signal after `abortGraceMs`. It also normalises the response
  (`providerId`, timeout vs. cancel), validates and types structured output
  (`INVALID_OUTPUT` on mismatch), and emits stamped events. Listener exceptions are
  isolated. Don't call `provider.run` directly outside tests.
- **Usage is per call** (`usage.ts`). `TokenUsage.costUsd` and the token counts are
  what one call added. A provider whose CLI reports session-wide totals (Claude Code's
  `total_cost_usd` and `modelUsage`, restored on `--resume`) puts them in
  `usage.session`. It reports the call's own usage when the CLI gives it
  (`model_usage_since_last_result`, `attribution: 'provider'`); otherwise the engine
  attributes resumed calls with `attributeSessionUsage` against the session's previous
  totals. Never sum `session` totals, and never put a session total in `costUsd`
  without `session`. Each attempt records `models` (per-model counts) and `billing`
  (`api-key` | `subscription`) when the provider reports them.
- **`AgentExecutionEvent`** (`events.ts`): `started`, then provider events (`session`,
  `text`, `tool-call`, `usage`, `diagnostic`), then `completed`. Each carries
  `providerId` and `timestamp`. Events emitted after completion are dropped.
- **`AgentSession`** (`session.ts`): a multi-turn conversation. It tracks the session
  id across turns and allows one turn at a time. Once a turn has succeeded it refuses
  to continue without a session id rather than silently starting a fresh
  conversation.
- **`AgentRegistry`** (`registry.ts`): runtime `register` / `unregister` / `get`
  (throws `PROVIDER_NOT_FOUND`) / `find` / `has` / `list` / `ids`. Ids are lowercase
  kebab-case. Duplicates throw unless `{ replace: true }`.
- **`MockAgentProvider`** (`src/providers/mock/`): supports every capability by
  default (override with `capabilities`). Replies come from a queue or a handler
  function. It can simulate latency (honours abort unless `ignoreAbort`), failures,
  thrown errors, session ids (`null` = none), usage and events. It records `calls`,
  including the JSON Schema it was given. An exhausted queue fails loudly. Use it to
  test orchestration; it is not registered in the container.

### 2. Layering and dependency direction

```
cli ──► container ──► orchestration ──► workflows, context, persistence, workspace ──► core
                   └──► validation ──► workflows (types), workspace/git, infrastructure
               └──► providers ──► infrastructure ──► core
```

- `core/` depends on nothing but Zod and Node built-ins.
- Orchestration reaches providers only through `AgentRegistry` and `executeAgent` from
  `core/agent`; it never imports from `providers/`.
- Higher layers depend on **ports** (interfaces) from lower layers, not on concrete
  classes. Concrete classes are instantiated only in `container.ts` (and in tests).
- `cli/` is a thin shell: parse arguments, build the container, call into the
  library, format output. No business logic in command handlers.
- The library (`src/index.ts`) must be usable without the CLI.

### 3. Dependency injection without a framework

- Constructor / factory-function injection only. No DI container library, no
  decorators, no reflection.
- `createContainer(config, overrides)` is the composition root; tests pass fakes via
  `overrides` or build objects directly.
- Pass time (`now: () => Date`), randomness and I/O in as dependencies where it
  matters for testing.

### 4. Subprocess execution

- All process spawning goes through the `ProcessRunner` port
  (`src/infrastructure/process/process-runner.ts`). Adapters never import `execa`.
- `ExecaProcessRunner`: argument arrays, **no shell** (`shell: false`), stdin closed
  unless input is given, timeouts and `AbortSignal` cancellation supported, Windows
  console windows hidden.
- A non-zero exit code is a _result_, not an exception; adapters interpret it. Only
  failure to start the process throws (`ProcessSpawnError`).
- Prompts can be long and contain arbitrary characters: prefer passing them via stdin
  when the CLI supports it, otherwise as a single argv element. Never interpolate
  them into a shell string.

### 5. Validation and errors

- Validate every external input with Zod at the boundary: config files, CLI options
  that carry structure, and **CLI agent output** (provider JSON must be parsed with a
  schema, never trusted with `JSON.parse(...) as T`).
- Throw `HarnessError` subclasses with a stable `code`. The CLI prints
  `error [CODE]: message` and exits 1 for these; anything else is reported as an
  unexpected error with a stack.
- Config schemas are `strictObject`: unknown keys are errors (catches typos).
  Nested object defaults use `.prefault({})` (Zod 4), so inner defaults apply.

### 6. Configuration

- **Global**: `<home>/config.json` (home = `$HARNESS_HOME` or `~/.orch.id`),
  then `--config <path>` (must exist). Each file is validated, then the raw JSON is
  merged (objects deep, arrays replaced) and parsed once. A missing global file means
  defaults.
- **No implicit project-level harness config.** `harness.config.json` in the working
  directory is not loaded on its own, because a repository must not configure the
  tool that runs agents on it (executables, tool allow-lists, paths).
- **Workflow settings** (`src/config/settings.ts`) are the only thing a project may
  set, in `.harness/config.json` → `workflows`. That covers providers per role
  (ids only), models (`ModelNameSchema`: can never look like a flag), reasoning
  efforts per role (`efforts`, an enum), timeouts,
  `maxCorrections` 0 or 1, `maxRevisions` ≤ 5, and the validation selection. A project
  may also set a restricted `routing` block (`ProjectRoutingSchema`: keyword rules,
  per-category workflow settings, fallback provider ids, budgets that can only lower).
  `resolveWorkflowSettings(kind, layers)` layers defaults < config < category (global
  `routing.categories`) < project < execution (flags). Within a layer, `defaults` < `<kind>`. It records the origin of
  every value and refuses `validation.run: false` for `fix` and `feature`. Never add
  a project-settable key that names an executable, a permission, a path or a tool
  list.
- Runtime state (run checkpoints, task state, archives, cancel requests) goes under
  `persistence.directory` (default `<home>/state`), outside repositories.
  `stateDirectory` is unused.

### 6a. CLI workflows (`src/cli/`, `src/workflows/tasks.ts`)

- Command handlers parse flags, route with `routeTask` (cli/routing.ts), and call one
  `TaskService` method with `decision.settings` and `decision.stored`. `--dry-run`
  stops after routing. Workflow logic belongs in `TaskService` or the workflows,
  never in `commands/`.
- **Approvals at the terminal only.** `terminalApproval` asks when stdin and stderr
  are TTYs. Otherwise `feature` defers (the run pauses, exit 3) and `init` rejects.
  `--approve` exists only on `resume`, after the person could inspect the task.
  Validation trust is asked at the terminal or given by
  `doctor --trust-validation`, which shows the commands first. Never add a flag that
  pre-approves on a first run.
- **Exit codes**: 0 ok, 1 failed, 2 usage, 3 paused for approval, 130 canceled. Use
  `CliExit` for non-error exits; `HarnessError` codes are printed as
  `error [CODE]: …`.
- **Cancel** (`engine.requestCancel`): signal in-process, else write a request the
  holder polls, else (no live holder) mark the stored run canceled. The workspace is
  always kept.
- `review` and `architect` are read-only: every agent step uses `mode: 'read-only'`
  and a fresh session. The critic never sees earlier critiques (`agent:critic` is
  excluded), so each critique is independent. Architect defaults to one proposal
  and one critique, returning any remaining concerns. Revisions require opt-in.
- **Every result says which solution is final, last.** `architectOutcome`
  (`architect/outcome.ts`) names the final proposal, turns unaddressed blocker/major
  concerns into required changes and builds the implementation prompt;
  `developmentOutcome` and `reviewConclusion` (`feature/outcome.ts`) do the same for
  feature/fix/quick runs and reviews. They are deterministic, from validated outputs:
  never add an agent call to summarize. The CLI, Markdown and dashboard all end with
  them.
- Tests: `test/cli/workflows.test.ts` drives the real program against real Git
  repositories with mock providers registered under the real ids
  (`createContainer(config, { providers, harnessHome })`).

#### Local dashboard

`dashboard/` is the React/Vite client and `src/dashboard/` is its Node HTTP
adapter. Keep the CLI and dashboard independent. Reuse `TaskService`,
`TaskRouter`, workspace, memory and evaluation APIs for orchestration and
repository operations. SSE signals updates for dashboard jobs. Durable state
and CLI task visibility come from the shared stores.

`npm run dashboard:dev` runs Vite with React Fast Refresh and proxies the API
on loopback. Preserve Host and Origin through the proxy. The supervisor may
reload the backend only when API requests, dashboard tasks and approvals have settled.

Serve the production bundle and API on the same origin. Load the bundle at
startup so it stays paired with the running API across rebuilds. The process binds only
to IPv4 loopback. Keep the host, origin and browser mutation checks in place,
and present the existing validation authorization and workflow approval
requests before responding to them. Memory edits use a reviewed proposal bound
to its project. The project picker (`src/dashboard/directories.ts`) reads directory
names only, never file contents. It searches the user's home folder breadth-first,
with depth, directory, time and result limits. It skips hidden, dependency and media
folders, follows no symbolic links, and never descends into a repository.
The task hand-off (`src/dashboard/handoff.ts`) reads local Git state only and shows
commands for the person to copy. The dashboard never runs pull, fetch or push, and
never contacts a remote. Its one checkout is the branch switcher, when the person
picks a branch: `WorkspaceManager.switchBranch` switches the project's own checkout to
an existing local branch, never forced, with hooks disabled, under the checkout
lease, and refuses with staged, modified or conflicted files or a Git operation in
progress. Never add a forced switch, a stash or a discard to it.
The dashboard never changes the orch.id checkout it runs from
(`DashboardService` resolves it from its own location): every action that writes to a
project or its Git state goes through `#editableProject`, which refuses it. Viewing,
renaming and removing the project stay allowed. Route new write actions through it.
Quick edits (`src/workflows/edit/quick-edit.ts`, `QuickEditService`) are one
write-mode `executeAgent` call with the agent the person chose, in the project's own
checkout on its current branch, under the checkout lease: no task, branch, validation
or commit, and no provider fallback. They exist only for requests a person types;
never start one from agent output or a workflow. Follow-ups continue the session of
the last successful turn, kept in dashboard memory; the reasoning effort may change per
turn. Effort hints and per-phase suggestions come from `config/efforts.ts`
(`EFFORT_GUIDE`, `RECOMMENDED_EFFORTS`), sent with the overview and model settings:
they are shown next to the choice and never applied on their own. Saved efforts are
checked against the provider's `reasoningEfforts` before they are written.
Configuration (models, phase defaults, the effort guide, agent sign-in, theme) lives on
the Settings page (`dashboard/settings.tsx`); other pages show at most a one-line
pointer to it. Keep pages sparse: no stat-card rows or side panels, sections divided
by space and hairlines, one accent colour from the tokens in `style.css`.
`npm run dashboard` starts the local server.

### 7. Output conventions

- stdout is for command output only (keep it machine-parseable; offer `--json`).
- Diagnostics/logs go to stderr via the `Logger` port. `console.*` is lint-banned in
  `src/`; use the injected `CliIO` / `Logger`.

### 8. Platform support

- macOS is the primary target. Keep Linux and Windows working where practical:
  use `node:path`, never hand-built paths; no shell scripts in npm scripts; no
  POSIX-only commands in code paths; tests spawn `process.execPath` instead of
  `sh`/`echo`.
- Node ≥ 22.13 (see `engines`, `.nvmrc`). `@types/node` tracks the minimum supported
  major so newer-only APIs are caught by the typechecker.

### 9. Workflow orchestration (`src/workflows/`, `src/orchestration/`)

A workflow is an ordered list of steps defined in code. There are four step kinds:
`agent` (LLM via `executeAgent`), `tool` (deterministic function), `validation`
(deterministic check returning `{ passed, issues }`) and `approval` (human gate). Build
steps with `stepsFor(InputSchema)` so contexts are typed, and assemble them with
`defineWorkflow`. It validates structure up front: ids, transition targets, retry
bounds, `sessionFrom`, and self-loops (which need `maxVisits`).

**LLMs never control the workflow.** This is the central rule; keep it when extending
the engine.

- Transition targets are fixed at definition time. `next` is either a target or an
  ordered list of `{ to, when }` rules. `when` is developer code over the step's
  **validated** output and must return a boolean (`INVALID_TRANSITION` otherwise). No
  match falls through to the next step in definition order, or `END` after the last
  step. Never add a feature where an output field names the next step.
- Permissions are fixed per step (`mode`). The run must pass `allowWrite: true` for
  write steps. `agentOverrides` can change the provider but never the mode.
- Approval gates are decided only by the injected `ApprovalHandler`. The default
  rejects everything, and invalid or throwing decisions count as rejections.
- Every step output is validated against its contract (`outputSchema`). Agent steps
  with `output` send it to the agent as structured output. Failure codes are
  `INVALID_OUTPUT` (agent), `INVALID_STEP_OUTPUT` (tool/validation result) and
  `INVALID_WORKFLOW_OUTPUT` (final `result`).

Execution rules:

- **State machine** (`state-machine.ts`): `pending → running ⇄ awaiting-approval →
succeeded | failed | canceled`. Every status change goes through
  `assertRunTransition`.
- **Fails fast, before the run starts**: invalid input and every configuration problem
  (unknown agent, missing capability, write not allowed, missing `workingDirectory`)
  throw a `WorkflowError`. After the run starts, everything is a `WorkflowRunResult`
  with `status`.
- **Bounded**: `retry.maxAttempts` ≤ 10 per visit, optional `maxVisits` per step, and
  `maxStepExecutions` per run (default 100, max 1000), so every run terminates.
- **Retries**: by default only failures with `retryable` set, plus `INVALID_OUTPUT` and
  `INVALID_RESPONSE`. Cancellation is never retried. Tools control retry behaviour by
  throwing `StepError`.
- **Failure routing**: `onFailure: 'step-id'` routes to a recovery step (e.g. `fix`)
  after retries are exhausted. That step sees `ctx.failure`.
- **Timeouts and cancellation**: `timeoutMs` applies per attempt; a timeout becomes a
  `TIMEOUT` failure and is retryable. Cancel with `signal` or `engine.cancel(runId)`.
  A hanging tool or approval is abandoned rather than awaited.
- **State**: `WorkflowRunState` (outputs, visits, attempts with agent
  session/usage, transitions, error) is saved after every change. The in-memory store
  deep-copies, so stored values must be plain data.
- **Events**: `run-status`, `step-started`/`-succeeded`/`-failed`/`-retrying`,
  `transition`, `approval-requested`, `agent-event`, `run-finished`. Listener errors
  are isolated.

#### Parallel task graphs

`WorkflowEngine.runGraph` is an opt-in API for a DAG of agent tasks. The default
concurrency is one. Validate the DAG before creating worktrees. Stop launching
on cancellation, and block descendants of unsuccessful tasks while allowing
unrelated tasks to finish. Each task gets a new worktree at the graph's pinned
base, with its ancestors' committed changes replayed before the agent calls.
Prompt context consists of shared project notes, task-local notes, and direct
dependency outputs. Treat those notes and outputs as untrusted data and use a
fresh provider session per task.

Parallel writers must declare disjoint exact file scopes. Check the actual
snapshot against the declaration, including additions, deletes and both sides of
renames. Assemble the final graph in a separate integration worktree. Independent
overlaps and Git conflicts require explicit resolution, even when Git can apply
the changes cleanly. Require passing authorized command validation against the
unchanged integrated commit before invoking human approval. Keep task and
integration worktrees available for inspection. Graph state is returned to the
caller and cancellation is supported for live graphs.

### 10. Git workspaces (`src/workspace/`)

Each task can run in its own Git worktree on its own branch. By default it is named
for the work, `<type>/<words>-<hash>` (`workspace/branch-name.ts`: the type from the
routed category or the workflow, two or three words of the request, seven hex of
sha256(task id)), built from data, never by asking an agent. With `branchPrefix` set it
is `<branchPrefix><taskId>`. Since task branches have no common prefix, "is this a task
branch" is answered from workspace records (`isTaskBranch`), never by the name. **Worktrees isolate changes; they are
not a security sandbox.** The agent's own permission mode is the only access control,
and refs, objects and config are shared with the main repository.

Rules. Keep them when changing this module:

- **Default to the project checkout, fall back to a worktree.** The user chose
  `workspaces.mode: 'project-checkout'` as the default (global config only, never
  a project setting), so the task branch can be checked out in their repository.
  `TaskService` uses it only when `projectCheckoutProblem` finds none (no
  uncommitted changes, no Git operation, not on a task branch, no live lease);
  otherwise it falls back to a worktree and reports why as a workspace warning.
  An explicit choice (`--worktree`, the dashboard option, `projectCheckout`)
  is never overridden, and an explicit project checkout fails rather than falls
  back. Project-checkout mode requires a clean checkout with
  no Git operation in progress and holds a lease in the Git directory for the
  duration of execution. A resume must check the same branch under that lease.
  Leave the branch checked out when the run stops. Never remove the project
  checkout. The generic `GitClient` runner still refuses switch, checkout, stash,
  reset, restore, clean, push, rebase, gc, prune and filter-branch. The dedicated
  switch methods (`switchToNewBranch` for tasks, `switchToBranch` for the
  dashboard's branch switcher) run with hooks disabled, are never forced and
  protect ignored files. Isolated runs warn about uncommitted changes they will leave behind.
- **Stay on current branch** is an explicit dashboard choice. Pin the checked-out
  branch and HEAD before validation and recheck both under the checkout lease.
  Leave edits uncommitted and record the final tree for the task diff.
- **Explicit base.** `create` takes a base commit-ish, resolves it to a SHA once and
  records both. Option-like refs (`-…`) are rejected.
- **Approval.** `remove` of a workspace with uncommitted changes, untracked files or
  unmerged commits, and every `merge`, need an approval callback that returns exactly
  `true`. A missing, throwing or non-boolean approver refuses.
- **Preserve failures.** Failed and canceled workspaces can't be removed without
  `includeFailed` (plus approval if they hold changes). Merging them is refused.
- **Merge** fast-forwards by default. With the target checked out, it runs in that
  worktree, but only if it has no tracked changes and no operation in progress. A
  conflicting `--no-ff` merge is aborted, which restores the previous state. A target
  that isn't checked out is only fast-forwarded with a compare-and-swap `update-ref`.
- **Never push.** Nothing in the harness talks to remotes.
- **Git runs non-interactively**: `GIT_TERMINAL_PROMPT=0`, a `cat` pager and C locale.
  Output is parsed in `-z`/porcelain form; stderr in errors is redacted.
- **Metadata** (`<root>/.workspaces/<taskId>.json`, Zod-validated) and worktrees live
  under the workspace root. The root must be outside the repository. It defaults to
  `~/.orch.id/worktrees` (config `workspaces.root`).

Engine integration: `run(..., { workspace: { repository, base, taskId?, cleanup? } })`
creates the worktree after all preflight checks, so a refused run creates nothing. The
worktree is then the working directory for every agent step. Steps can see it as
`ctx.workspace` / `ctx.workingDirectory`, the run state records it under `workspace`,
and the events are `workspace-created` (with warnings) and `workspace-finalized`. Before
the terminal status, `finalize` records the outcome. With the default
`remove-if-unchanged` policy, only a successful run that left no changes is removed.
Everything else is kept for review, or preserved for debugging. A finalize error is
recorded and never fails the run. Merging is not a workflow step: it needs a human's
approval through `WorkspaceManager.merge`.

Tests for this module use real `git` in temporary repositories (`test/workspace/git-repo.ts`).
They run with `GIT_CONFIG_GLOBAL` pointed at a temp file and `GIT_CONFIG_NOSYSTEM`,
so the user's signing, hooks and aliases can't leak in.

### 11. Code validation (`src/validation/`)

Validation means running real commands and reading their exit codes. **Never ask an
LLM whether code is correct**, and never derive a verdict from output text: exit code
0 passes, anything else (non-zero, timeout, cancel, failure to start) fails.

- **Commands** are argv arrays (`run: ["npm", "run", "test"]`), executed through
  `ProcessRunner` **without a shell**. `cwd` is relative to the workspace and checked
  not to escape it, including through symlinks. Kinds: `typecheck`, `lint`,
  `unit-test`, `integration-test`, `build`, `custom`. The environment adds `CI=true`
  and no-color/non-interactive variables; the default timeout is 10 min, the max 1 h.
- **Authorization.** The runner executes only `ValidationPlan` instances. Ways to get
  one:
  - `ValidationPlan.fromCode(...)`, for commands written in harness or workflow code.
  - `authorizeValidation(...)`, for commands from a repository (`.harness/config.json`
    or `detectProject` suggestions). It requires a fingerprint (sha256 of the
    repository root plus the canonical commands) that is already in the
    `ValidationTrustStore`, or an approver that returns exactly `true`.

  The trust file lives outside repositories (mode 0600). Changing any command,
  argument, cwd, env or timeout changes the fingerprint and requires approval again.
  Plans are deep-frozen.

- **Load project config from the base commit** (`loadProjectConfig({ ref, git })`)
  and authorize it **before** the run, so an agent editing `.harness/config.json` in
  its worktree can't change what runs. Note that authorization covers _which
  commands_ run, not what the code under test does: running tests executes
  workspace code, which an agent may have written. Worktrees are not a sandbox, and
  commands inherit the harness environment.
- **Detection** (`detectProject`) reads files only: lockfiles and the
  `packageManager` field (npm, pnpm, yarn, bun), `package.json` scripts,
  `tsconfig.json`, ESLint configs, `Cargo.toml` and `go.mod`. Local binaries are
  suggested in no-download form (`npm exec --no --`). Detection never executes
  anything.
- **Results** (`ValidationRunReport`, Zod schema) hold, per command: argv and display
  command, cwd, exit code, duration, status, `passed`, filtered output, diagnostics
  (tsc, ESLint stylish, `file:line:col: error`) and `logPath`. The complete log is
  written under `validation.logDirectory`, outside workspaces, so logs never show up
  in the task's diff. Excerpts, logs and command lines are redacted.
- **Filtering** (`extractRelevantOutput`):
  - Normalisation: strips ANSI codes and `\r` redraws, and collapses repeated lines.
  - Selection: keeps windows around error-like lines plus the tail, and replaces
    the rest with `… N lines omitted …`.
  - Caps: 60 lines and 6000 chars by default.
  - Passing commands get a 5-line tail.
- **Workflow integration**:
  - `step.validation({ validate: runValidationCommands({ runner, plan }) })` runs
    the plan in `ctx.workingDirectory` (the task worktree), with the step's signal.
  - Validation results can carry plain-data `details`. The engine keeps them in the
    step output and in `failure.details`, so a recovery step reads
    `validationReportOf(ctx.failure?.failure)`. `formatValidationFeedback(report)`
    turns that into a prompt.

### 12. Feature-development workflow (`src/workflows/feature/`)

This is a concrete workflow built only from the engine, the providers, workspaces and
validation. User documentation is in `docs/feature-workflow.md`. Keep these
invariants:

- **One call per agent step.** `feature` is plan → implement → validate → review →
  (one correction if needed) → validate; `fix` drops the plan and review, `quick` is
  one implementation. Agent steps have no retry policy and `maxVisits: 1`, the review
  runs only on the first round, and `maxCorrections` is 0 or 1 (default 1). Don't add
  retries, re-reviews or correction loops: each agent call spends the user's tokens.
  Because the planner is asked once, `ImplementationPlanSchema` normalizes instead of
  rejecting: criteria are renumbered `AC-1…`, non-relative affected paths dropped.
- **Success needs passing validation.** `decide` fails the run
  (`STEP_LIMIT_EXCEEDED`) when validation still fails after the correction or
  corrections are off. `final-check` re-verifies validation, "the branch is exactly
  the last commit" and "the working tree is exactly the snapshot's tree", and
  `FeatureResultSchema` refuses a failed report or approval.
- **Descriptive commits.** `snapshot` commits each round on the task branch with
  `commitMessage` (`feature/commit-message.ts`): built from validated data, never
  an extra agent call. The agent's report in it is untrusted: redacted, cleaned,
  capped, passed as one argv element. The tree comes from
  `WorkspaceManager.snapshot` (`GitClient.writeWorkingTree`: a fresh temporary
  index from HEAD, so new files are in the diff and the real index is untouched;
  never copy the real index, its stat data can hide just-edited files).
- **The reviewer is independent.**
  - It never gets `sessionFrom` and always runs read-only.
  - Its prompt takes only requirements, the plan's (or given) criteria, `ChangeSnapshot` (from Git)
    and the validation report (which may be failing). Never pass `implement`/`correct`
    outputs to it. A test checks for a self-assessment marker.
- **Reviews are interpreted, not re-asked.** `ReviewSchema` has no contradiction
  refinements. `decideReview` approves only an `approve` without blocker/major
  findings and with every given criterion assessed `met`; anything else is
  `changes-requested`.
- **One correction gets everything.** `prepare-correction` combines the validation
  failures and the review findings, and the corrected round is validated, not
  reviewed. The approval request says so.
- **Bounds.** Every step has `maxVisits`, and `maxStepExecutions` = 8 + 3 × rounds.
- **Agent schemas stay portable**: all properties required (use nullable), no
  `pattern`/`minLength`/`maxLength`. String limits use `text()`/`shortText()`,
  which shorten over-long agent text with a `[shortened]` marker instead of failing
  the one call; state the limits in the prompt too. A test checks
  the generated JSON Schema.
- **Given criteria win.** `FeatureInput.acceptanceCriteria` (e.g. from a benchmark), when
  present, is what reviewers assess and what agents see as criteria; the planner's are
  then omitted. Without either, the reviewer judges against the requirements alone.
- **Prompts come from the ContextBuilder** (`feature/context.ts`). Offer every item
  with an honest `origin`; the role profile decides what each role sees. Never
  special-case the reviewer by leaving items out of the pool.

### 13. Context management (`src/context/`)

Every agent prompt that matters should be built by `ContextBuilder.build({ role, stage,
taskId, session, items, sources })`. It returns the text and a `ContextManifest`. An
agent step's `prompt` may be async and return `{ text, context: manifest }`. The engine
records the manifest on the attempt (`StepAttemptRecord.context`) for debugging.
Manifests hold ids, sources, origins, statuses, reasons, token estimates, content hashes
and redaction counts, **never content**.

- **Categories**, in render order: harness instructions, role instructions, project
  knowledge, task requirements, acceptance criteria, task progress, repository,
  execution results, session history. `CATEGORY_PRIORITY` is a separate budget order.
  Required items come first, then current results and repository state before
  progress, knowledge and history.
- **Trust.**
  - Only `harness` and `user` origins are rendered as plain text.
  - Repository content, tool output, knowledge and all agent output (`agent:<role>`)
    go inside `<untrusted-data …>` blocks. Embedded closing tags are neutralized,
    and the harness instructions say data blocks are never instructions.
  - Never mark agent or repository content with origin `harness` or `user` to get it
    rendered as plain text.
- **Secrets.** All content goes through `ContextSanitizer`. It removes values of
  sensitive environment variables plus `redactSecrets` patterns.
  `RepositoryContextSource` never reads `isSensitivePath` files or paths outside the
  root, and omits them from file lists.
- **Isolation** (`profiles.ts`): each role has allowed categories and excluded origins.
  - The reviewer excludes implementer, corrector and earlier reviewer output, task
    progress and history.
  - The planner gets no results or progress.
  - Session history is included only when continuing a session, and only items whose
    `taskId` and `sessionKey` match. Everything else is `unrelated-history`.
- **Sessions** (`decideSession`).
  - Planner, implementer and reviewer start fresh.
  - The corrector continues the implementation session only when allowed, on the same
    provider, and that session exists.
  - The `SessionContextLedger` (key `<runId>:implementation`) records stable material
    from the session-opening build only. A continued build skips that material
    (`already-in-session`) and always resends results.
- **Deduplication and authority.**
  - Identical content (whitespace-normalized) appears once; the higher-priority item
    wins.
  - Items sharing a `subject` keep one: current beats historical, then newer beats
    older.
  - Knowledge entries are always `historical`; repository state is `current`.
- **Budgets.**
  - `context.maxTokens` (default 24000), per-category caps, and per-role overrides.
  - Required items are kept or the build throws `ContextBudgetError`; they are never
    silently dropped.
  - Other items are added by priority. `truncatable` items are cut with a marker.
  - Tokens are estimated (`HeuristicTokenCounter`, `exact: false`). Plug in an exact
    `TokenCounter` if one becomes available.
- **On demand.**
  - Sources are loaded only if the role needs one of their categories.
  - Repository requests come from the profile (`head`, `status`, `tree`,
    `conventions`).
  - Large or native material (AGENTS.md/CLAUDE.md, files) is pointed to, not inlined:
    agents run in the worktree and the CLIs load their own instruction files.

### 14. Project memory (`src/memory/`)

Durable project knowledge in the managed repository's `.harness/`: `project.md`,
`architecture.md`, `conventions.md`, `decisions.json`, `config.json` (owned by
validation) and `tasks/<id>.json`. User documentation: `docs/project-memory.md`.

- **Only structured, reviewed changes.** Every change is a `MemoryUpdate` (operations
  in `updates.ts`). `applyOperations` is pure and all-or-nothing.
  `ProjectMemoryManager.apply` needs an approver returning exactly `true`. Never add a
  path that writes memory without one, and never rewrite a whole file from agent
  output.
- **Compare-and-swap.** Updates carry each touched file's hash (`base`). Applying
  re-checks it before and after the review, so it never overwrites hand edits.
  - New files use `wx`; task records are append-only.
  - Symlinked `.harness`/files are refused.
  - Nothing is committed, and AGENTS.md/CLAUDE.md are never written.
- **Review state lives outside the repo** (`MemoryApprovalStore`, sha256 per file).
  - Unapproved content (hand edits, commits, agents) is rendered as untrusted
    `repository` data. Approved content is rendered as `user`.
  - All memory has `authority: 'historical'`.
- **Read at the base commit** in workflows (`load(root, { ref })`), like
  `.harness/config.json`, so worktree edits by agents never count.
- **Content rules** (`contentProblems`): no secrets (including `[REDACTED]` markers),
  no code, no transcripts, and no sensitive or escaping evidence paths. Agent proposals
  are redacted on parse, and dropped items are sanitized before review, so secrets stay
  out of run state too.
- **Instruction files take precedence.** Memory that duplicates or contradicts
  AGENTS.md/CLAUDE.md (`compareWithInstructions`, lexical) is dropped at init and
  omitted from context.
- **Staleness** is Git-only (`detectStaleMemory`).
  - Context marks stale items "possibly outdated".
  - Persisting the marks goes through `proposeInvalidation` and a review.
- **Init** (`init.ts`) runs four steps: `inspect` (read-only `inspector` role, portable
  schema, evidence required), then `normalize` (deterministic), then `review`
  (approval gate), then `apply`. The agent never writes.

### 15. Persistence, resuming and compaction (`src/persistence/`)

User documentation: `docs/task-state.md`.

- **Atomic and verifiable.** Every durable write goes through `writeFileAtomic` (temp
  file, fsync, rename, directory fsync). Records use checksummed envelopes with a
  `.bak` of the previous good version. Never write state files any other way.
- **Port first.** Callers depend on `RecordStore<T>` / `WorkflowRunStore`, never on
  files, so a SQLite backend can replace `FileRecordStore`. State lives outside
  repositories (`persistence.directory`, default `~/.orch.id/state`).
  The unused `stateDirectory` key is kept only for compatibility.
- **Checkpoints.** The engine saves at step start and after every transition, with a
  `resumePoint`. Keep both saves when changing the loop: the post-transition save is
  what makes "completed steps are not repeated" true.
- **Resume re-derives authority.** `resume` re-runs preflight (write permission,
  agents, capabilities) and asks approvals again. It requires the same definition
  fingerprint, the worktree still present, and the lease. Never read permissions,
  approvals or validation authorization back from stored state.
  `resumeFeatureWorkflow` requires a validation plan with the original fingerprint.
- **Task state is a projection** (`projectFeatureTaskState`, pure) of the run state,
  written by `FeatureTaskRecorder` as `onCheckpoint`. The run state stays the source
  of truth. Requirements are stored verbatim in their own field. Verbose outputs go
  to the archive, referenced by id.
- **Compaction is deterministic and configured.**
  - `decideCompaction` uses the configured window per provider, then
    `capabilities.contextWindowTokens`, then `maxSessionTokens`; never a hard-coded
    size.
  - The summary (`buildCompactionSummary`) is built from validated workflow data, not
    by an LLM. It has no requirements or criteria fields: those stay separate
    required context items.
  - A prompt may only _drop_ a session (`freshSession`) or pick another step's session
    within the step's declared `sessionFrom` lineage on the same provider. Prompts
    can never change mode or provider.

### 16. Routing (`src/routing/`, `src/orchestration/budget.ts`)

User documentation: `docs/routing.md`. `TaskRouter.route` returns a `RoutingDecision`
that explains itself (sources, scores, origins, candidate checks, problems);
`explainRoute` renders it. Keep these invariants:

- **Deterministic by default.** Category comes from an explicit flag, the command,
  keyword/pattern rules, or the default. Rules and their weights are data; never route
  on anything an agent wrote, except through the classifier below.
- **Respect explicit no-edit instructions.** Intersect the caller's workflows
  with Architect and Review before category scoring, classification, or
  default selection. A conflicting explicit write workflow fails routing.
- **The classifier only picks a category.** It is off by default, runs read-only in a
  fresh session, gets the request as redacted untrusted data, and its answer is
  schema-validated. Out-of-set or low-confidence answers are rejected (the
  deterministic choice stands). It never selects providers, models, modes, workflows
  outside the allowed set, or budgets. Its category's config budget is capped at what
  the rules' choice would get, and its measured usage is deducted. Don't add fields
  to `ClassifierAnswerSchema` that influence anything else.
- **No provider is assumed better.** Built-in rules and defaults name no provider for
  a category. Provider preferences are configuration only.
- **Fallback only where no work was done.** `FALLBACK_SAFE_CODES` (`RATE_LIMITED`,
  `PROVIDER_UNAVAILABLE`, `AUTHENTICATION_FAILED`, `MODEL_UNAVAILABLE`) are the only
  codes that may switch providers mid-run; the schema refuses others. Never add
  `TIMEOUT` or `PROVIDER_FAILURE`: a write step may already have edited files.
  Sessions stay with their owner (`provider:session` ids); a chain never moves a
  session. A chain's capabilities are the intersection of its members, so
  `executeAgent` still fails closed.
- **Used-up credits are `RATE_LIMITED`** (`classifyErrorMessage`): the call did no
  work, so it may fall back. Cooldowns are per provider and model
  (`cooldownKey`); fallback entries may be `provider:model`. Without configured
  fallbacks, the other registered providers are the chain
  (`rateLimit.fallbackToOtherProviders`, default on), always after the configured
  provider, in registration order: no provider is ranked above another.
- **Candidates are checked, not trusted.** Registration, capability (write,
  structured output, model allow-list), cooldown, then health. A run with no usable
  candidate for a role does not start (`ROUTING_FAILED`). An explicit per-run provider
  disables fallbacks.
- **Chain ids are deterministic** (`fallback-<hash>` of members and codes), and the
  chains are stored in task state (`StoredRouting`) and re-registered by
  `activateRouting` on resume, so the workflow fingerprint matches.
- **Repositories can only narrow.** `ProjectRoutingSchema` has no regex rules, no
  workflow remapping, no classifier, no limits, and project budgets only lower
  configured values. Budget layering: config < category < project (lower only) <
  flags, all capped by `routing.limits`.
- **Budgets are enforced by the engine**, not by prompts: `RunBudget` is checked
  before every agent attempt; `maxDurationMs` is an active-time deadline that
  accumulates across resumes (`WorkflowRunState.activeMs`). A budget failure is
  `BUDGET_EXCEEDED`, not retryable, and never routed to `onFailure`. Tokens and cost
  count only reported usage; one attempt can overshoot.

### 17. Evaluation (`src/evaluation/`)

User documentation: `docs/evaluation.md`. Keep these invariants:

- **Deterministic scoring.** Completion, criteria, regressions and first-pass success
  come only from command exit codes run by the evaluator. A run counts as completed
  only if the workflow delivered (succeeded or reached approval) and the checks pass.
  The LLM judge is supplementary: it never feeds `outcome`. Report it separately,
  with its agreement with the checks.
- **Hidden material stays hidden.**
  - Hidden files and checks are used only in `evaluateCommit`, after `engine.run`
    returned, in a checkout outside the agent work root.
  - Never put hidden paths, names or contents into prompts or context items.
  - Keep evaluation logs in the results directory.
  - `assertSeparated` and `ContaminationMonitor` must stay in the run path.
  - Runs are sequential: a concurrent agent could see another run's evaluation
    checkout.
- **Isolation.** Every run gets a fresh `--no-hardlinks` clone without a remote. The
  source repository is only read. Snapshots never fetch, and URLs are refused.
- **No automatic approval.** Benchmarks defer approval gates and count them as
  interventions. Never add an approver that grants them.
- **Authorization.** A task's visible and hidden commands are authorized together
  (`authorizeBenchmarkTask`: trust store or explicit approval), like repository
  validation. The suite never names executables for agents, permissions or tools.
- **Fair comparisons.**
  - Every strategy gets the same requirements and acceptance criteria.
  - Order is a seeded interleaved shuffle.
  - Verdicts need intervals that exclude zero and `MIN_RUNS_FOR_VERDICT` runs, and
    always state cost ratios.
  - Built-in strategies name a provider only when the strategy is about that
    provider.
- **Reproducible and resumable.** `results.json` is written atomically after every
  run with the suite fingerprint (which covers hidden files) and the settings. Resume
  refuses mismatches.

## TypeScript and tooling conventions

- ESM only (`"type": "module"`, `module: NodeNext`). Relative imports **must** use the
  `.js` extension, even from `.ts` files.
- Strict mode plus `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`,
  `verbatimModuleSyntax`. Use `import type` for type-only imports. With
  `exactOptionalPropertyTypes`, don't pass `undefined` to optional properties —
  spread conditionally instead (see `ExecaProcessRunner`).
- TypeScript is pinned to `~6.0` because `typescript-eslint` does not yet support 7.x.
  Upgrade both together.
- ESLint: `typescript-eslint` `strictTypeChecked` + `stylisticTypeChecked`;
  formatting is Prettier's job only (`eslint-config-prettier`).
- `tsconfig.json` typechecks `src` + `test` (no emit); `tsconfig.build.json` emits
  `src` only into `dist/`.
- Tests live in `test/` mirroring `src/`, named `*.test.ts`. Unit-test adapters with a
  fake `ProcessRunner`; don't spawn the real `claude`/`codex` binaries in the default
  test suite.

## Provider adapters

User-facing details live in `docs/providers.md`. These are the rules for changing
the adapters:

- **Verify CLI behaviour; don't assume it.** Flags were taken from the installed CLIs'
  `--help` and checked with live runs (Claude Code 2.1.348, codex-cli 0.177.4). Each
  adapter lists the flags it relies on (`CLAUDE_REQUIRED_FLAGS`,
  `CODEX_*_REQUIRED_FLAGS`), and `doctor` checks them against `--help`. When you use
  a new flag, add it there.
- **Never bypass protections.** No `--dangerously-*`, `bypassPermissions`,
  `danger-full-access`, `--full-auto`, `--approve-for-me`, and no Codex `-c`
  overrides except `model_reasoning_effort` with a level from
  `CODEX_REASONING_EFFORTS` (`codex exec` has no flag for it; `assertOnlyEffortOverride`
  refuses any other). `assertNoBypassFlags` enforces this at runtime, and the args tests
  enforce it for every mode. Read-only must be enforced by the CLI itself (Claude:
  tools removed; Codex: sandbox), not by the prompt.
- **Prompts go on stdin**, never in argv.
- **Parse, don't trust.** Every CLI JSON line goes through a `looseObject` Zod schema
  that names only the fields used. Unknown event types are ignored. Exit 0 without a
  final result is `INVALID_RESPONSE`.
- **Classify errors** with `classifyErrorMessage` (HTTP status first, then message
  patterns). When you see a new CLI error wording, add a pattern and a test case.
- **Secrets**: stderr diagnostics, `processOutput` and error messages are redacted.
  Health checks read only `loggedIn` / auth kind, never email, org or key fragments.
- **JSON Schema** for `outputSchema` goes through `toPortableJsonSchema` (no
  `$schema`; closed objects). Codex additionally needs every property `required`.
- **Tests use `FakeProcessRunner` and `test/fixtures/`.** Never spawn the real CLIs
  in the suite. When a CLI's output format changes, capture a sanitized real sample
  (replace ids, paths and emails) as a fixture.
- **Manual live check** (spends a few tokens): `npm run build && node dist/cli/main.js
doctor`, then a read-only `executeAgent` call per provider in a scratch Git repo.

## Adding things

- **New provider**: add `src/providers/<id>/`, implement `AgentProvider` with honest
  `capabilities`, take a `ProcessRunner` via the constructor, add its config block to
  `HarnessConfigSchema.providers`, register it in `container.ts`, test it through
  `executeAgent` with a fake runner.
- **Orchestration tests**: build an `AgentRegistry` with `MockAgentProvider`s (see
  `test/orchestration/fixtures.ts`); never spawn real CLIs or spend tokens in the
  default test suite.
- **New workflow**: define it with `stepsFor` + `defineWorkflow`. Every agent step
  needs an `output` schema if later rules or steps depend on its answer. Route on
  validated fields, never on free text.
- **New step kind**: extend the `WorkflowStep` union, `stepsFor`, `#attempt` in the
  engine (validate its result) and `defineWorkflow` checks. The `switch` is exhaustive,
  so the compiler points at every place.
- **New CLI command**: add `src/cli/commands/<name>.ts` exporting a
  `register<Name>Command(program, ctx)` function, register it in `program.ts`, test
  via `createProgram(...)` with injected IO.
- **New dependency**: justify it. Prefer Node built-ins. No frameworks.
