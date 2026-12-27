# Provider adapters: Claude Code CLI and Codex CLI

The harness drives the locally installed CLIs as subprocesses. It does not call model
APIs itself and needs no API keys of its own: each CLI uses whatever sign-in it
already has.

Verified against **Claude Code 2.1.348** and **codex-cli 0.177.4** (December 2026),
using their `--help` output, the official docs, and live runs. Run `harness doctor`
after upgrading either CLI.

## Setup

|         | Claude Code                                                                                           | Codex                                                |
| ------- | ----------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Install | see Claude Code docs; `claude` on `PATH`                                                              | see Codex docs; `codex` on `PATH`                    |
| Sign in | `claude auth login` (claude.ai subscription, Console, or a cloud provider configured for Claude Code) | `codex login` (ChatGPT account, or `--with-api-key`) |
| Check   | `harness doctor`                                                                                      | `harness doctor`                                     |

`harness doctor` (`--json`, `--provider <id>`) runs only `--version`, `--help` and the
CLI's auth-status command. It never sends a prompt. It checks that:

1. the executable starts;
2. every flag the adapter uses appears in the installed CLI's `--help`, so an outdated
   CLI is reported instead of failing mid-run;
3. the CLI is signed in. Only `loggedIn` and the auth _kind_ are read. Email,
   organisation and key fragments are never displayed.

It exits with a non-zero code if any provider is unavailable.

## Configuration (`~/.orch.id/config.json` or `--config`)

```json
{
  "providers": {
    "claude-code": {
      "executable": "claude",
      "timeoutMs": 600000,
      "model": "sonnet",
      "effort": "medium",
      "allowedTools": ["Bash(npm test)", "Bash(git diff *)"]
    },
    "codex": {
      "executable": "codex",
      "timeoutMs": 600000,
      "skipGitRepoCheck": false
    }
  }
}
```

- `allowedTools` (Claude Code, write mode only) lists the shell commands an editing
  agent may run, as Claude Code permission rules, e.g. `Bash(npm test)` or
  `Bash(npm run *)`. Empty by default, so Claude Code can edit files but not run your
  tests. Set it in the dashboard under **Settings → Commands** (presets for npm, pnpm,
  Yarn and read-only Git, plus your own `Bash(...)` rules; `Bash(*)`, `sudo` and
  protection-bypassing commands are refused there) or in this file. Each rule is one
  `--allowedTools` argument; anything not listed stays denied. Read-only runs never get
  them. The commands run your repository's own scripts, which an agent can edit, so
  allow them only for repositories you trust. Codex needs no list: its
  `workspace-write` sandbox runs commands inside the working directory, without network.
- `timeoutMs` is the default per run. A request's `timeoutMs` takes precedence. On
  timeout or cancellation the CLI gets SIGTERM, then SIGKILL 5 s later.
- `model` is the default when a request names none. Without it, the CLI's own default
  applies.
- `effort` is the default reasoning effort when a request names none: `low`, `medium`,
  `high`, `xhigh` or `max` (Codex also `minimal`). Claude Code gets `--effort <level>`;
  Codex gets `-c model_reasoning_effort="<level>"`. Without it, the CLI's own setting
  applies. Which levels a Codex model takes is in Codex's model list; the dashboard
  offers only those.
- `claude-code.allowedTools` holds extra Claude Code permission rules. They apply **in
  write mode only**.
- `codex.skipGitRepoCheck` passes `--skip-git-repo-check`. Leave it off unless you
  run Codex outside Git repositories on purpose.

## Permissions

The harness never passes approval- or sandbox-bypassing flags. `assertNoBypassFlags`
refuses to start a CLI if one appears, and the unit tests check every generated
command line. Bypassing flags include `--dangerously-skip-permissions`,
`bypassPermissions`, `--dangerously-bypass-approvals-and-sandbox`,
`danger-full-access`, `--full-auto` and `--approve-for-me`. The only Codex `-c`
config override is the reasoning effort (`model_reasoning_effort`, because `codex
exec` has no flag for it), with a level from a fixed list. `assertOnlyEffortOverride`
refuses to start Codex with any other override, so no sandbox, approval or other
setting can be changed that way.

| Mode        | Claude Code                                                                                                                                                                       | Codex                                                                                   |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------- |
| both        | `--permission-prompts none` (anything needing a human is denied), `--strict-mcp-config` (no MCP servers), `--no-chrome`                                                           | `codex exec` is non-interactive and rejects every approval request                      |
| `read-only` | `--permission-mode dontAsk --tools Read,Grep,Glob`: no shell, no edits, no web                                                                                                    | `--sandbox read-only`                                                                   |
| `write`     | `--permission-mode acceptEdits`: edits and common filesystem commands inside the working directory; other commands only if allowed by your Claude Code settings or `allowedTools` | `--sandbox workspace-write`: writes inside the working directory, no network by default |

When the agent hits a permission or sandbox boundary, the run still **succeeds**. The
agent explains that it could not proceed. Claude Code's denials also appear as
`diagnostic` warning events.

For browser checks that need a local server, use a project script that starts the
server on loopback, runs the checks, and closes the server. Add the script to
`validation.commands` in the project's `.harness/config.json` and commit it before
the task starts. Once approved, the harness runs it as part of Validation, separately
from the agent's CLI.

