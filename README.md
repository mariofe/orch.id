# codexclaude-harness

A reusable orchestration harness that drives external coding agents, initially the
[Codex CLI](https://github.com/openai/codex) and
[Claude Code](https://docs.anthropic.com/en/docs/claude-code), to automate
software-development workflows across repositories.

> **Status:** early scaffolding. The CLI, configuration, provider registry and
> process runner are in place. The agent integrations and orchestration are not
> implemented yet.

## Requirements

- Node.js ≥ 22.13 (see `.nvmrc`)
- macOS is the primary target. Linux and Windows should work where practical.
- `claude` and/or `codex` on your `PATH` (once the adapters are implemented)

## Getting started

```sh
npm install
npm run dev -- --help        # run the CLI from source
npm run dev -- providers     # list registered providers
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
    "claude-code": { "executable": "claude", "timeoutMs": 600000 },
    "codex": { "executable": "codex", "timeoutMs": 600000 }
  }
}
```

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
  persistence/     run records
  workflows/       workflow definitions
  orchestration/   workflow execution
  cli/             Commander CLI
  container.ts     composition root (dependency injection)
```

See [AGENTS.md](./AGENTS.md) for the architectural decisions and conventions.
