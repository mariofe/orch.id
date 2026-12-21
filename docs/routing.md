# Routing: workflows, providers, models and budgets

Routing decides, before anything runs:

1. which **category** a request belongs to,
2. which **workflow** handles that category,
3. which **provider and model** each role uses, with **fallbacks**,
4. which **budget** limits the task.

Every decision is deterministic by default and explained: `harness route "…"` shows it
without running anything, and every run prints a short version of it.

```sh
harness route "The export crashes on empty reports"
harness route "Add CSV export" --json           # machine-readable
harness route --rules                           # the classification rules in effect
harness fix "…" --dry-run                       # what this command would do
harness run "…"                                 # route automatically, then run
```

## Categories and workflows

| Category          | Default workflow | Typical request                                         |
| ----------------- | ---------------- | ------------------------------------------------------- |
| `simple-change`   | `quick`          | rename, typo, bump a constant                           |
| `bug-fix`         | `fix`            | something behaves wrongly                               |
| `ui`              | `feature`        | components, layout, styling                             |
| `complex-feature` | `feature`        | new capability, several parts, migrations               |
| `architecture`    | `architect`      | design proposals, trade-offs (read-only)                |
| `code-review`     | `review`         | review existing changes (read-only)                     |
| `test-generation` | `fix`            | add tests; validation must pass, so the tests must pass |

The global config can map a category to another workflow
(`routing.categories.<category>.workflow`). A repository cannot.

A command limits the categories it accepts: `harness fix` routes only to
categories that run `fix` (`bug-fix`, `test-generation`), `harness review` only to
`code-review`. `harness run` accepts all of them, and `harness run --read-only` only
`code-review` and `architecture`. An explicit `--category` must fit too; otherwise
the command fails without running anything.

An explicit no-edit instruction such as “don't implement anything yet” narrows
the choices to Architect and Review before topic scoring. When neither topic
matches, the normal default applies if it's read-only, with Architect preferred
otherwise. An explicitly selected write workflow or category conflicts with the
instruction and fails before an agent runs.

### How the category is chosen

In this order, first match wins:

1. `--category <name>` (source `explicit`).
2. The command allows only one category (source `command`).
3. **Rules** (source `rules`). Each rule adds its weight to a category when it
   matches: keywords (whole words or phrases, case-insensitive), a regular
   expression (global config only), and optional word-count bounds. The highest
   score wins. Confidence is `(top − second) / top`. Ties are broken towards the
   category that checks more (`complex-feature`, `ui`, `bug-fix`, `test-generation`,
   `architecture`, `code-review`, `simple-change`).
4. If no rule matched or confidence is below `routing.ambiguityThreshold` (0.3), and
   the **classifier** is enabled, an agent is asked (source `classifier`, see below).
5. Otherwise the top rule score, or `routing.defaultCategory` (`complex-feature`, the
   one with the most checks) when nothing matched (source `default`).

`harness route --rules` lists every rule with its weight and where it comes from
(`builtin`, `config`, `project`). `routing.builtinRules: false` turns the built-ins off.

### The optional classifier

Off by default. Enable it with `routing.classifier.enabled: true` or per run with
`--classify` (and disable with `--no-classify`). It runs only for ambiguous requests.

What it can do: pick one of the **allowed** categories. That is all.

- It runs **read-only**, in a fresh session, with a short timeout.
- The request is passed as untrusted data, with secrets redacted, and the prompt
  tells it to ignore any category, provider, model, permission or budget the request
  asks for.
- Its answer is validated against a schema (category, confidence 0–1, rationale).
  A category outside the allowed set or below `minConfidence` (0.6) is **rejected**
  and the deterministic choice is used. Failures (rate limits, bad output) also fall
  back to the deterministic choice.
- It never chooses providers, models, permissions or budgets. Its category cannot
  widen what the command allows (`--read-only` stays read-only).
