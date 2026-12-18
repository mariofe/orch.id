# Evaluating strategies: `harness bench`

The benchmark framework runs the same tasks under different **strategies** (one agent,
a planner, a reviewer, the complete workflow, fresh vs. resumed sessions, different
context budgets) and compares what each achieved and what it cost. Results are scored
by **running commands**, never by asking a model. The framework doesn't assume that
more orchestration is better. It shows where extra steps improve results and where
they only add calls and time.

```sh
harness bench check suite.json            # validate the suite, show every command it runs
harness bench check suite.json --trust    # trust those commands (after reading them)
harness bench run suite.json -n 5         # 5 runs per task and strategy
harness bench report <results-dir>        # rebuild report.md / report.json
harness bench strategies --suite suite.json
```

## Benchmark tasks

A suite is a JSON file. Paths are relative to it.

```json
{
  "id": "calc-suite",
  "defaults": { "repetitions": 5, "budget": { "maxAgentAttempts": 12, "maxDurationMs": 1800000 } },
  "defaultStrategies": ["single-agent-validated", "planner-implementer", "full-workflow"],
  "baseline": "single-agent-validated",
  "strategies": [
    { "id": "validated-claude", "extends": "single-agent-validated", "provider": "claude-code" }
  ],
  "tasks": [
    {
      "id": "fix-sub",
      "title": "Fix sub()",
      "tags": ["bug", "small"],
      "repository": "repos/calc",
      "commit": "84f5b3a67ef9e084461af07665f17743b5045b06",
      "requirements": "sub() in src/calc.mjs adds instead of subtracting. Fix it.",
      "acceptanceCriteria": [
        {
          "id": "AC-1",
          "description": "sub(a, b) returns a - b",
          "checks": ["unit", "hidden-sub"]
        },
        { "id": "AC-2", "description": "add() keeps working", "checks": ["hidden-add"] }
      ],
      "validation": {
        "commands": [{ "id": "unit", "kind": "unit-test", "run": ["node", "test/visible.mjs"] }]
      },
      "hidden": {
        "files": "hidden/fix-sub",
        "checks": [
          { "id": "hidden-sub", "run": ["node", "test/hidden-sub.mjs"], "purpose": "acceptance" },
          { "id": "hidden-add", "run": ["node", "test/hidden-add.mjs"], "purpose": "regression" }
        ]
      },
      "budget": { "maxAgentAttempts": 8 },
      "maxCorrections": 3,
      "expected": { "minCompletionRate": 0.8, "maxMeanLlmCalls": 4 }
    }
  ]
}
```

| Field                | Meaning                                                                                                                                                                                         |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `repository`         | A local Git repository. URLs are refused: benchmarks never fetch.                                                                                                                               |
| `commit`             | The starting commit, as a SHA (7–40 hex digits). It must be reachable from a branch or tag.                                                                                                     |
| `requirements`       | What every strategy is asked to do.                                                                                                                                                             |
| `acceptanceCriteria` | Shown to every strategy. `checks` names the visible or hidden checks that must all pass for the criterion to be met. A criterion without checks is _unchecked_ and is never scored as met.      |
| `validation`         | Visible validation. Strategies that validate run it during the run, and the evaluator re-runs it.                                                                                               |
| `hidden.files`       | A directory copied over the evaluation checkout, so hidden files replace repository files of the same name. It must be outside the repository.                                                  |
| `hidden.checks`      | Evaluator-only commands. `acceptance` checks should fail at the start. `regression` checks must pass at the start; a failure afterwards is a regression.                                        |
| `budget`             | `maxAgentAttempts`, `maxDurationMs`, `maxTokens`, `maxCostUsd`, enforced by the engine. Exceeding it means the run did not complete.                                                            |
| `expected`           | `minCompletionRate`, `minFirstPassRate`, `minCriteriaSatisfaction`, `maxRegressionRate`, `maxMedianDurationMs`, `maxMeanLlmCalls`, `maxMeanTokens`, `maxMeanCorrections`, checked per strategy. |

