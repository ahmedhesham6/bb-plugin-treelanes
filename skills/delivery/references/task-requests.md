# Task requests

## New automatic task

Read the request and repository rules. Then look for work that already exists: `git fetch origin`, `gh pr list --state open`, and `gh pr list --state merged --limit 20`. Compare titles, branches and files with the request. When a pull request covers part of it, tell the user its number, its author and what it leaves open before you plan, and ask whether to build on it.

Register this thread as the task orchestrator: submit `treelanes_deliver` or `bb treelanes deliver '<JSON>'` once:

```json
{"stage":"design","task":{"outcome":"...","scope":[],"decisions":[],"constraints":[],"testInterfaces":[],"decisionInputs":[],"confirmations":[],"requiredChecks":[],"allowedActions":[]}}
```

Fill the arrays from the accepted request and exact repository checks. The board saves the task and waits in Design. This thread handles design with `/grilling` and stays as orchestrator; do not create an orchestrator child. Keep implementation checks in `requiredChecks` and design checks in `stageChecks.design`. Leave out checks that need a pull request, such as CI, bot reviews and `/pr-proof`: PR Watch owns them, and in `requiredChecks` they block Simplify. After a checked Design or Grilling completion, the board sends the setup assignment to this same thread. If the user explicitly asks to start, call `treelanes_start` once or use `bb treelanes start`; never infer this instruction. A user move from Design to TDD also starts setup. Then follow the orchestration reference and let the board dispatch implementation children.

Delivery defaults to `deliveryTarget: "pr"`. Use `"local"` only for an explicit task restriction against a PR, and record its source. Neither target permits merge or deployment without authority.

Retry with the same complete payload and array order. The board returns the existing request. A changed payload needs a task update; repeated `deliver` calls do not revise it or move its stage. Inspect an error and board health before retrying. Missing board state is not a reason to install or enable a plugin.

## Next task in the same Git Worktree

- **Card is Done:** the worktree can take the next task. Run `git fetch origin && git switch -c <new-branch> origin/<base>`, then call `treelanes_deliver` with the new task. The finished task stays as history. Do not use `treelanes_set_task` or `treelanes_move_card` for this.
- **Pull request is merged but the card is not Done yet:** stay on the merged branch and call `treelanes_deliver` with the new task. The board moves the card to Done and tells you to create the branch.
- **Pull request is not merged:** the new task needs its own worktree, or it would mix with the open pull request. Offer the user a new worktree thread. If the work changes the open task itself, use Reopen below.

## Saved task update

If the user requests new implementation while PR Watch is active, use the Reopen path below. Routine PR fixes still belong to the PR owner.

Read fresh context. Only `ownerThreadId` may save the full task through `treelanes_set_task` or `bb treelanes task '<JSON>'`. Other threads send the authorized change and source message to that owner with `bb thread tell`, then end. If no owner exists, report the exact blocker.

Retain the full task, including future steps. Add, remove, or reorder future work within scope. Keep completed step IDs, stages, and order, and the active step ID and stage. The board retains completed details if an update abbreviates them. Once dispatch is prepared, keep the active execution choice fixed; put a different choice in a future step. Keep PR Watch last for a PR-targeted task.

After saving, read context again. The returned `taskRevision` governs fresh evidence. Keep explicit required checks; extra focused checks do not replace them. Shorten step instructions by referring to the saved task, not by dropping its requirements. Use tool schemas for field limits.

Existing tasks may use `deliveryStages` and `stageChecks` instead of `setup`. Prefer `setup` alone. A matching legacy stage list is accepted and removed; a conflicting list needs correction. Legacy stage lists are ordered and unique; TDD includes Quality. Without either plan, the full chain applies.

## Mode

A task runs as a `workflow` (the fixed steps of its kind, one worker each) or as a `swarm` (one step, `work`, whose lead forms its own team). The Settings mode applies when you leave `mode` out. Set `"mode":"swarm"` or `"mode":"workflow"` only when the user asks for it for this task, and cite the request in `confirmations`. Save `kind` in both modes: it selects the checks and skills. Change the mode in Design; it is fixed after the plan is saved. A swarm starts at TDD, so deliver it with `stage` `design` or `tdd`.

## Step choice for one task

When the user names a harness, model, or effort for a step of this task, save it in the task's `stepChoices` by template step ID:

```json
{"kind":"bug-fix","stepChoices":{"fix":{"providerId":"catalog-provider-id","model":"catalog-model-id","reasoningLevel":"high"}}}
```

Use the provider ID, the `model` value, and an effort that the model supports, exactly as `treelanes_catalog` lists them. An entry needs a `providerId`; an effort needs a model. Add a `confirmations` entry that cites the request. The entry replaces the Settings task map choice for that step in this task only, and the board binds the plan to it. A swarm task has the step IDs `work` and `pr`. A step ID that the template does not have fails with the list of valid IDs.

Add, change, or remove an entry only at the user's request. A recommendation or a worker result does not permit it. Save it in Design, before setup planning: a setup worker cannot change the task, and a board-dispatched stage worker cannot change a step choice. For a choice that applies to later tasks too, the user edits the task map in Settings.

If a saved choice cannot run when setup planning starts, report the board's error and end. The user moves the card back to Design. The Design owner then saves the corrected choice, and Start or a move to TDD plans again.

## Reopen PR Watch

When the user requests changed work through a new workflow cycle, the saved orchestrator or current owner calls `treelanes_reopen` or `bb treelanes reopen '<JSON>'` with the current `taskRevision` and a `reason` that cites the request. Read context first. Reopen requires an unpaused automatic task in PR Watch; other running work and pending input must settle first.

Reopen returns the same task to Design under its original orchestrator. It keeps the prior task versions and receipts as history, clears the active setup, and creates a fresh setup request. It does not merge or close the PR, change the code, or start a worker.

The Design owner saves the full revised task, retaining existing requirements and adding the accepted changes. Reuse acceptance that still covers the revised task. Complete Design with fresh evidence, or use Start when the user explicitly asked to start. Plan fresh steps with PR Watch last and reuse the existing PR. Prior checks do not complete the new steps.

## Accepted decisions

Use plain string entries for task arrays. `testInterfaces` names accepted public interfaces. `decisionInputs` records the inputs to a choice. Each `confirmations` entry cites a thread/message or file section and names the scope and decisions it covers.

Reuse acceptance when it covers the current outcome, relevant scope, constraints, and inputs. A revision alone does not cancel it. If a relevant value changes, ask only for the affected choice. Several confirmation entries may combine only when each covers the same current scope. This requires reading the evidence; the board does not infer approval.

Routine choices within accepted interfaces need no new gate. A change to the outcome, constraints, public interface, or authority needs matching acceptance. Silence, a worker result, or a recommendation does not grant it. Put only accepted choices in `decisions`; `decisionsResolved` belongs to a receipt, not the task payload.