- Its category can **lower but never raise** the budget: budget values that come
  from config are capped at what the rules' own choice would have had.
- Its measured token and cost usage is **deducted** from the task's budget.

Configure which agent answers with `routing.classifier.agent` and `.model`
(default: the default provider).

## Providers, models and fallbacks

Settings are layered, later wins, field by field. Every value records its origin,
shown in brackets in `route` output:

1. `default`: built-in role defaults
2. `config`: global `workflows` settings
3. `category`: global `routing.categories.<category>` (agents, models, timeouts,
   corrections, validation selection)
4. `project`: `.harness/config.json` `workflows`, then
   `routing.categories.<category>`
5. `execution`: this run's flags (`--provider`, `--agent`, `--model`, …)

**No provider is assumed to be better.** The built-in defaults only split planning
and review from implementation; change them freely.

### Fallbacks

When a provider or model is rate-limited or **out of credits** (a used-up plan
allowance, a low credit balance, an exceeded quota or spending limit), the task
moves on to the next candidate instead of failing.

**Without any configuration**, every other registered provider is a fallback, with
its default model: a task routed to `codex` switches to `claude-code` when Codex's
credits run out, and the other way round. No provider is preferred; the one you
configured always goes first. Turn this off with
`routing.rateLimit.fallbackToOtherProviders: false`.

`routing.fallbacks` sets the list yourself, per role (or `default` for all roles).
An entry is a provider id (its default model) or `provider:model`, so a role can
fall back to a cheaper model of the same provider first:

```json
{
  "routing": {
    "fallbacks": {
      "default": ["claude-code:sonnet", "codex"],
      "reviewer": ["codex"]
    }
  }
}
```

Fallbacks come from the last layer that defines them for the role (global, global
category, project, project category). A project may list only providers (and
models) of providers you have installed; it can't add providers.

**When routing** (before the run), each candidate is checked, in order:

| Status         | Meaning                                                        |
| -------------- | -------------------------------------------------------------- |
| `available`    | registered, has what the role needs, passed its health check   |
| `unverified`   | usable, but not checked (`--no-check`, or no health check)     |
| `cooling-down` | rate-limited or out of credits recently; skipped until later   |
| `unavailable`  | health check failed (not installed, not signed in)             |
| `unsupported`  | lacks write mode or structured output the role needs, or model |
| `unregistered` | no such provider                                               |

The first usable candidate is selected; the remaining usable ones form the
**fallback chain** for the run. If no candidate is usable, the route reports a
`PROBLEM` and the task does not start (`ROUTING_FAILED`). Health results are cached
for `routing.availability.cacheMs`.

**During the run**, a role with a chain switches to the next provider only when the
current one fails with a code from `routing.rateLimit.fallbackOn`, which may contain
only `RATE_LIMITED`, `PROVIDER_UNAVAILABLE`, `AUTHENTICATION_FAILED` and
`MODEL_UNAVAILABLE`. These are failures where the agent did no work. Timeouts and
other failures never switch providers, because the agent may already have changed
files. Each switch prints a warning (`! codex failed with RATE_LIMITED; falling back
to claude-code`).

- A session stays with the provider that started it. A continued session never
  moves to another provider; it may continue on another model of that provider
  when its model is cooling down.
- A rate limit or used-up credits put the **model** (or the provider's default
  model) on a **cooldown** (`routing.rateLimit.cooldownMs`, default 15 min), stored
  under the state directory. Routing skips it until then, and fallback chains try it
  last, so the next task starts with a model that still has credits. Other models
  of the same provider stay usable. `harness doctor` lists active cooldowns.
- `--no-fallback` disables chains for a run. So does choosing the provider for this
  run (`--provider` / `--agent`): you asked for that one.
  `routing.rateLimit.fallback: false` keeps the routing-time selection but never
  switches during a run.

### Models

