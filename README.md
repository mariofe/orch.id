# orcha-harness

A reusable orchestration harness that drives external coding agents, initially the
[Codex CLI](https://github.com/openai/codex) and
[Claude Code](https://docs.anthropic.com/en/docs/claude-code), to automate
software-development workflows across repositories.

> **Status:** early. Working so far: the provider-independent agent layer, the Claude
> Code and Codex CLI adapters, the `doctor` command, a deterministic workflow
> engine (run state is in memory only), isolated Git worktrees per task, and
> command-based validation (type checks, lint, tests, builds), and a complete
> feature-development workflow (plan → implement → validate → review → correct →
> human approval); see [docs/feature-workflow.md](docs/feature-workflow.md).

## Requirements

- Node.js ≥ 22.13 (see `.nvmrc`)
- macOS is the primary target. Linux and Windows should work where practical.
- `claude` and/or `codex` installed and signed in (`claude auth login`, `codex login`).
  No separate API keys are needed. See [docs/providers.md](./docs/providers.md).

## Getting started

```sh
npm install
npm run dev -- --help        # run the CLI from source
npm run dev -- providers     # list registered providers and capabilities
npm run dev -- doctor        # check both CLIs are installed, compatible and signed in
npm run build && node dist/cli/main.js providers --json
```

## Configuration

Optional. The harness reads `harness.config.json` from the current directory, or a
file passed with `--config <path>`. All keys are optional, and unknown keys are rejected.

```json
{
  "defaultProvider": "claude-code",
  "logLevel": "info",
  "providers": {
    "claude-code": { "timeoutMs": 600000, "model": "sonnet", "allowedTools": ["Bash(npm test)"] },
    "codex": { "timeoutMs": 600000, "skipGitRepoCheck": false }
  },
  "persistence": { "backend": "file" },
  "context": { "compaction": { "contextWindows": { "codex": 272000 } } }
}
```

Permissions, session handling, structured output, error codes and known limitations
of each CLI are covered in [docs/providers.md](./docs/providers.md).

## Workflows

Workflows are typed and deterministic. Agents produce validated structured output,
and code decides what happens next:

```ts
import { z } from 'zod';
import { createContainer, defineWorkflow, END, loadConfig, stepsFor } from 'codexclaude-harness';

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

Config (`harness.config.json`):

```json
{ "workspaces": { "root": "/path/outside/repos", "branchPrefix": "harness/" } }
```

The default root is `~/.codexclaude-harness/worktrees`.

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
} from 'codexclaude-harness';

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
Logs default to `~/.codexclaude-harness/validation-logs`. Commands you write in your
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

Runs checkpoint to disk (`~/.codexclaude-harness/state`) with atomic, checksummed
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
  config/          Zod-validated configuration
  providers/       Claude Code and Codex adapters + registry
  infrastructure/  subprocess execution (execa)
  context/         context assembly: roles, budgets, sanitizing, manifests
  memory/          project memory in .harness/: reviewed updates, staleness, init
  persistence/     atomic file records, run checkpoints, leases (SQLite-ready port)
  workflows/       workflow and step definitions
  workspace/       Git worktree per task: create, inspect, diff, merge, clean up
  validation/      authorized validation commands, runner, output filtering
  orchestration/   workflow engine and run state machine
  cli/             Commander CLI
  container.ts     composition root (dependency injection)
```

See [AGENTS.md](./AGENTS.md) for the architectural decisions and conventions.
