# codexclaude-harness

A reusable orchestration harness that drives external coding agents, initially the
[Codex CLI](https://github.com/openai/codex) and
[Claude Code](https://docs.anthropic.com/en/docs/claude-code), to automate
software-development workflows across repositories.

> **Status:** early. Working so far: the provider-independent agent layer, the Claude
> Code and Codex CLI adapters, the `doctor` command, and a deterministic workflow
> engine (run state is in memory only).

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
  "stateDirectory": ".harness",
  "logLevel": "info",
  "providers": {
    "claude-code": { "timeoutMs": 600000, "model": "sonnet", "allowedTools": ["Bash(npm test)"] },
    "codex": { "timeoutMs": 600000, "skipGitRepoCheck": false }
  }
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
  context/         repository context gathering
  persistence/     workflow run state (in-memory store)
  workflows/       workflow and step definitions
  orchestration/   workflow engine and run state machine
  cli/             Commander CLI
  container.ts     composition root (dependency injection)
```

See [AGENTS.md](./AGENTS.md) for the architectural decisions and conventions.