Commands are argv arrays executed without a shell, like validation commands. All of
a task's commands (visible and hidden) are authorized together, through the same trust
store as project validation: `bench check --trust`, or a prompt at the terminal. A
changed command needs trust again.

## Strategies

| Strategy                 | Stages                                                             | Agents                                           |
| ------------------------ | ------------------------------------------------------------------ | ------------------------------------------------ |
| `codex-only`             | implement (no harness validation loop)                             | Codex                                            |
| `claude-only`            | implement (no harness validation loop)                             | Claude Code                                      |
| `single-agent-validated` | implement → validate → correct                                     | the configured implementer, for both roles       |
| `planner-implementer`    | plan → implement → validate → correct                              | configured per role                              |
| `implementer-reviewer`   | implement → validate → independent review → correct                | configured per role; reviews the task's criteria |
| `full-workflow`          | plan → implement → validate → review → correct → approval          | configured per role                              |
| `single-agent-fresh`     | as `single-agent-validated`, corrections in fresh sessions         | ″                                                |
| `context-minimal`        | as `single-agent-validated`, 6k-token prompts, no repository state | ″                                                |
| `context-extended`       | as `single-agent-validated`, 64k-token prompts                     | ″                                                |

Only `codex-only` and `claude-only` name a provider, because that is what they test.
The others use your configured providers per role (`workflows` settings), so
comparisons reflect your setup. Define more strategies in the suite:

```json
{
  "id": "cheap-reviewer",
  "extends": "implementer-reviewer",
  "agents": { "reviewer": "codex" },
  "models": { "reviewer": "o4-mini" }
}
```