In read-only Claude Code tasks, including Architect, request a local skill by
its slash name: pick it from the `/` suggestions, use **Add to prompt**, or write
`Use the /skill-name skill`. A `/name` anywhere in the request counts when a
skill with that name is installed; explicit requests for a missing skill are
reported to the agent. orch.id supplies a bounded excerpt of up to four selected
skills as reference text.
Native skill invocation, frontmatter permissions, and shell snippets are
inactive. The same read-only tool list applies throughout.

## Sessions

- Every response carries `sessionId`. Pass it as `sessionId`, or use
  `createAgentSession`, to continue the conversation.
- **Claude Code**: `--resume <id>`. The id stays the same across turns. Sessions live
  in `~/.claude/projects`.
- **Codex**: `codex exec … resume <id>`. A resumed thread would keep its _original_
  sandbox, so the adapter always passes `--sandbox`/`--cd` (before `resume`) to apply
  the current request's mode.
- An unknown id fails with `SESSION_UNAVAILABLE`.

## Structured output

`outputSchema` (Zod) becomes JSON Schema, and the answer is validated against the Zod
schema again by `executeAgent`.

- **Claude Code**: `--json-schema '<schema>'`. The result's `structured_output` field
  is used.
- **Codex**: the schema goes to a private temp file (mode 0600, deleted after the
  run) for `--output-schema`. The final `agent_message` is parsed as JSON.

The generated schema drops `$schema`, because Claude Code rejects the draft 2020-12
meta-schema URI. It also closes objects with `additionalProperties: false`, which
OpenAI strict mode requires.

**Codex limitation:** OpenAI strict mode also requires every property to be
`required`. Model optional fields as `z.string().nullable()` rather than
`.optional()`, or Codex rejects the schema with `INVALID_REQUEST`. Zod `transform`s
are fine: the schema describes the input side.

## Events, stdout and stderr

- Claude runs with `--output-format stream-json --verbose`; Codex with `--json`.
  Output is parsed line by line as it arrives and turned into `session`, `text`,
  `tool-call`, `usage` and `diagnostic` events.
- stderr lines become `diagnostic` events after secret redaction.
- `response.processOutput` holds the redacted stdout and stderr, keeping the most
  recent 256 KiB of each.
- Prompts are sent on **stdin**, never as arguments, so they don't appear in process
  listings or hit argument-length limits.

## Errors

| Code                       | Claude Code signal                                             | Codex signal                                                                                       |
| -------------------------- | -------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| `AUTHENTICATION_FAILED`    | `api_error_status` 401/403, "Not logged in", "Invalid API key" | 401/unauthorized/expired-token messages                                                            |
| `RATE_LIMITED` (retryable) | 429, session/weekly limit messages, `api_retry` events         | "usage limit", 429                                                                                 |
| `MODEL_UNAVAILABLE`        | 404 / "issue with the selected model"                          | "model is not supported…"                                                                          |
| `SESSION_UNAVAILABLE`      | "No conversation found with session ID"                        | "no rollout found for thread id"                                                                   |
| `INVALID_REQUEST`          | "--json-schema is not a valid JSON Schema"                     | `invalid_json_schema`                                                                              |
| `INVALID_OUTPUT`           | `error_max_structured_output_retries`                          | final answer is not valid JSON                                                                     |
| `INVALID_RESPONSE`         | exit 0 without a `result` message                              | exit 0 without turn events                                                                         |
| `PROVIDER_UNAVAILABLE`     | executable not found                                           | executable not found                                                                               |
| `PROVIDER_FAILURE`         | anything else (5xx/overloaded is retryable)                    | anything else, including the Git/trusted-directory check (`details.reason: "untrusted-directory"`) |

Auth and rate-limit messages are matched by pattern. They come from the official
error docs and observed output, but neither CLI documents stable error codes, so
new wording may fall back to `PROVIDER_FAILURE`.

## Credentials

- The harness never reads, stores or passes credentials. The CLIs use their own
  stored sign-in. The child process inherits your environment, so if
  `ANTHROPIC_API_KEY` or `CODEX_API_KEY` is set, the CLI may prefer it.
  `harness doctor` shows which auth kind is active.
- All stderr, captured output, error messages and log lines pass through
  `redactSecrets` (API keys, bearer tokens, JWTs, GitHub tokens, `*_KEY=`/`token:`
  assignments). This is best-effort defence in depth.

## Known limitations

- **Claude Code `-p` skips the workspace trust dialog.** Only point it at
  repositories you trust. Hooks and settings from the repository still apply.
- **Your own Claude Code settings apply.** An `allow` rule in `~/.claude/settings.json`
  (e.g. `Bash(*)`) widens write mode. Read-only mode stays safe because the tools
  themselves are removed.
- **Codex needs a Git repository** (or a trusted directory) unless
  `skipGitRepoCheck` is set.
- **Codex approval warnings**: if a thread is configured to ask a human, `codex exec`
  prints a warning and auto-rejects the request. The adapter shows these as
  diagnostics and never changes the approval policy.
- **Usage reporting differs**: `inputTokens` is the total input including cache
  reads/writes for both. Only Claude reports `costUsd` and cache-creation tokens.
- **Model names are provider-specific.** The harness doesn't validate them; an
  unknown name fails with `MODEL_UNAVAILABLE`.
- Codex may emit transient `error` events (e.g. reconnects) that don't fail the run.
  They appear as `diagnostic` warnings.
