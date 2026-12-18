# Feature-development workflow

`createFeatureWorkflow` / `runFeatureWorkflow` (`src/workflows/feature/`) take
requirements to a reviewed, validated commit on an isolated branch. Nothing is
merged or pushed: a human approves the result and merges it.

## Stages

```
plan ─► implement ─► validate ──passed──► snapshot ─► review ─► review-decision ──approved──► final-check ─► final-approval ─► END
                        │  ▲                                      │      │
                     failed │                      review-invalid  │      │ changes-requested
                        ▼  │                         (re-review) ◄─┘      ▼
                 prepare-correction ◄──────────────────────────────────────┘
                        │
                        ▼
                     correct ─► validate …
```

| Step                 | Kind       | Default provider | What it does                                                                                                      |
| -------------------- | ---------- | ---------------- | ----------------------------------------------------------------------------------------------------------------- |
| `plan`               | agent, RO  | `claude-code`    | Analyses repository and requirements; returns an `ImplementationPlan`.                                            |
| `implement`          | agent, RW  | `codex`          | Changes the worktree following the plan.                                                                          |
| `validate`           | tool       | –                | Runs the authorized validation commands; pass/fail by exit code only.                                             |
| `snapshot`           | tool       | –                | Commits the round on the task branch (no hooks, no signing) and collects the Git diff.                            |
| `review`             | agent, RO  | `claude-code`    | Independent review in a **fresh session**; returns a `Review`.                                                    |
| `review-decision`    | tool       | –                | Deterministic: checks the review covers every acceptance criterion, then approve / request changes.               |
| `prepare-correction` | tool       | –                | Builds the findings for the corrector (validation or review) and enforces the correction budget.                  |
| `correct`            | agent, RW  | `codex`          | Fixes the findings; continues the implementer's session if both roles use the same provider.                      |
| `final-check`        | validation | –                | Re-checks: latest validation passed, review approved, branch is exactly the reviewed commit, nothing uncommitted. |
| `final-approval`     | approval   | –                | A human approves (via your approval handler). Default: rejected.                                                  |

### Guarantees

- **Success requires passing validation.** Review only runs after all validation
  commands pass. The final check re-verifies this, and the result schema rejects a
  failed report. Failing code is never reviewed and never presented for approval.
- **Bounded.** At most `maxCorrections` correction rounds (default 3, 0–10).
  Validation and review failures share that budget. When it runs out, the run fails
  with `STEP_LIMIT_EXCEEDED`, and the last findings are in `error.details`. Every step
  also has `maxVisits`, and the run has a step-execution cap.
- **No contradictory reviews.**
  - `approve` with blocker/major findings, or with any criterion not `met`, is
    invalid. So is `request-changes` with nothing blocking and every criterion
    met. Invalid reviews are rejected as `INVALID_OUTPUT` and asked once more.
  - A review that skips or invents acceptance criteria gets one re-review per
    round.
- **Independent review.**
  - The reviewer never continues a session.
  - Its prompt is built only from the original requirements, the planner's plan,
    the diff as Git reports it, and the validation results.
  - It never sees the implementer's or corrector's messages or self-assessment.
  - It runs read-only.
  - The context builder enforces this. The reviewer's role profile excludes output
    from the implementer, the corrector and earlier reviews, and each review's
    manifest records those items as `excluded-by-origin`.
- **Fixed permissions.** Planner and reviewer are read-only; implementer and
  corrector can write, and only inside the worktree.
- **Integrity.** The commit presented for approval is the one that was validated
  and reviewed. If anything changed after review, the final check fails.

## Running it

Prerequisites:

- Both CLIs installed and logged in (`harness doctor`).
- The target repository has its validation commands in a **committed**
  `.harness/config.json` (see the README).

```ts
import {
  createContainer,
  loadConfig,
  prepareFeatureValidation,
  runFeatureWorkflow,
} from 'codexclaude-harness';

const container = createContainer(await loadConfig());
const repository = '/path/to/repo';
const base = 'main'; // explicit base; your uncommitted changes are not included

// 1. Authorize the repository's validation commands (read from `base`).
const validationPlan = await prepareFeatureValidation({
  git: container.git,
  repository,
  base,
  trustStore: container.validationTrust, // remembers approvals per repo + exact commands
  approve: async (request) =>
    askYesNo(
      `Run these validation commands?\n${request.commands.map((c) => c.display).join('\n')}`,
    ),
});

// 2. Run the workflow.
const result = await runFeatureWorkflow(
  {
    engine: container.workflows,
    workspaces: container.workspaces,
    validation: container.validation,
    config: container.config,
  },
  {
    repository,
    base,
    title: 'Add --json flag to export',
    requirements: 'The export command accepts --json and prints the result as JSON. Add tests.',
    validationPlan,
    approve: async (request) => ({
      approved: await askYesNo(`${request.title}\n${request.summary}`),
      approver: 'me',
    }),
    onEvent: (event) => console.error(event.type, 'stepId' in event ? event.stepId : ''),
  },
);

// 3. Use the outcome.
if (result.status === 'succeeded') {
  const { branch, headCommit, changes, review } = result.output;
  console.log(`Ready: ${branch} @ ${headCommit} (${changes.summary.filesChanged} files)`);
  // Merge yourself, or: container.workspaces.merge(result.output.taskId, { into: 'main', approve })
} else {
  console.log(result.status, result.state.error);
  // Failed and canceled worktrees are preserved: result.state.workspace?.path
}
```

