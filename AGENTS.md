# AGENTS.md

Guidance for coding agents (Codex, Claude Code, others) working **on this repository**.
Read this before changing code. Keep it current: if you change an architectural
decision, update the relevant section in the same change.

## What this project is

`codexclaude-harness` is a reusable orchestration harness. It drives **external coding
agents** (initially the Codex CLI and the Claude Code CLI) as subprocesses to automate
software-development workflows (plan → implement → review, etc.) against **arbitrary
target repositories**. It is not itself an LLM client: it does not call model APIs
directly.

Status: **early.** The provider-independent agent layer (`src/core/agent/`) and a mock
provider are implemented. The real CLI adapters and the orchestrator are deliberately
unimplemented (`NotImplementedError`). The ports for context,
persistence and workflows are provisional and should be refined when the first real
workflow needs them, not before.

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
    logger.ts       Logger port
  config/           Zod config schema and loader (harness.config.json)
  providers/        Provider adapters (the only provider-specific code)
    claude-code/    Claude Code CLI adapter (stub)
    codex/          Codex CLI adapter (stub)
    mock/           MockAgentProvider: scripted, in-memory, for tests
  infrastructure/
    process/        ProcessRunner port + execa implementation
  context/          Context gathering for target repos (port only)
  persistence/      Run records / RunStore (port only)
  workflows/        Workflow definitions (port only)
  orchestration/    Workflow execution engine (dependencies type only)
  cli/              Commander program, commands, entry point (main.ts)
  container.ts      Composition root: the only place concrete classes are chosen
  index.ts          Public library exports
test/               Vitest tests, mirroring src/
docs/spikes/        Early throwaway prototypes of the adapters; reference only, not compiled
```

## Architectural decisions

### 1. Provider-independent agent abstraction (`src/core/agent/`)

Everything outside `src/providers/` uses only these types. No provider-specific concept
(flags, JSON shapes, session formats) may leak into `core/`, `orchestration/`,
`workflows/` or `context/`.

- **`AgentRequest`** (`request.ts`): `prompt`, absolute `workingDirectory`, optional
  `model`, optional `sessionId`, `mode` (`read-only` default | `write`), optional
  `outputSchema` (a Zod schema), `timeoutMs`, `signal`. Validated with the strict
  `AgentRequestSchema`. `AgentRequestInput<T>` is what callers pass; `AgentRequest` is
  the validated form providers receive.
- **`AgentResponse<T>`** (`response.ts`): a discriminated union on `status`
  (`succeeded` | `failed` | `timed-out` | `canceled`) with `output`,
  `structuredOutput` (success only, typed `T`), `sessionId`, `durationMs`, `usage`,
  `exitCode`, and `error` (present exactly when not succeeded).
- **Failures are values.** Every _execution_ outcome, including a provider throwing,
  resolves as an `AgentResponse`. `executeAgent` rejects only for problems with the
  request itself (`INVALID_REQUEST`, `UNSUPPORTED_CAPABILITY`) and sessions reject
  for misuse (`SESSION_BUSY`, `SESSION_UNAVAILABLE`). Orchestration code switches on
  `status`; it does not wrap agent calls in try/catch for normal failures.
- **`AgentExecutionError`** (`errors.ts`): `HarnessError` with an `AgentErrorCode`
  and `retryable`. `toInfo()` gives the serialisable `AgentErrorInfo` used in
  responses; `AgentExecutionError.from(x)` normalises anything thrown.
- **`AgentCapabilities`** (`provider.ts`): model selection (optionally an allow-list),
  session resume, structured output, write mode, streaming, token usage.
  `executeAgent` **fails closed**: it rejects a request that needs a capability the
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
cli ──► container ──► orchestration ──► workflows, context, persistence ──► core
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

- `harness.config.json` in the working directory, or `--config <path>`. A missing
  default file means "use defaults"; a missing explicit file is an error.
- Runtime state goes under `stateDirectory` (default `.harness/`, git-ignored).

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

## Provider adapters (next steps)

Early spikes live in `docs/spikes/`. Notes from them for when the adapters are
implemented:

- **Claude Code**: `claude -p <prompt> --output-format json`; the JSON contains
  `result`, `session_id`, `is_error`. Read-only via restricting tools
  (`--allowedTools Read,Grep,Glob`). Resume with `--resume <session_id>`. Verify flags
  against `claude --help` for the installed version before relying on them.
- **Codex**: `codex exec --sandbox read-only|workspace-write <prompt>`. Check
  `codex exec --help` for JSON output and session-resume options before
  implementing; don't parse free-form text if a structured mode exists.
- Both: pass `context.signal` to the `ProcessRunner` (`executeAgent` already folds
  `timeoutMs` into it), return `durationMs` and `exitCode`, map usage into
  `TokenUsage`, parse CLI JSON with a Zod schema, and set `structuredOutput` from the
  CLI's structured mode using `context.outputJsonSchema`. Map a missing binary to
  `PROVIDER_UNAVAILABLE`. The `capabilities` declared on the stubs are intentions and
  must be checked against the real CLIs.

## Adding things

- **New provider**: add `src/providers/<id>/`, implement `AgentProvider` with honest
  `capabilities`, take a `ProcessRunner` via the constructor, add its config block to
  `HarnessConfigSchema.providers`, register it in `container.ts`, test it through
  `executeAgent` with a fake runner.
- **Orchestration tests**: build an `AgentRegistry` with `MockAgentProvider`s; never
  spawn real CLIs or spend tokens in the default test suite.
- **New CLI command**: add `src/cli/commands/<name>.ts` exporting a
  `register<Name>Command(program, ctx)` function, register it in `program.ts`, test
  via `createProgram(...)` with injected IO.
- **New dependency**: justify it. Prefer Node built-ins. No frameworks.
