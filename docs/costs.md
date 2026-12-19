# Costs

The harness records each agent call's token usage and cost, enforces cost budgets
(`maxCostUsd`), and shows costs in the dashboard. This page explains where the numbers
come from and how to read them.

## Session totals, not per-call costs

Claude Code's `total_cost_usd` and `modelUsage` are **session totals**. Its cost
tracker covers every turn of the CLI process and is restored when a session is resumed
(`--resume`), so a resumed call reports the session's earlier spend again. This was
checked with Claude Code 2.1.348: a resumed call reported $0.00071801, which is the
first call's $0.00066899 plus its own $0.00004902. The recording is in
`test/fixtures/claude-code/resume-cost-call{1,2}.jsonl`.

The harness never adds session totals up:

- **Per-call figures.** Claude Code also reports `model_usage_since_last_result`, the
  per-model usage and cost of the turns since the previous result. The adapter adds
  these up over the call's distinct results (by `uuid`) and records them as the call's
  usage (`attribution: "provider"`). A repeated result line is ignored.
- **Fallback.** For CLIs without those figures, the session totals go in
  `usage.session`. When a step continues another step's session (the corrector
  continuing the implementer, for example), the engine compares them with the totals
  the session reported last:
  - **Carried over** (every model's counters grew, by at least this call's last turn):
    the call is attributed the difference, clamped at zero (`"session-delta"`).
  - **Started over**: the figures are used as reported (`"session-restarted"`).

Each attempt's `usage.costUsd` is therefore that call's own cost, and budgets, the
dashboard and benchmark reports can add attempts up safely.

## Checking reported costs

The dashboard recalculates each model's cost from its token counts using a pricing table
(USD per million tokens):

| Field          | Meaning                                               |
| -------------- | ----------------------------------------------------- |
| `input`        | Uncached input                                        |
| `output`       | Output, including thinking                            |
| `cacheWrite5m` | Cache writes with the 5-minute lifetime (1.25× input) |
| `cacheWrite1h` | Cache writes with the 1-hour lifetime (2× input)      |
| `cacheRead`    | Cache reads                                           |

The defaults are Anthropic's first-party list prices. Entries are matched by the
longest model-id prefix, so `claude-haiku-4-5-20251001` uses `claude-haiku-4-5`. Add or
replace entries in the global config, for example for Bedrock or Vertex prices:

```json
{
  "pricing": {
    "models": {
      "claude-sonnet-5-5": {
        "input": 2,
        "output": 10,
        "cacheWrite5m": 2.5,
        "cacheWrite1h": 4,
        "cacheRead": 0.1
      }
    },
    "divergenceThreshold": 0.2
  }
}
```

Claude Code reports how many cache writes used the 1-hour lifetime
(`cacheCreationEphemeral1hInputTokens`); with that the calculation is exact. (Claude
Code 2.1.348 wrote all of its cache entries with the 1-hour lifetime.) Without it, the
calculated cost is a range: 5-minute writes at the low end, 1-hour writes at the high
end. A reported cost
inside the range agrees with the calculation. When it falls outside the range by more
than `divergenceThreshold` (default 20%), the dashboard shows the calculated (5-minute)
cost first and adds a warning with both figures. This catches cases such as a model
billed at another model's rates, or a 100× unit mismatch. Budgets still use the
provider's reported cost.

## In the dashboard

The task details show:

- **Run cost**: this execution of the workflow. After a resume, only the calls made
  since then are counted.
- **Session total**: every call of the task, across executions.
- **Cost breakdown** (expand it):
  - each model's input, output, cache-read and cache-write tokens, with its cost;
  - the cache hit ratio, cache reads ÷ (uncached input + cache reads + cache writes);
  - the reported and calculated totals;
  - the cost of each agent session;
  - how the account is billed.

The billing note comes from the `apiKeySource` Claude Code reports at startup:

- **API key**: the figures estimate actual spend.
- **Claude subscription** (Pro, Max, Team): the figures are the equivalent API value,
  not money spent; the calls count against the plan's usage limits.

## Limitations

- The fallback needs `modelUsage`. Without it the harness cannot tell carried-over
  totals from fresh ones and uses the figures as reported. Its carried-over test is a
  heuristic: it could misjudge a resumed call that, on its own and beyond its last
  turn, used more of every model than the whole session had before.
- Codex reports tokens but no cost. Its calls appear under "Calls without cost data".