Fields: `extends`, `stages` (`plan`, `review`, `validation`, `approval`), `provider`
(every role), `singleAgent` (every role uses the implementer's provider), `agents`,
`models`, `maxCorrections`, `session` (`resume` | `fresh`), and `context` (`standard`,
`minimal`, `extended`, `no-compaction`, or a definition with `maxTokens`,
`repositoryState` and `compaction`). `harness bench strategies` shows what each
resolves to, with notes on settings that have no effect. For example, `resume` does
nothing when the corrector uses a different provider than the implementer.

Every strategy gets the same task: the requirements and acceptance criteria. Workflows
with a planner keep the given criteria and use the plan only for the approach. A
reviewer assesses the given criteria.

## How a run works

1. **Baseline**, once per task: the starting commit is checked out and every check is
   run. This records which regression checks are usable, which criteria are already met
   (they don't tell strategies apart), and whether the visible validation already
   passes.
2. **Snapshot**: a fresh `git clone --no-hardlinks` of the source repository, without a
   remote, with its own commit identity. The source repository is never written to.
3. **Workflow**: the strategy runs in a worktree of the snapshot, with the task's
   budget, with the same engine, guarantees and permission modes as real tasks.
4. **Evaluation**, after every agent process has exited:
   - anything left uncommitted is committed;
   - that commit is checked out in a separate directory;
   - the hidden files are copied over it;
   - the visible validation and the hidden checks are run there.
5. **Cleanup**: the snapshot and evaluation checkout are deleted (`--keep-workspaces`
   keeps the snapshot).

Runs are executed one at a time, in an order shuffled with `--seed`, with tasks,
strategies and repetitions interleaved. This spreads time-of-day effects and rate
limits across strategies. The same seed gives the same order. `results.json` is
written after every run, so `--resume` continues an interrupted benchmark. It
refuses changed suites, changed hidden files and changed settings.

### Approvals are never granted

The complete workflow ends with a human approval. The benchmark never approves
automatically. The run stops at the gate (`awaiting-approval`), the result is evaluated
as it stands, and the gate counts as one **human intervention**.

### Keeping hidden tests hidden

- Hidden files live only in the suite directory. Agents work in snapshots elsewhere,
  and the files are copied into an evaluation checkout only after the agents have
  exited. That checkout is outside the agent work area and is deleted right after.
- Hidden check commands, file names and contents never appear in prompts or context.
  Only requirements and criteria do. A criterion's `verification` text is shown, so
  don't describe hidden tests in it.
- `bench check` fails when a hidden file is already in the starting commit with the
  same content (agents could read it).
- Evaluation logs go to the results directory, never to the agent work area.
- The layout is checked before running: the work directory must be outside the suite,
  the hidden files, the results and the source repositories.
- Agent activity (tool calls, messages, outputs) is scanned for the paths of the hidden
  files, the suite file and the results directory. A match marks the run **excluded**:
  it is listed, not scored.

Limitation: worktrees are not a sandbox. An agent allowed to read arbitrary files
could open the suite directory if it went looking for it. That is unlikely, because
nothing tells it where the suite is, and the scan above detects it when it happens.
For strict isolation, keep the suite where the agents' user can't read it, or run the
benchmark in a container.

## Metrics

| Metric              | Definition                                                                                                                                                             |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Completion          | The workflow delivered (succeeded, or reached its approval gate) **and** the visible validation passed, every checked criterion was met and there were no regressions. |
| First pass          | Completion without any correction round.                                                                                                                               |
| Criteria met        | Share of checked criteria met, averaged over runs.                                                                                                                     |
| Regression rate     | Runs in which a regression check that passed at the start fails.                                                                                                       |
| False success       | The workflow reported success, but the checks failed (over-claiming).                                                                                                  |
| Missed success      | The checks pass, but the workflow did not deliver: it failed, ran out of budget or was stopped. Orchestration that throws away good work shows up here.                |
| Time                | Wall-clock time of the workflow (median, p90, mean). Evaluation time is excluded.                                                                                      |
| LLM calls           | Agent attempts, including retries, per role.                                                                                                                           |
| Tokens / cost       | Summed where the provider reports them. Coverage is shown, and token ratios are given only when every run reported tokens.                                             |
| Corrections         | Correction rounds used.                                                                                                                                                |
| Human interventions | Approval gates reached.                                                                                                                                                |
| Per success         | LLM calls, tokens and time per completed run.                                                                                                                          |

Rates come with 95% Wilson intervals. Each strategy is compared with the baseline
(`--baseline`, the suite's `baseline`, or the first strategy). The difference in
completion rate gets a 95% Newcombe interval. The verdicts are:

- **better** or **worse**: the interval excludes zero;
- **no measurable difference**: the interval includes zero;
- **insufficient data**: fewer than 5 valid runs on either side.

Every verdict states the cost ratios (LLM calls, tokens, median time). For example, "no
measurable completion difference, but 3.2× the LLM calls" says the extra
orchestration did not pay off on these tasks. Per task, the report also names the
cheapest strategy among those with the best completion rate.

LLM outputs vary between runs, so use at least 5 repetitions (`-n 5`) before drawing
conclusions. With fewer, the report says the results are indicative.

## Optional LLM judge

`--judge <provider>` asks an agent whether each criterion is met, given the
requirements, the criteria and the diff. The diff is passed as untrusted data. The
judge runs read-only, in a fresh session, in the run's worktree, which never contains
hidden files. Its verdicts are **supplementary**:

- they never change completion, criteria or regressions;
- they are reported in their own section, with their agreement rate with the
  deterministic checks;
- low agreement means the judge's view of unchecked criteria deserves little weight;
- the judge's calls are not counted in the strategies' usage.

## Output

The results directory (default `~/.codexclaude-harness/benchmarks/<suite>-<time>`)
holds:

- `results.json`: settings, environment (harness, Node, provider versions), baselines
  and one record per run. Reports are rebuilt from it.
- `report.json`: the comparison report (`schemaVersion` 1).
- `report.md`: the same report for people.
- `evaluation-logs/`: complete logs of the evaluator's commands.
