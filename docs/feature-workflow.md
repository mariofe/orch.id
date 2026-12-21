# Feature-development workflow

`createFeatureWorkflow` / `runFeatureWorkflow` (`src/workflows/feature/`) take
requirements to reviewed, validated, **uncommitted** changes on an isolated branch. Nothing is
merged or pushed: a human approves the result and merges it.

## Stages

Each agent runs **at most once** per task: one plan, one implementation, one
review, and one correction only when needed. That's at most four agent calls. Agent steps
are never retried, and the corrected round is validated again but not reviewed
again.

```
plan ─► implement ─► validate ─► snapshot ─► review ─► review-decision ─► decide ──done──► final-check ─► final-approval ─► END
                                                                     │
                                               validation failed or  │ changes requested
                                                                     ▼
                                     prepare-correction ─► correct ─► validate ─► snapshot ─► decide
                                                                     (still failing: the run fails)
```

| Step                 | Kind       | Default provider | What it does                                                                                                              |
| -------------------- | ---------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `plan`               | agent, RO  | `claude-code`    | Analyses repository and requirements; returns an `ImplementationPlan` with acceptance criteria. Called once.              |
| `implement`          | agent, RW  | `codex`          | Changes the worktree following the plan. Called once.                                                                     |
| `validate`           | tool       | –                | Runs the authorized validation commands; pass/fail by exit code only.                                                     |
| `snapshot`           | tool       | –                | Records the uncommitted working state as a Git tree (temporary index; nothing committed or staged) and collects the diff. |
| `review`             | agent, RO  | `claude-code`    | Independent review in a **fresh session**, of the first round only; returns a `Review`. Called once.                      |
| `review-decision`    | tool       | –                | Deterministic: approve only without blocker/major findings and with every plan criterion `met`.                           |
| `decide`             | tool       | –                | Deterministic: finish, or correct once if validation failed or the review requested changes.                              |
| `prepare-correction` | tool       | –                | Collects the validation failures and review findings for the corrector.                                                   |
| `correct`            | agent, RW  | `codex`          | Fixes the findings, once; continues the implementer's session if both roles use the same provider.                        |
| `final-check`        | validation | –                | Re-checks: latest validation passed, the files are exactly the ones last checked, the branch did not move.                |
| `final-approval`     | approval   | –                | A human approves (via your approval handler). Default: rejected.                                                          |

`fix` is the same without the plan, review and approval. `quick` is a single
implementation call (validation and one correction only when enabled).

### Guarantees

- **Success requires passing validation.** The final check re-verifies it, and the
  result schema rejects a failed report. Failing code is never presented for
  approval.
- **One call per agent.** `maxCorrections` is 0 or 1 (default 1). If validation
  still fails after the correction, or corrections are off, the run fails with
  `STEP_LIMIT_EXCEEDED` and the last findings are in `error.details`. A failed agent
  call (including a rate limit) fails the run; the worktree is kept and the
  dashboard's Retry starts it again.
- **Reviews are interpreted, not re-asked.** An `approve` with blocker/major
  findings, or with a plan criterion not `met` or not assessed, counts as
  requested changes.
- **Independent review.**
  - The reviewer never continues a session.
  - Its prompt is built only from the original requirements, the plan's
    acceptance criteria, the diff as Git reports it, and the validation results.
  - It never sees the implementer's or corrector's messages or self-assessment.
  - It runs read-only.
  - The context builder enforces this. The reviewer's role profile excludes output
    from the implementer and the corrector, and the review's manifest records
    those items as `excluded-by-origin`.
- **Fixed permissions.** Planner and reviewer are read-only; implementer and corrector can
  write, and only inside the worktree.
- **Nothing is committed.** The agents' edits stay as open changes in the task's
  folder (the worktree, or your project folder with project-checkout mode), where
  your IDE shows them; you review and commit them yourself. The harness records
  the working state as a Git tree through a temporary index, so your index and
  staging are never touched.
- **Integrity.** The files presented for approval are the ones that were last
  validated. When a correction followed the review, the approval request shows
  that the corrected code was validated but not reviewed again.

## Running it

Prerequisites:

- Both CLIs installed and logged in (`harness doctor`).
- The target repository has its validation commands in a **committed**
  `.harness/config.json` (see the README).

```ts
import { createContainer, loadConfig, prepareFeatureValidation, runFeatureWorkflow } from 'orch.id';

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

| Workflow  | Validation              | Review | Corrections (0 or 1) | Final approval | Agent calls             |
| --------- | ----------------------- | ------ | -------------------- | -------------- | ----------------------- |
| `feature` | required                | once   | default 1            | yes            | at most 4 (with plan)   |
| `fix`     | required                | no     | default 1            | no             | at most 2               |
| `quick`   | optional (`--validate`) | no     | default 0            | no             | 1 (2 with a correction) |

`fix` and `quick` succeed only if `final-check` passes: the branch must be the
snapshotted working state, and validation (when it ran) must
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
      "maxCorrections": 1,
      "validation": { "only": ["typecheck", "unit"], "failFast": true }
    }
  }
}
```

Per run, `agents`, `models` and `maxCorrections` options override the config, and
`validationSelection` picks commands from the authorized plan without re-authorizing.
`workflowOptions` (or the `timeouts` setting) sets step timeouts (defaults: planner 15 min, implementer 45 min,
reviewer 15 min, corrector 30 min, validation 60 min), the diff size given to the
reviewer (60 000 characters).

Prompt context follows the `context` config block (see the README). Pass `git` (and
optionally a `knowledge` store) in the run dependencies so prompts include current
repository state and project notes. The corrector continues the implementer's
session only when both roles use the same provider; it is then sent only what is new.
Each agent attempt's manifest is in `result.state.attempts[i].context`. A prompt
whose required context (instructions, requirements, acceptance criteria, current
findings) exceeds the budget fails the step rather than being cut.

## Outcomes

| Outcome                                      | Status / code                                 | Workspace               |
| -------------------------------------------- | --------------------------------------------- | ----------------------- |
| Approved by you                              | `succeeded`, `output: FeatureResult`          | kept (branch to merge)  |
| Still failing after the one correction       | `failed`, `STEP_LIMIT_EXCEEDED` (`decide`)    | preserved for debugging |
| An agent call failed (no retries)            | `failed`, the agent's error code              | preserved               |
| Files changed after the check, or no changes | `failed`, `VALIDATION_FAILED` (`final-check`) | preserved               |
| You rejected, or no approval handler         | `failed`, `APPROVAL_REJECTED`                 | preserved               |
| Canceled                                     | `canceled`                                    | preserved               |

`result.state` keeps everything: the plan, each validation report (with log paths),
each review, the attempts with agent sessions and token usage, and the transitions.

## Limitations

- Default roles need both CLIs; the end-to-end tests use mock agents. Try one
  real run on a small repository before relying on it.
- The snapshot includes every non-ignored file in the worktree, so build output
  from validation that isn't in `.gitignore` shows up in the diff and the review.
- Validation runs repository code (tests). Authorization controls _which commands_
  run, not what that code does. Worktrees are not a sandbox.