`askYesNo` is your own prompt (readline, a UI, a chat integration). From the command
line, `harness feature "…"` does all of this (see the README). An approval handler
can also return `{ approved: false, deferred: true }`. The run then pauses at the
gate with status `awaiting-approval`, records no decision, and continues on
`resume`. The CLI does this when there is no terminal.

## Variants: quick and fix

`createQuickWorkflow` and `createFixWorkflow` (`harness quick`, `harness fix`) are
the same builder with steps left out. They keep every invariant that applies:

| Workflow  | Plan | Validation              | Review | Corrections | Final approval |
| --------- | ---- | ----------------------- | ------ | ----------- | -------------- |
| `feature` | yes  | required                | yes    | default 3   | yes            |
| `fix`     | no   | required                | no     | default 3   | no             |
| `quick`   | no   | optional (`--validate`) | no     | default 0   | no             |

`fix` and `quick` succeed only if `final-check` passes: the branch must be the
snapshotted commit, with nothing uncommitted, and validation (when it ran) must
have passed. `runDevelopmentWorkflow(deps, { kind, … })` runs any of the three, and
`resumeFeatureWorkflow` resumes them.

## Configuration

Settings are layered: global config, then the project's `.harness/config.json`, then
the run's flags or options (see "Configuration" in the README). For example, in
either config file:

```json
{
  "workflows": {
    "feature": {
      "agents": {
        "planner": "claude-code",
        "implementer": "codex",
        "reviewer": "claude-code",
        "corrector": "codex"
      },
      "models": { "reviewer": "opus" },
      "maxCorrections": 3,
      "validation": { "only": ["typecheck", "unit"], "failFast": true }
    }
  }
}
```

Per run, `agents`, `models` and `maxCorrections` options override the config, and
`validationSelection` picks commands from the authorized plan without re-authorizing.
`workflowOptions` (or the `timeouts` setting) sets step timeouts (defaults: planner 15 min, implementer 45 min,
reviewer 15 min, corrector 30 min, validation 60 min), the diff size given to the
reviewer (60 000 characters) and the commit author.

Prompt context follows the `context` config block (see the README). Pass `git` (and
optionally a `knowledge` store) in the run dependencies so prompts include current
repository state and project notes. The corrector continues the implementer's
session only when both roles use the same provider; it is then sent only what is new.
Each agent attempt's manifest is in `result.state.attempts[i].context`. A prompt
whose required context (instructions, requirements, acceptance criteria, current
findings) exceeds the budget fails the step rather than being cut.

## Outcomes

| Outcome                                            | Status / code                                 | Workspace               |
| -------------------------------------------------- | --------------------------------------------- | ----------------------- |
| Approved by you                                    | `succeeded`, `output: FeatureResult`          | kept (branch to merge)  |
| Correction budget exhausted                        | `failed`, `STEP_LIMIT_EXCEEDED`               | preserved for debugging |
| Reviewer keeps contradicting itself                | `failed`, `INVALID_OUTPUT` (step `review`)    | preserved               |
| Changes moved after review, or no changes produced | `failed`, `VALIDATION_FAILED` (`final-check`) | preserved               |
| You rejected, or no approval handler               | `failed`, `APPROVAL_REJECTED`                 | preserved               |
| Canceled                                           | `canceled`                                    | preserved               |

`result.state` keeps everything: plan, each validation report (with log paths),
each review, the attempts with agent sessions and token usage, and the transitions.

## Limitations

- Default roles need both CLIs; the end-to-end tests use mock agents. Try one
  real run on a small repository before relying on it.
- Per-round commits include every non-ignored file in the worktree, so build
  output from validation that isn't in `.gitignore` gets committed.
- Validation runs repository code (tests). Authorization controls _which commands_
  run, not what that code does. Worktrees are not a sandbox.
