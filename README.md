# orch.id

A reusable orchestration harness that drives external coding agents, initially the
[Codex CLI](https://github.com/openai/codex) and
[Claude Code](https://docs.anthropic.com/en/docs/claude-code), to automate
software-development workflows across repositories.

> **Status:** early, but usable from the command line: five workflows (`quick`, `fix`,
> `feature`, `review`, `architect`), a Git branch per task (in your checkout or an isolated worktree), command-based
> validation, independent review, reviewed project memory, and durable task state with
> resume and cancel, and explainable routing of tasks to workflows, providers and
> models with fallbacks and budgets, plus a benchmark framework to compare strategies.
> See [docs/feature-workflow.md](docs/feature-workflow.md), [docs/task-state.md](docs/task-state.md),
> [docs/routing.md](docs/routing.md) and [docs/evaluation.md](docs/evaluation.md).

## Requirements

- Node.js ≥ 22.13 (see `.nvmrc`)
- macOS is the primary target. Linux and Windows should work where practical.
- `claude` and/or `codex` installed and signed in (`claude auth login`, `codex login`).
  No separate API keys are needed. See [docs/providers.md](./docs/providers.md).

## Choose your models first

> [!IMPORTANT]
> **Without a config file, every agent runs on its CLI's default model**, which is
> often the most capable and most expensive one, and can use up your plan's tokens
> quickly. Set a model per provider before your first task.

For a new installation, create `~/.orch.id/config.json` (or
`$HARNESS_HOME/config.json`). Existing installations keep using their current
data directory until it is migrated.

```json
{
  "providers": {
    "claude-code": { "model": "sonnet" },
    "codex": { "model": "gpt-6.2-sol" }
  }
}
```

- Use any model name the provider's CLI accepts (Claude Code: `sonnet`, `haiku`,
  `opus` or a full id; Codex: the names `codex` lists for your account).
- The file lives in your home folder, never in a repository: the harness doesn't
  read its own configuration from the code it works on.
- Set a reasoning effort per provider too (`"effort": "medium"`), or per phase
  (below). See [Reasoning effort](#reasoning-effort). Without one, Claude Code and
  Codex use their own default (for Codex, `model_reasoning_effort` in
  `~/.codex/config.toml`).

Check it, without spending tokens:

- `harness doctor` prints a `Models` line, and a warning for each provider without one.
- `harness route "some task"` shows the model each role will use.
- The dashboard shows a one-line warning while no model is configured. Change the
  models on its **Settings** page: it writes `providers.<id>.model` into the config
  file (keeping everything else in it) and uses it for new tasks right away, no
  restart. **Show in file manager** there opens the file in Finder (Explorer, or your
  file manager on Linux).
- **Settings → Phase defaults** sets an agent, model and reasoning effort for a
  phase, across all workflows or for one workflow. Changes apply to new tasks
  immediately. Project settings and per-task selections can override them.

To spend more only where it matters, set models per role (`workflows.<kind>.models`,
e.g. `"feature": { "models": { "reviewer": "opus" } }`), per project
(`.harness/config.json`), or per run (`--model reviewer=opus`). See
[Configuration](#configuration).

### Reasoning effort

How long the model thinks before it answers. Higher is better on hard problems but
slower and uses more tokens on every call, so start low and raise it where a result
falls short.

| Level     | Good for                                                                   |
| --------- | -------------------------------------------------------------------------- |
| `minimal` | Mechanical edits: renames, typos, formatting (Codex only, not every model) |
| `low`     | Small, clear changes: a one-line fix, a quick edit                         |
| `medium`  | Everyday implementation and bug fixes with a clear plan. A good default    |
| `high`    | Planning, code review, tricky bugs                                         |
| `xhigh`   | Architecture, hard debugging, large refactors. Noticeably more tokens      |
| `max`     | Only the hardest problems, after `high` fell short                         |

Suggested per phase: planner, reviewer, architect and critic `high`; implementer and
corrector `medium`; quick edits `low`. The dashboard marks the suggestion in every
effort dropdown and explains each level.

Set it per provider (`providers.<id>.effort`, or **Settings → Models** in the dashboard),
per phase (`workflows.<kind>.efforts`, e.g. `"feature": { "efforts": { "reviewer":
"high" } }`, or **Phase defaults**), per task (the task dialog's advanced settings),
per quick edit request, or per run (`--effort high`, `--effort reviewer=xhigh`).
Claude Code gets `--effort`; Codex gets `-c model_reasoning_effort="…"`, the one
config override the harness ever passes. Codex's `ultra` and `persistent` levels are
not offered: they make Codex start its own sub-agents or keep working on its own.

## Getting started

```sh
npm install && npm run build && npm link   # puts `harness` on your PATH
# or, from source without linking: npm run dev -- <command>

cd ~/code/my-app
harness doctor          # providers installed and signed in? project configured?
harness init            # propose validation commands and project memory, for your review
git add .harness && git commit -m "Add harness project config"
harness fix "The date picker shows yesterday for users east of UTC"
```

Nothing is merged or pushed for you. Every code-changing task works on its own
branch, named for the work: `<type>/<two or three words>-<hash>`, e.g.
`feature/retry-button-dashboard-3f9a2c1` or `bugfix/date-picker-shows-0b7e4d2`. The
type comes from the task's category (`feature`, `bugfix`, `test`, `chore`), the words
from your request, and the hash from the task id. The task commits its work there, with a
message describing the change (title, plan summary, what the agent changed, files).

By default the branch is created and **checked out in your repository**, and stays
checked out when the task ends: your IDE shows it, and you can switch away and back
with plain `git switch`. This needs a clean checkout. When yours has uncommitted
changes, a Git operation in progress, or another task's branch checked out, the task
uses a separate worktree instead and says so (its branch stays checked out there).
Pass `--worktree` (or tick the option in the dashboard) to always leave your checkout
alone, or set `"workspaces": { "mode": "worktree" }`. Inspect with `harness diff` and
merge with Git yourself.

## Local web dashboard

When developing orch.id, run `npm run dashboard:dev` and open
[the dev dashboard](http://127.0.0.1:5173/). Vite refreshes frontend edits.
Backend edits reload after active tasks and approval prompts finish, and the
browser reconnects. Both listeners bind to loopback. Use `--port` and
`--api-port` to change the frontend and backend ports, and `--project` or
`--config` to pass the same options as the regular dashboard. Live logs and
other in-memory state are cleared on backend reload; saved runs remain available.

From the harness checkout, install dependencies and start the dashboard:

```sh
npm install
npm run dashboard -- --project ~/code/my-app
```

The dashboard never changes the orch.id checkout it runs from. You can add it as a
project to look at its tasks, but starting, resuming or retrying tasks, quick edits,
switching its branch and memory or config edits are refused there; use the CLI or
your editor for orch.id itself.

Open [the dashboard](http://127.0.0.1:4173/). Omit `--project` to choose a
repository in the browser, or pass a different checkout path. In **Add project**, type
part of a repository's folder name to search your home folder, or type a path such
as `~/code/` to browse folders and complete names. Use
`--port 4180` to choose another loopback port and `--config /path/to/config.json`
to use a particular harness configuration. The CLI continues to work independently.

The browser uses the same providers, task checkpoints, worktrees, validation
authorization, and memory review as the CLI. Select a workflow or let routing
choose it, and override the agent or model per role when creating a task.
Quick, Fix and Feature work happens on a task branch checked out in your project
folder (if the checkout is clean), and orch.id leaves that branch checked out when
the task ends. Keep it checked out while the task runs. Select **Use a separate
worktree** to leave your checkout alone.
Choose **Stay on current branch** under **Git checkout** to work directly on a
clean, checked-out branch. The task starts from HEAD and leaves its edits
uncommitted for review.
To use a skill in a task or a quick edit, type `/` (Claude Code) or `$` (Codex)
in the prompt and pick one from the suggestions (arrow keys, then Enter or Tab;
Escape closes them). Skills you used recently come first. **Browse skills**
lists every local skill with its description and adds a reference sentence. The
skills a prompt mentions appear as chips above it; remove one with its ×. In
Quick edit a chip turns amber when the skill belongs to the other agent. Each
agent only uses its own skills, so in a task with both agents, mention the skill
for each one that should use it. Enabled Claude Code plugin skills appear with
their plugin names (`/plugin:skill`). Project skills need to be present in the
checkout the task uses.

Press `N` for a new task or `/` to search the queue. Open a task to follow its
execution path, inspect logs, diffs, validation and review, or act on an
approval. **Decide later** pauses an approval checkpoint so you can resume it.
**Retry** on a failed or canceled task starts a new task with the same request,
workflow, agents, models and base commit; the original task and its branch stay.
If setup failed before a checkpoint, Retry uses the original form settings while
the failed task is still in the dashboard. A Git base of `HEAD` is resolved again.
The branch your project checkout is on is shown next to the project name and on
each task, highlighted when it is detached or a task branch. Click it to check out
another local branch. The switch is refused while files have uncommitted changes
(commit or stash them yourself first), during a merge or rebase, or while a task or
quick edit is working in that checkout. Branches a task worktree has checked out
are listed but can't be picked. Git hooks don't run on the switch.

**Quick edit** is a terminal-style prompt for small changes without starting a
task. Pick the project, the agent and optionally a model and reasoning effort
(`Low` is suggested; raise it for a tricky change), type what you want and
press Enter. The agent edits the files in your project folder on the branch you
have checked out: no task branch, no validation, no review, no commit, so the
changes show up in your IDE as uncommitted edits. Follow-up requests continue the
same agent session; **New conversation** starts fresh. Each request is one agent
call, and the files it changed are listed under its output. Use a task when you
want validation and review.

The **Git diff** tab shows the task's branch, worktree and commit count, with
commands to copy for opening the worktree, reviewing, merging and pushing. You
run them yourself: the dashboard never pulls or pushes.
Live browser-run log lines are held by the dashboard process. Saved outputs
and attempt history come from the harness store, including runs started by
the CLI. Benchmarks compares saved results under `$HARNESS_HOME/benchmarks`
(default `~/.orch.id/benchmarks`).

**Settings → Commands** lets Claude Code run commands such as `npm test` or
`npm run <script>` while it edits, so it can check its own work. Nothing is allowed
until you tick it; see `docs/providers.md`.
**Settings → Appearance** offers System, Light, and Dark and saves your choice in
the browser. Usage and task details show estimated context tokens left per
agent, based on the latest reported turn. Tool calls can inflate the turn
total by processing the same input again. This metric describes context
headroom. For an agent without a reported context window, set its model's
window in `context.compaction.contextWindows` in harness config.

In **Settings → Agents**, click **Check sign-in** to check a provider’s CLI and
sign-in, or **Usage limits** to read its account limits and reset times. Codex uses its local App Server. Claude Code runs its built-in usage
screen in a temporary terminal, which requires Python 3 on macOS or Linux.

The dashboard is a single-user local service bound to `127.0.0.1`. Its API
checks the loopback host and origin, and browser writes require a same-origin
request. Keep the port local. A shared deployment would need authentication
and project-level authorization before exposing the API.

## Commands

| Command                     | What it does                                                                                     | Writes code?     |
| --------------------------- | ------------------------------------------------------------------------------------------------ | ---------------- |
| `harness init`              | Proposes `.harness/config.json` and project memory; writes only what you approve                 | `.harness/` only |
| `harness run "task"`        | Picks the workflow from the request (see [routing](docs/routing.md)), then runs it               | depends          |
| `harness route "task"`      | Dry run: which category, workflow, providers, models and budget, and why                         | no               |
| `harness quick "task"`      | One agent makes a small change and commits it on a task branch                                   | task branch      |
| `harness fix "task"`        | Implement → validate → one correction if validation fails                                        | task branch      |
| `harness feature "task"`    | Plan → implement → validate → independent review → one correction if needed → your approval      | task branch      |
| `harness review [focus]`    | Independent, read-only review of existing changes                                                | no               |
| `harness architect "task"`  | Proposal and independent critique, as Markdown                                                   | no               |
| `harness status [task]`     | Active and completed tasks, or one task in detail                                                | no               |
| `harness resume <task>`     | Continues an interrupted or paused task from its last checkpoint                                 |                  |
| `harness cancel <task>`     | Stops a running or paused task; keeps its worktree                                               | no               |
| `harness diff <task>`       | A task's changes against its base commit                                                         | no               |
| `harness doctor`            | Provider CLIs, rate-limit cooldowns, project config, validation trust, roles                     | no               |
| `harness bench run <suite>` | Compares strategies on benchmark tasks with hidden checks (see [evaluation](docs/evaluation.md)) | snapshots only   |

Task ids can be shortened to any unique prefix. Every command has `--help` with
examples; most have `--json` for scripting. Every task command also takes
`--dry-run` (show the routing decision, run nothing), budget flags (`--max-attempts`,
`--max-duration`, `--max-tokens`, `--max-cost`), `--no-fallback` and `--no-check`.

### Examples

```sh
# Small, low-ceremony change. No validation unless you ask for it.
harness quick "Rename the --verbose flag to --debug in src/cli.ts"
harness quick "Bump the retry limit to 5" --validate --only unit

# Bug fix without a correction round, Claude Code implementing, 30 minutes per step.
harness fix "Login fails when the email has uppercase letters" \
  --provider claude-code --max-corrections 0 --timeout 30m

# Full feature. Mix providers per role and pick models.
harness feature "Add CSV export to the report page" \
  --agent planner=claude-code --agent implementer=codex --agent reviewer=claude-code \
  --model reviewer=opus --fail-fast

# Review your uncommitted changes, everything since main, or a task's branch.
harness review
harness review --base main "Look closely at error handling" --fail-on-findings
harness review --task csv-export-20261218-1012

# Architecture proposal with up to two optional revisions, saved as Markdown.
harness architect "Split billing into its own service" --max-revisions 2 -o billing.md

# Let the harness pick the workflow, or just see what it would pick.
harness route "Users see a blank page after logging out"
harness run "Users see a blank page after logging out" --max-attempts 8 --max-duration 45m
harness run "Look over the auth changes on this branch" --read-only --base main

# Inspect, then merge yourself.
harness status
harness diff csv-export        # unique prefix is enough
git merge harness/csv-export-20261218-1012-ab12cd
```

Every result ends by saying which solution is final. An architect report ends
with **Final solution**: the last proposal, plus any changes the critic still
requires when no revision addressed them. It then gives a **Suggested prompt for
the implementation** to paste into `harness feature "…"`. In the dashboard, **Start
feature task with it** opens New task with that prompt filled in. Feature, fix and
quick results end with the final version. After a correction, that is the corrected
round: it was validated but not reviewed again, so the review shown is of the first
round. A review ends with a one-line conclusion. These summaries are built from the
run's results, not by another agent call.

### Approvals, pausing and resuming

- `feature` asks for your approval at the end. In a terminal it asks right away.
  Without one (CI, a script, output piped), the run **pauses** (exit code 3) and
  tells you how to continue:

  ```sh
  harness diff <task>                 # look first
  harness resume <task> --approve     # approve and finish
  harness cancel <task>               # or drop it (the worktree is kept)
  ```

  `--approve` exists only on `resume`, for a task you could inspect first.

- A repository's validation commands run code from that repository, so the
  harness runs them only after you trust them. It asks in a terminal. Otherwise,
  review them with `harness doctor` and trust them with
  `harness doctor --trust-validation`. Trust covers those exact commands; changing
  any of them asks again.
- `init` never writes without a yes at the terminal.
- **Ctrl-C** stops the task safely: agents and commands are terminated, and the
  worktree and checkpoint are kept. `harness resume <task>` continues it. A second
  Ctrl-C exits immediately.
- `harness cancel <task>` works from another terminal too. It asks the running
  process to stop, waits (`--wait 30s`), and marks paused or orphaned tasks canceled.

Exit codes: `0` success, `1` failure (including validation that never passed, a
rejected approval, an exhausted budget, no available provider, or
`review --fail-on-findings` with findings), `2` usage error,
`3` paused for approval, `130` canceled.

## Configuration

Settings come from these layers. Later layers win, field by field:

1. **Built-in defaults.** Planner, reviewer and architect use `claude-code`;
   implementer, corrector and critic use `codex`. Each agent is called at most
   once per task: `feature` is plan → implement → review → one correction if needed,
   `fix` is implement → one correction if validation fails, and `quick` is one
   implementation call. `maxCorrections` is 0 or 1 (default 1; `quick` 0). `architect` produces one proposal and one
   independent critique by default. It returns any remaining concerns with the
   proposal. Set `workflows.architect.maxRevisions` or pass `--max-revisions` to
   allow further rounds.
2. **Global** `~/.orch.id/config.json` (or `$HARNESS_HOME/config.json`),
   then a file passed with `--config <path>`. These may set anything below.
3. **Project** `.harness/config.json` in the repository: the `workflows` block, and
   a restricted `routing` block (keyword rules, per-category settings, fallbacks,
   lower budgets). Between global and project, global
   `routing.categories.<category>` settings apply to the routed category.
4. **This run's flags**: `--provider`, `--agent role=id`, `--model [role=]name`,
   `--timeout`, `--max-corrections`, `--max-revisions`, `--validate`, `--only`,
   `--fail-fast`, `--validation-timeout`.

Within a layer, `workflows.defaults` applies to every workflow, and
`workflows.<name>` overrides it. Global config example:

```json
{
  "providers": {
    "claude-code": { "model": "sonnet", "timeoutMs": 1800000 },
    "codex": { "timeoutMs": 1800000 }
  },
  "workflows": {
    "defaults": { "timeouts": { "validation": 1200000, "implementer": 3600000 } },
    "fix": { "maxCorrections": 0, "agents": { "implementer": "claude-code" } },
    "feature": { "models": { "reviewer": "opus" }, "validation": { "failFast": true } },
    "architect": { "maxRevisions": 2 }
  },
  "workspaces": { "mode": "project-checkout", "root": "/Users/me/harness-worktrees" },
  "context": { "maxTokens": 24000, "compaction": { "contextWindows": { "codex": 272000 } } }
}
```

Timeouts are milliseconds in config files; flags also accept `90s`, `20m` or `1h30m`. Roles:
`planner` (feature), `implementer`, `reviewer`, `corrector` (feature, fix and quick),
`architect` and `critic` (architect), and the `validation` step's timeout.

Project config (`.harness/config.json`, committed with the code):

```json
{
  "validation": {
    "commands": [
      { "id": "typecheck", "kind": "typecheck", "run": ["npm", "run", "typecheck"] },
      { "id": "unit", "kind": "unit-test", "run": ["npm", "test"] }
    ]
  },
  "workflows": {
    "defaults": { "agents": { "reviewer": "codex" } },
    "fix": { "maxCorrections": 0, "validation": { "only": ["unit"] } }
  }
}
```

A project can only choose among the providers you have, and set models, limits and
which validation commands run. It can't set executables, permissions, tool lists or
paths, and it can't turn validation off for `fix` or `feature`. Validation commands are
read from the task's **base commit**, so an agent editing `.harness/config.json` in its
worktree changes nothing. Workflow settings are read from your checkout, which agents
never write to. `harness doctor` shows the effective provider for each role, and every
run prints its settings, marking those that come from the project or from flags.

The harness no longer reads a `harness.config.json` from the current directory on
its own. A repository you are working in shouldn't configure the tool that runs
agents on it. Pass such a file with `--config` if you want it.

### Routing, fallbacks and budgets

`routing` in the global config decides which workflow a request gets and adds
per-category settings, fallback providers and budgets. The defaults assume no
provider is better than another; a classifier agent is off unless you enable it.

```json
{
  "routing": {
    "categories": {
      "simple-change": { "agents": { "implementer": "claude-code" } },
      "complex-feature": { "budget": { "maxDurationMs": 7200000 } }
    },
    "fallbacks": { "default": ["claude-code", "codex"] },
    "budget": { "maxAgentAttempts": 30 },
    "limits": { "maxCostUsd": 20 }
  }
}
```

A rate-limited (or signed-out, or unavailable) provider is skipped for a cooldown and
the role falls back to the next listed provider. Timeouts and other failures never
switch providers. Budgets stop a task as failed before it exceeds them; a repository
can only lower them, and `routing.limits` caps even your flags. Everything is in
[docs/routing.md](docs/routing.md).

### Benchmarks

`harness bench` runs benchmark tasks under several strategies, each run in a fresh
snapshot of the task's commit, and compares them. The strategies range from one agent
alone to the complete multi-agent workflow, and also vary session reuse and context
budget. Hidden acceptance and regression checks run only after the agents have exited,
in a separate checkout. Success is decided by those commands, not by a model.

```sh
harness bench check suite.json --trust     # read the commands, then trust them
harness bench run suite.json -n 5          # writes report.md and report.json
```

The report gives completion, first-pass and regression rates with 95% intervals,
criteria met, time, LLM calls, tokens, corrections and human interventions. It also
says, for each strategy, whether it beat the baseline and at what cost. Suite format,
metrics and isolation are covered in [docs/evaluation.md](docs/evaluation.md).

Permissions, session handling, structured output, error codes and known limitations
of each CLI are covered in [docs/providers.md](./docs/providers.md).

## Using it as a library

Everything the CLI does goes through `container.taskService` (`start`, `review`,
`architect`, `init`, `resume`, `cancel`, `list`, `diff`), and you can build your
own workflows with the same engine:

### Custom workflows

Workflows are typed and deterministic. Agents produce validated structured output,
and code decides what happens next:

```ts
import { z } from 'zod';
import { createContainer, defineWorkflow, END, loadConfig, stepsFor } from 'orch.id';

const Input = z.object({ task: z.string() });
const Review = z.object({ approved: z.boolean(), issues: z.array(z.string()) });
const step = stepsFor(Input);

const implement = step.agent({
  id: 'implement',
  mode: 'write',
  prompt: (ctx) =>
    ctx.failure
      ? `Fix these review issues: ${JSON.stringify(ctx.failure.failure.details)}`
      : `Implement: ${ctx.input.task}`,
});
const review = step.agent({
  id: 'review',
  agent: 'codex',
  output: Review,
  retry: { maxAttempts: 2 },
  prompt: () => 'Review the uncommitted changes.',
  next: [{ to: END, when: (r) => r.approved }],
});
const gate = step.validation({
  id: 'gate',
  maxVisits: 3,
  onFailure: 'implement',
  validate: (ctx) => ({ passed: false, issues: ctx.require(review).issues }),
});

const workflow = defineWorkflow({
  id: 'implement-and-review',
  input: Input,
  output: Review,
  steps: [implement, review, gate],
  defaultAgent: 'claude-code',
  result: (ctx) => ctx.require(review),
});

const { workflows } = createContainer(await loadConfig());
const result = await workflows.run(
  workflow,
  { task: 'Add input validation' },
  {
    workingDirectory: process.cwd(),
    allowWrite: true,
  },
);
```

See AGENTS.md §9 for the engine's rules: state machine, retries, bounds, approvals
and cancellation.

### Parallel task graphs

Use `workflows.runGraph(tasks, options)` when a job has independent pieces. Each
task names its prerequisites and gets a separate worktree from the same pinned
base commit. A task sees its prerequisite changes and direct prerequisite
outputs. Shared project notes go in `sharedContext`, and private task notes go
in that task's `context`.

```ts
const result = await workflows.runGraph(
  [
    { id: 'inspect', prompt: 'Identify the conventions used under docs/.' },
    {
      id: 'setup-guide',
      dependsOn: ['inspect'],
      agent: 'codex',
      mode: 'write',
      writes: ['docs/setup.md'],
      prompt: 'Write a short setup guide in docs/setup.md.',
    },
    {
      id: 'contributing-guide',
      dependsOn: ['inspect'],
      agent: 'codex',
      mode: 'write',
      writes: ['docs/contributing.md'],
      prompt: 'Document how to contribute in docs/contributing.md.',
    },
  ],
  {
    repository: process.cwd(),
    base: 'HEAD',
    concurrency: 2,
    allowWrite: true,
    validationPlan, // An authorized, nonempty ValidationPlan.
    approvals: askUser, // An ApprovalHandler supplied by the caller.
  },
);
```

The default concurrency is one. Read-only tasks can run in parallel. Concurrent
writers need disjoint, exact repository-relative `writes` lists. A writer
without a list runs without another writer. A task fails if its commit changes files outside its declared list. Failed tasks block their descendants while independent tasks
can finish. Pass an `AbortSignal` or cancel the live graph with
`workflows.cancel(runId)` if you supplied a run ID.

When implementation tasks succeed, the engine combines their commits in a
separate integration worktree. Overlapping modifications by independent tasks
and Git conflicts need an explicit `resolveConflict` callback. The callback
works in that worktree, stages unmerged paths, and returns `true` to proceed.
An unresolved conflict keeps the worktree for inspection. Integrated changes
must pass command validation before the approval handler sees the exact commit.
A successful result leaves that commit on a local integration branch for you
to inspect and merge. Graph runs use the TypeScript API and report their state
in the result. Existing workflow checkpoints still apply to regular workflows.

### Isolated Git workspaces

Pass `workspace` instead of `workingDirectory` to run a task in its own Git worktree
and branch, created from an explicit base commit:

```ts
const { workflows, workspaces } = createContainer(await loadConfig());
const result = await workflows.run(
  workflow,
  { task: 'Add input validation' },
  {
    allowWrite: true,
    workspace: { repository: process.cwd(), base: 'main' },
  },
);

const ws = result.state.workspace; // { taskId, branch, path, warnings, finalization }
// Uncommitted changes in your checkout are NOT included, and are never touched;
// ws.warnings says so when there are any.

const changes = await workspaces.changes(ws.taskId); // files, untracked, +/- summary
await workspaces.commit(ws.taskId, 'Add input validation');
await workspaces.merge(ws.taskId, { into: 'main', approve: async (req) => askUser(req) });
await workspaces.remove(ws.taskId, { approve: async (req) => askUser(req) });
```

- A successful run that changed nothing has its workspace removed. Any other run
  keeps it. A failed or canceled run is preserved for debugging.
- Merging, and removing a workspace that holds work, both need your approval.
- The harness never stashes, resets or discards your changes, and never pushes.
- Worktrees isolate changes. They are **not** a security sandbox: the agent's
  permission mode is what limits it.

Config (global `config.json`):

```json
{ "workspaces": { "root": "/path/outside/repos" } }
```

The default root is `~/.orch.id/worktrees`. To name task branches by task
id instead (`harness/<task>`, the old naming), set `"branchPrefix": "harness/"`.

### Validation

Validation runs real commands and judges them only by their exit codes. A project
declares its commands in `.harness/config.json` as argv arrays. They run without a
shell:

```json
{
  "validation": {
    "failFast": false,
    "commands": [
      { "id": "typecheck", "kind": "typecheck", "run": ["npm", "run", "typecheck"] },
      { "id": "lint", "kind": "lint", "run": ["npm", "run", "lint"] },
      { "id": "unit", "kind": "unit-test", "run": ["npm", "test"] },
      {
        "id": "integration",
        "kind": "integration-test",
        "run": ["npm", "run", "test:integration"],
        "timeoutMs": 900000
      },
      { "id": "build", "kind": "build", "run": ["npm", "run", "build"] },
      {
        "id": "api-check",
        "kind": "custom",
        "run": ["node", "scripts/check-api.mjs"],
        "cwd": "packages/api"
      }
    ]
  }
}
```

This file is repository content, so the harness never runs it without your approval.
An approval is remembered for exactly those commands in that repository, and asked
for again when anything changes. Read the config from the base commit and authorize
it before the run:

```ts
import {
  authorizeValidation,
  detectProject,
  formatValidationFeedback,
  loadProjectConfig,
  runValidationCommands,
  validationReportOf,
} from 'orch.id';

const { git, validation, validationTrust } = container;
const loaded = await loadProjectConfig({ directory: repo, ref: 'main', git });
const commands = loaded?.commands ?? (await detectProject(repo)).suggestions; // suggestions only
const auth = await authorizeValidation({
  repositoryRoot: repo,
  commands,
  source: loaded ? 'project-config' : 'suggested',
  trustStore: validationTrust,
  approve: async (req) => askUser(req.commands.map((c) => c.display)),
});
if (!auth.authorized) throw new Error('validation commands not approved');

const check = step.validation({
  id: 'check',
  onFailure: 'fix',
  maxVisits: 3,
  validate: runValidationCommands({ runner: validation, plan: auth.plan }),
});
const fix = step.agent({
  id: 'fix',
  mode: 'write',
  next: 'check',
  prompt: (ctx) => formatValidationFeedback(validationReportOf(ctx.failure?.failure)!),
});
```

Each command result has the command, exit code, duration, status, the relevant error
output (filtered and truncated), parsed diagnostics, and the path to the full log.
Logs default to `~/.orch.id/validation-logs`. Commands you write in your
own code can use `ValidationPlan.fromCode([...])` directly.

### Context management

Agent prompts are assembled by a `ContextBuilder` from categorized items: harness and
role instructions, project knowledge, requirements, acceptance criteria, progress,
repository state, execution results and (for continued sessions only) session history.
Each role sees only what its profile allows. For example, the reviewer never sees the
implementer's output. Repository content and agent output are framed as untrusted data,
and secrets and sensitive environment values are removed. Budgets are configurable,
and token counts are estimated. Every agent attempt records a manifest of which
sources were included, deduplicated, superseded, excluded or dropped for budget:

```json
{
  "context": {
    "maxTokens": 24000,
    "categories": { "repository": 8000 },
    "roles": { "reviewer": { "maxTokens": 40000 } }
  }
}
```

Inspect manifests in `result.state.attempts[i].context`.

### Project memory

Each managed repository can keep reviewed project memory in `.harness/`: purpose,
stack, architecture, constraints, conventions, limitations, recurring problems,
architectural decisions (with timestamp, rationale, source and status) and completed
task summaries. `runProjectInit` has a read-only agent propose initial memory, which
you review before anything is written. Later changes are structured updates that you
approve. Memory never holds secrets, code or conversations. Memory that the repository
has moved past is flagged as outdated, and memory never repeats or overrides
AGENTS.md/CLAUDE.md. See [docs/project-memory.md](docs/project-memory.md).

### Task state, resuming and compaction

Runs checkpoint to disk (`~/.orch.id/state`) with atomic, checksummed
writes and backup recovery. An interrupted run (crash, killed process, lost
approval) resumes with `engine.resume(workflow, runId)`, or
`resumeFeatureWorkflow(deps, { taskId, validationPlan })`, without repeating
completed steps. Each feature task keeps a compact record:

- requirements and acceptance criteria, plan and stage
- sessions, worktree and base commit
- validation, review findings and corrections
- final status

Verbose output is archived. When a correction session outgrows the configured
budget for its provider, it restarts fresh with a deterministic summary. The
requirements stay outside that summary. See [docs/task-state.md](docs/task-state.md).

## Development

| Command             | What it does                                     |
| ------------------- | ------------------------------------------------ |
| `npm run check`     | typecheck + lint + format check + tests + build  |
| `npm run typecheck` | `tsc --noEmit` over `src` and `test`             |
| `npm run lint`      | ESLint (typescript-eslint, strict, type-checked) |
| `npm run format`    | Prettier                                         |
| `npm test`          | Vitest                                           |
| `npm run build`     | Compile `src/` to `dist/`                        |

## Architecture

```
src/
  core/            agent abstraction, errors, logger (provider-independent)
  config/          Zod-validated configuration and layered workflow settings
  providers/       Claude Code and Codex adapters + registry
  infrastructure/  subprocess execution (execa)
  context/         context assembly: roles, budgets, sanitizing, manifests
  memory/          project memory in .harness/: reviewed updates, staleness, init
  persistence/     atomic file records, run checkpoints, leases (SQLite-ready port)
  workflows/       workflow and step definitions
  workspace/       Git worktree per task: create, inspect, diff, merge, clean up
  validation/      authorized validation commands, runner, output filtering
  orchestration/   workflow engine and run state machine
  workflows/       also: feature/ (quick, fix, feature), review/, architect/, tasks.ts
  cli/             Commander CLI: commands/, shared options, output formatting
  container.ts     composition root (dependency injection)
```

See [AGENTS.md](./AGENTS.md) for the architectural decisions and conventions.