A model setting belongs to the provider it was set for. When a fallback is selected
instead, it uses the model its entry names (`claude-code:sonnet`), or its own
configured default model, and `route` says so. Inside a fallback chain, each
candidate runs with its own model; `route` shows the chain as
`claude-code (opus) → claude-code (sonnet) → codex`.

## Budgets

A budget limits a whole task, across all steps, retries and resumes:

| Field              | Flag             | Measured as                                          |
| ------------------ | ---------------- | ---------------------------------------------------- |
| `maxAgentAttempts` | `--max-attempts` | agent calls, including retries and corrections       |
| `maxDurationMs`    | `--max-duration` | active run time; time paused for approval is free    |
| `maxTokens`        | `--max-tokens`   | input + output tokens, where the provider reports it |
| `maxCostUsd`       | `--max-cost`     | cost, where the provider reports it                  |

Where the values come from (later wins):

1. `routing.budget` (global), then `routing.categories.<category>.budget`
2. the repository's `routing.budget` and `routing.categories.<category>.budget`, which
   can only **lower** these
3. this run's flags
4. `routing.limits` (global) caps everything, including flags.

How it is enforced:

- The engine checks the budget before every agent attempt and stops the run as
  **failed** with `BUDGET_EXCEEDED`. A budget failure never goes to a recovery step.
  The worktree is kept.
- Active time is enforced with a deadline: the current step is stopped when it runs
  out.
- Tokens and cost can only be checked between attempts, so one attempt may go
  over. Attempts that report no usage count as zero; the failure's details say how
  many attempts were unmeasured.
- The budget is stored with the task, so `resume` enforces the same budget.

Budgets complement, not replace, the workflow bounds (`maxCorrections`,
`maxRevisions`, `maxVisits`, `maxStepExecutions`).

## What a repository can set

`.harness/config.json` → `routing`:

- `rules`: keyword rules only (no regular expressions)
- `categories.<category>`: workflow settings (`agents`, `models`, `timeouts`,
  corrections, validation selection), `budget` (lower only) and `fallbacks`
- `fallbacks`: provider ids (or `provider:model`) per role
- `budget`: lower only

It cannot remap categories to workflows, enable the classifier, set limits, or name
anything but provider ids. As with `workflows`, routing settings are read from your
checkout, which agents never write to.

## Global configuration

```json
{
  "routing": {
    "defaultCategory": "complex-feature",
    "ambiguityThreshold": 0.3,
    "rules": [
      { "id": "tickets", "category": "bug-fix", "pattern": "\\bBUG-\\d+", "weight": 5 },
      { "id": "storybook", "category": "ui", "keywords": ["storybook"], "maxWords": 40 }
    ],
    "categories": {
      "simple-change": {
        "agents": { "implementer": "claude-code" },
        "budget": { "maxAgentAttempts": 3 }
      },
      "complex-feature": {
        "models": { "reviewer": "opus" },
        "budget": { "maxDurationMs": 7200000 }
      },
      "test-generation": { "workflow": "feature" }
    },
    "fallbacks": { "default": ["claude-code", "codex"] },
    "rateLimit": { "fallback": true, "cooldownMs": 900000 },
    "availability": { "check": true, "cacheMs": 60000 },
    "classifier": {
      "enabled": false,
      "agent": "claude-code",
      "model": "haiku",
      "minConfidence": 0.6
    },
    "budget": { "maxAgentAttempts": 30 },
    "limits": { "maxCostUsd": 20, "maxDurationMs": 14400000 }
  }
}
```

## For library users

`container.router.route({ text, repository, workflows, … })` returns a
`RoutingDecision`: category with source and reason, rule matches and scores, the
classifier outcome, the workflow, resolved settings with origins, per-role candidate
checks and chains, the budget with origins, and any problems. `explainRoute(decision)`
renders it as text. Pass `decision.settings` and `decision.stored` (as `routing`) to
`TaskService.start`/`review`/`architect`. The stored routing is what `resume` uses to
rebuild the same fallback chains and budget.
