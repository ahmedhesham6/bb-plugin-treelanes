# Delivery rules

These are the rules that the Treelanes board enforces when it plans, starts,
checks and recovers agent work. Words such as Stage Owner and Completion
Receipt have the meanings in [CONTEXT.md](../CONTEXT.md). Workers learn their
part from the [`delivery` skill](../skills/delivery/SKILL.md).

## Roles

- The board alone starts the next stage. It gives each new worker the Saved
  Task and the prior result. The user merges each pull request.
- Only the Stage Owner saves a task or submits a Completion Receipt.
- The worker runs the checks. The board compares the receipt's check names and
  statuses with the required checks.
- Code Review stays outside the delivery chain. A user can assign separate work
  through the panel.
- Orchestrators and stage workers start with visible status, so the sidebar
  shows current work under a hidden parent. Settled and archived states stay
  separate.

## Revisions and receipts

- `context` returns the Stage Owner, task and stage revisions, Saved Task, pause
  state, and current worktree digest. A worktree with no stage returns
  `status: "unassigned"` and creates no card.
- A task change raises the task revision; unchanged task data keeps it. Each
  step, including a repeated stage, gets a new stage revision. A receipt
  advances only the revisions and worktree digest that it names, so an old
  receipt never advances new work.
- `stage-evidence.ts` exports the task and receipt schemas.
- A rejected current result stays saved as a Blocked Attempt. The card and
  health show it, and automatic restarts stop until fresh passing evidence
  clears it.

## Checks

`requiredChecks` gate the last implementation step before PR Watch, or the
last step of a local task. Earlier steps need their own checks and their
stage's `stageChecks`, with at least one passing check. A stage worker cannot
remove a `requiredChecks` entry; the orchestrator and the user's thread can.
`stageChecks` add named checks for `design`, `tdd`, `quality` and `simplify`. For example, put a focused
regression in `stageChecks.tdd` and a broader suite in `stageChecks.quality`.
`context` returns the combined check names and `nextStage`, and the next worker
reads them from fresh context.

For PR delivery, a required check can fail with a diagnosed base or environment
failure. A base diagnosis must name the base commit (7 to 40 hex characters).
When the stage has required checks, at least one must pass. When every required
check fails for base or environment reasons, the receipt is not recorded and the
stage waits for the user.

Feature and bug-fix templates add a `bug-hunt` Quality step after Quality and
before Simplify, and require a live call check on the build or fix step. The PR
Watch step requires the `pr-proof` skill.

## Plans

Each task has a `deliveryTarget`. New automatic tasks use `"pr"`: the default
plan is TDD → Quality → Simplify → PR Watch, and PR Watch stays last. An
explicit local-only task uses `"local"`. Its last receipt completes the plan,
the card keeps its last stage, and the card shows "Complete locally. No PR step
is planned." Done always means a verified merge.

### Stage lists

A Saved Task can set `deliveryStages` to an ordered subset of `tdd`, `quality`,
`simplify` and `pr`, for example `["tdd","quality","pr"]` for a small fix or
`["tdd","quality"]` for checked code with no pull request. A plan with TDD
includes Quality. Stages stay unique and in workflow order. A worker can revise
the plan for new findings and keeps the current stage in it. With no plan, the
task uses the full stage chain.

### Task setups

A `setup` replaces `deliveryStages` with explicit steps. `setup-plan.ts` and
`step-execution.ts` hold the schemas:

```ts
type Setup = {
  summary: string;
  steps: SetupStep[];           // 1 to 24; PR Watch only as the last step
};
type SetupStep = {
  id: string;                   // stable across revisions
  title: string;
  stage: "tdd" | "quality" | "simplify" | "pr";   // a stage can repeat
  instructions: string;
  checks: string[];             // at least one, except PR Watch
  parallel?: string;            // adjacent steps with one name run together
  team?: TeamMember[];          // members who work with this step's worker
  execution: {                  // the Execution Choice
    providerId: string;         // the harness
    model: string;              // from the live catalog of that harness
    reasoningLevel: string;     // an effort that the model supports
    skills: string[];           // skill IDs for that harness, or with no harness limit
    reason: string;
  };
};
```

- Common and stage checks add to each step's checks.
- The board rejects a missing or ambiguous choice and puts no default in its
  place.
- Saved task map choices bind the template steps that have not started. A
  `stepChoices` entry in the Saved Task replaces the choice for one step of
  that task. The [README](../README.md#settings) describes the task map.
- A Saved Task with `mode: "swarm"` has the template step `work`, then PR Watch
  for a PR target. `work` has the checks and main skills of the kind's fixed
  steps, or of a feature without a kind. The first plan must give `work` a Team
  Member for each reviewer row of the task map that can run, also when two rows
  are the same. The lead reads the worker rows as `swarmWorkers` in context.
  A task gets its mode from the setting at delivery
  and keeps it. The setting does not start a swarm for a task that is delivered
  past TDD. `stageChecks` for TDD, Quality and Simplify all apply to `work`.
- The board stores the resolved choice before dispatch.
  `execution.selectedSkills` holds skill references from board context. It
  limits no tools; the existing permission settings apply.
- The current owner can revise the remaining steps. Completed steps and
  prepared execution settings stay fixed; the task owner can correct a choice
  that failed before dispatch. A changed plan needs a fresh receipt.
- A task update can shorten completed steps. The board keeps their saved
  records and accepts valid changes to current and future steps. Removing,
  reordering or renaming a completed step fails validation.
- The card stage, active step, task versions, launch attempts, resolved
  settings and receipts survive a reload. A stage change and its pending launch
  share one transaction.

`bb treelanes history` shows the latest ten task versions.
`bb treelanes playbooks [project-id]` shows the latest five Checked Setups. A
Checked Setup is an example, not an approval or a receipt for new files. A PR
setup joins the list only after a verified matching merge, and Done needs the
setup to finish.

### Parallel Groups

Steps run one after the other. When the user asks for it, adjacent steps of one
stage share a `parallel` name and run at the same time, for example the strict
review and the bug hunt. `parallel-steps.ts` holds the
rules.

- Each step keeps its own worker, Execution Choice, checks, receipt, Blocked
  Attempt and retries. The first step's worker is the Stage Owner.
- The card moves when every step has a receipt for the current Saved Task and
  files. When a file changes after a receipt, the board wakes that step's worker
  once per change to check it, at most ten times.
- The workers are in one team, so they can agree who edits which files.
- PR Watch is never in a group.

### Teams

A step can have a `team` of up to 100 planned members, and members can join or
leave while it runs. `team-contract.ts` holds the schemas and `team.ts` the
rules. Workers learn their part from
[references/team.md](../skills/delivery/references/team.md).

- The step's worker is the lead and stays the only Stage Owner. The board starts
  the planned members after the lead has started, in the same worktree. A member
  takes each execution field it does not name from the lead.
- A member's turns do not notify its parent thread. Members write to each other.
- The board saves a message before it sends it. A reader gets all its waiting
  messages as one input. A message waits while the card is paused, while the
  reader's thread has not started, and after the user stopped that thread; a
  message from the user goes to a stopped thread too.
- After a failed send the reader's messages wait together, 30 seconds longer
  after each try. Before the next send the board looks in the reader's thread,
  so a message whose reply was lost arrives once. After five failed sends, or
  when the thread did not start or is archived or deleted, or the member left,
  the Team tab shows the message as failed and the sender gets a message about
  it.
- A thread in more than one team says which team it means with `environmentId`.
- A member start gets three attempts. The board first looks for a thread that a
  lost response left. A failed turn of a member or of the lead gets the
  Same-thread Retry, also while others work. The board tells the lead once when
  a member cannot go on, and when it does not know if a retry started.
- While a member starts, works, waits for the user or waits for a retry, the card
  does not move, also not by the user or the lead, and an idle lead is not a
  fault. When no member works and no receipt exists, the lead gets the usual
  bounded continuation. A new message to a thread of the team
  starts its count again, up to ten in one step.
- When a member changes files after the lead's receipt, the board wakes the lead
  to check them and submit a new receipt, at most ten times.
- Plan Recovery keeps the team of the active step. Every other step change ends
  the team; its talk stays readable.

## Captains

A Captain directs a Crew of Worktree Cards and loose threads for the user.
`captain-contract.ts` holds the schemas, `captain.ts` the Captains,
`captain-crew.ts` the Crew and `captain-requests.ts` what Needs you shows.
Agents learn their part from
[references/captain.md](../skills/delivery/references/captain.md).

- A Captain changes none of the rules for a card. The board still dispatches the
  steps and moves the card. A card in no Crew gets the same prompts and the same
  steps as before.
- A Captain owns no Setup Step: the board refuses its deliveries, receipts and
  card moves. A thread that works on a card now cannot become a Captain.
- The limit, the pause and the purpose belong to the user. So `create`, `become`,
  `set` and `end` fail from the thread of a Captain.
- In Design, a Captain can accept the design of a Crew card. The card's history
  and the Crew item record the source. The Design receipt still comes from the
  orchestrator.
- A card that a Captain started runs as a swarm, unless the Captain chose
  Workflow for it. The Mode setting applies to all other cards.
- `captain` is a reserved name in the team of each card, as `orchestrator` is.
  The workers of a card in no Crew cannot write to it.
- A Captain cannot be a Team Member, and the team tools do not open its talk.

### Crew items

| State | Meaning | Takes a place |
| --- | --- | --- |
| planned | Waits for a place, for the items that it needs, or for a resume. | no |
| starting, working | The board starts its thread, or a turn or step runs. | yes |
| asking | Waits for an answer from the Captain or the user. | yes |
| ready | Its pull request waits for the user's merge. | no |
| finished, merged | Its turn or local task ended, or its pull request is merged. | no |
| failed, stopped | It cannot go on, or the user stopped it. | no |

- **Start**: one SQL statement claims an item and checks the limit, the pause and
  the end of the Captain. So a tool call, the CLI, the schedule and a reload
  cannot start an item twice or go over the limit. Each start thread has a unique
  title, and the board looks for that thread before a new attempt. Until that
  look succeeds the item keeps its place. After three attempts, at least 30
  seconds apart, the item has failed and Needs you shows why.
- **Message to an item that ended**: it works again, so it takes a place. At the
  limit, or while the Captain is paused, the board refuses the message.
- **Failed turn**: a loose thread and the Captain get the Same-thread Retry, as
  other workers do. A problem of the Captain itself then shows in Needs you.
- **Deleted or archived**: an item whose thread is gone before it finished has
  failed. When the Captain's own thread is archived or deleted, the Captain
  ends.
- **Pull request**: a failed read shows as unknown. It is never "no pull request"
  and never "merged".

### What a Captain hears

- The board saves each new state of an item together with its message to the
  Captain, so a restart loses none. The message goes out through the same saved
  deliveries as the talk of a [team](#teams).
- "finished", "ready" and "merged" wait up to 20 seconds for others, and then wake
  the Captain once. "failed", "stopped" and "asking" go out at once and take the
  waiting ones along.
- The message has what the user wrote in the thread of the item since the last
  news. The same news comes once, also when a thread of the card wakes for a
  moment or only answers the Captain. Each question of bb in a thread is news.
- A send to a Captain is tried again until it arrives, with a pause that grows to
  five minutes. A member of a team gets five attempts.
- While a Captain is paused or stopped, its messages wait. A pause also stops new
  starts. Items that run go on.
- When a Captain ends, its thread stays. Its items leave the Crew and go on for
  the user, its open requests are withdrawn, and a message that did not arrive
  goes back to its sender as failed.

### Needs you

- A request is saved before it shows. The first answer, dismissal or withdrawal
  counts on every screen; a later one gets the result that counts. The answer and
  the message about it share one transaction.
- The plan, the Captain rules and the Crew rules each have a revision. A save
  that names an older one changes nothing and returns the newer text.
- A question or approval of bb in a Crew thread also shows there. The user answers
  it in that thread.
- Only `mergeCaptainRequest`, the RPC behind the Merge button, merges. No agent
  tool and no CLI command calls it.

```text
press Merge
  another press runs                          → merges nothing, returns the state
  the screen shows an older commit or number  → merges nothing, shows the new state
  for each of merge, squash, rebase
    read the pull request and the head commit of the worktree
      a read fails                            → merges nothing, says why
      new commit                              → merges nothing, asks again with it
      another pull request on the branch      → this request ends, a new one asks
      already merged                          → the request ends, the card goes to Done
      closed                                  → the request ends
    merge, then read again
      merged                                  → the request ends, the card goes to Done
      the repository does not allow the method → the next method
      anything else                           → stays open with the message of GitHub
```

- The note of a request can hold the message of GitHub, cut to 1,000 characters.
  Errors and logs do not: a failed read gives the command that shows the cause.
- A merge or a close on GitHub ends the request too. The board looks at each pass.
- A press that a restart cut off holds its request for five minutes at most. Then
  the request opens again, or ends when the pull request is merged.
- Accepted risks: `bb--github-pr-status` gives no head commit and takes no
  expected commit. So the board compares the head commit of the worktree, and it
  does not see a push from another machine. A push between the last read and the
  merge can still get in.

## Start a task

### Automatic Delivery

```mermaid
sequenceDiagram
    participant U as User
    participant O as Orchestrator
    participant B as Board
    participant W as Stage worker
    U->>O: /delivery task
    O->>B: treelanes_deliver, once
    O->>U: Design questions until the plan is clear
    U->>O: accept the design
    O->>B: Design receipt opens the Design Gate
    B->>O: Setup Request
    O->>B: treelanes_apply_setup
    loop each Setup Step
        B->>W: start the step with the Saved Task and prior result
        W->>B: Completion Receipt
    end
    B-->>U: pull request ready to merge
```

- `treelanes_deliver` or `bb treelanes deliver '<json>'` takes
  `{ "stage": "tdd", "task": { ... } }`. The task carries the outcome, scope,
  decisions, constraints, confirmations, checks and allowed actions, with no
  `setup` or `deliveryStages`. The caller ends its turn after it queues the
  request. A repeat of the same request starts no second worker.
- The user can also open the Design Gate by moving the card to TDD.
- The orchestrator is the initiating thread when "Use the initiating thread as
  orchestrator" is on and the task map's orchestrator harness is unset or the
  same. Otherwise the board starts a visible orchestrator thread. It is a
  normal child thread: the SDK has no structured inference call, so Treelanes
  needs no extra service or credential. Later workers are its children.
- The board accepts only the setup proposal; the Saved Task keeps its
  authority. Each step's choices must resolve against the live catalogs. The
  first step can start while the orchestrator's turn still runs.

Each Setup Request moves through durable states:

```mermaid
stateDiagram-v2
    [*] --> pending
    pending --> starting: claim a start attempt
    starting --> started: worker thread exists
    starting --> pending: start lease expires
    starting --> blocked: lease expires after two attempts
    pending --> blocked: a start fails twice
    blocked --> started: worker thread found
    started --> applied: board accepts the setup
    applied --> [*]
```

Before `applied`, a change to the task or stage marks a request `stale`. A
conditional SQL claim stops duplicate starts. After a lost spawn reply, the
claim stays while recovery looks for the worker by its saved title. Once a
thread exists, the board keeps it. A blocked request shows in health.

If the task owner changes the Saved Task before the first plan applies, the
board replaces the Setup Request with one for the current revision. This also
repairs a stale request after a reload. The delivery request stays the same,
this uses no Plan Recovery attempt, and the old planner can no longer submit.
Dispatch waits for other workers and pending input. A stage change does not
restart initial planning. Health reports a stale request for the current stage.

### Manual setup

Inspect choices with `bb treelanes catalog [provider-id] [skill-query]`, save
the task with its setup, then run `bb treelanes start` once.

## Failures and recovery

```mermaid
flowchart LR
    F{What went wrong?}
    F -->|worker launch failed| L[Launch recovery]
    F -->|turn failed at runtime| R[Same-thread Retry]
    F -->|check failed, repair known| C[Repair continuation]
    F -->|turn ended with no receipt| M[Missing-receipt continuation]
    F -->|other technical blocker| H[Orchestrator help]
    F -->|in-scope repair needs a new plan| P[Plan Recovery]
    F -->|user wants changed work| O[Reopen]
```

### Launch recovery

Recovery runs at startup, on settings changes and every five minutes. It uses
saved launch records to recover failed starts and lost completion events. After
a lost spawn reply, it attaches the existing worker. Stale start claims wait two
minutes, and uncertain legacy claims stay blocked for inspection.

Launches stop after three attempts, at least 30 seconds apart. `reconcile` or a
same-stage panel action retries a failed start at once and keeps the attempt
limit. Recovery restarts no idle worker that lacks a receipt. Dispatch and
Same-thread Retry wait for a turn, pending input, queued message, background
agent, workflow or plan mode on a thread other than the orchestrator.
Background commands such as dev servers never hold a card, and health names
the thread that does. A held start runs when a thread in its worktree goes
idle. A user's move or explicit start does not wait. A request during a pass
runs one more pass after it; a forced request stays apart from unforced ones.

### Same-thread Retry

A failed turn of an assigned setup or task worker resumes through
`threads.retry` with its failed turn ID. The retry keeps the thread, Execution
Choice, task revision and stage, and creates no Setup Request.

- The board saves each retry claim before dispatch. Each assignment gets two
  retries, at least 30 seconds apart. `resume` and `reconcile` skip the delay
  and keep the limit; they never resend the same failed turn. Claims survive a
  reload.
- After a lost retry reply, health reports `retry-uncertain`. The board sends
  no repeat and starts no replacement thread.
- Paused work, pending input, queued work and recorded check blockers stop
  automatic retries. Idle or stopped threads stay as they are. Unavailable
  threads stay visible for inspection.

### Continuations

- **Repair**: a failed TDD, Quality or Simplify receipt with `nextAction`
  returns `recorded: false, action: "repair"`. The board keeps the failed
  evidence and sends the action once to the same thread after the turn ends.
  Only fresh passing evidence completes the stage.
- **Missing receipt**: a worker turn that ends normally with no receipt can get
  a bounded continuation in the same thread. While the worker's own background
  command runs, the board waits up to 45 minutes, because the harness wakes the
  worker when that command ends.
- **Blocker help**: other recorded technical blockers go to the orchestrator for
  diagnosis and child guidance. The orchestrator cannot grant authority or turn
  failed checks into passed checks.

A saved claim stops duplicate sends for the same action, files and task
revision, also after a reload or a lost reply. A pause, pending input, queued
work, a stop or a newer turn cancels an old repair. The card and health show
each repair state.

### Plan Recovery

`treelanes_recover` or `bb treelanes recover '{"reason":"...","nextAction":"..."}'`
asks for a different plan for a concrete repair within the saved scope. A
recorded failed result needs `nextAction`. An unchanged base or external
failure keeps the current plan, and an open human decision blocks recovery.
The worker ends its turn; the board waits for idle state, then plans again in
the same orchestrator.

An Automatic Delivery gets at most two plan changes. Each keeps the completed
steps, the active step ID and stage, every active check, and the common checks,
scope and actions. A new plan gets new task and stage revisions. A failed turn
alone uses Same-thread Retry, not Plan Recovery.

### Reopen

`treelanes_reopen` or
`bb treelanes reopen '{"taskRevision":2,"reason":"User requested changed work"}'`
returns an unpaused automatic task from PR Watch to Design. Only the saved
orchestrator or current owner calls it, and only at the user's request. It
rejects stale revisions, pending setup, other live work and pending input.

Reopen keeps task versions and receipts, clears the active setup, and gives
Design to the original orchestrator. Update the full task in Design, then
complete Design or use an explicit user Start. The board plans fresh steps in
the same orchestrator and keeps PR Watch last. The existing pull request stays
open.

### Next task in the same worktree

When the card is Done, `treelanes_deliver` takes the next task. The worktree
must be on a new branch: the board refuses the call on the branch of the
finished pull request, on the base branch, or on no branch. Earlier task
versions and receipts stay as history, and the old pull request cannot end the
new task.

If the pull request is merged but the card is still in PR Watch, the same call
moves the card to Done first. It needs the merged branch to check the merge.
While the pull request is open, the board refuses a second task and names the
choices: change the same task, or use another worktree.

### Pause and health

`pause` stops recovery and automatic moves for a worktree. `resume` clears the
pause and checks the saved state. `health` lists pending starts, failures,
blocked starts, workers waiting for input, and missing or stale evidence.
`health` and `snapshot` report state and start no workers. PR Watch moves to Done after the
`bb--github-pr-status` plugin confirms a merged pull request for the worktree
branch. Each pass reads PR Watch cards in batches of at most 200; an
unavailable read leaves that batch in PR Watch.

## Agent interface

- `treelanes_move_card` takes a stage and an optional note. The plugin finds
  the worktree from the current thread.
- `bb treelanes help` lists every command.
- Stage prompts name `/delivery` and the stage skill, then give assignment
  IDs. Workers read the Saved Task, active step, checks and selected skill
  references from fresh context.
- Setup context omits the worktree digest, so an orchestrator can inspect a
  task when file capture fails. Stage completion still needs the full digest.
