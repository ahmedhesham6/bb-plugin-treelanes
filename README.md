<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/icon-dark.svg">
    <img src="docs/images/icon-light.svg" alt="" width="64" height="64">
  </picture>
</p>

<h1 align="center">Treelanes</h1>

<p align="center">
  Run many coding agents at the same time, each in its own Git worktree.<br>
  Take each task from idea to merged pull request, with real checks at each step.
</p>

<p align="center">
  <a href="https://github.com/ahmedhesham6/bb-plugin-treelanes/actions/workflows/ci.yml"><img src="https://github.com/ahmedhesham6/bb-plugin-treelanes/actions/workflows/ci.yml/badge.svg" alt="CI status"></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-MIT-blue.svg" alt="MIT license"></a>
</p>

Treelanes is a plugin for [bb](https://github.com/get-bb/bb), an app that runs
coding agents. It adds a board, a sidebar, and a delivery workflow for Git
worktrees.

![The Treelanes board and sidebar, with worktree cards in Tickets, Design, TDD and Quality Loop](docs/images/board-hero.png)

## Why Treelanes

- **See all your work in one place.** Each Git worktree is one card on one
  board, from the first idea to the merged pull request.
- **Agree on the design before code.** Work waits at the Design Gate until you
  accept the design. Then the board starts the build.
- **Proof, not claims.** A stage ends only on a Completion Receipt: real check
  results bound to the current task and the current files.
- **Your model for each step.** The [task map](#settings) sets the harness,
  model, and effort for each step of each task kind.
- **Teams on a step.** A step can have a team, from two agents to tens, on any
  harness and model. The members write to each other directly and share tasks.
  You read and join their talk in the card's [Team tab](#teams).
- **Captains for long work.** A [Captain](#captains) is an agent that you give a
  purpose. It starts and follows a Crew of cards and threads, and brings you only
  the questions and the merges that need you.
- **A sidebar for worktrees.** Each worktree shows as one main thread, with its
  other threads below it.
- **Recovery after failures.** The board saves each step, retries a failed turn
  at most twice, and continues after bb restarts.

## How it works

```mermaid
flowchart LR
  T[Tickets] --> D[Design]
  D -- Design Gate --> TDD
  subgraph Implementation
    TDD --> Q[Quality Loop] --> S[Simplify]
  end
  S --> P[PR Watch] --> Done
```

| Stage | What happens |
| --- | --- |
| Tickets | New work waits here. |
| Design | You and an agent shape the work with `/grilling` until the decisions are clear. |
| TDD | An agent writes tests first, then the code. |
| Quality Loop | A strict review finds problems and fixes them. It ends when the review has no findings. |
| Simplify | An agent removes needless code and keeps the behavior. |
| PR Watch | An agent pushes the branch, opens the pull request with screenshots for UI changes, fixes failed checks, and answers reviews until the pull request is ready to merge. You merge. |
| Done | bb confirms that the pull request merged. |
| Code Review | A separate lane for a `/code-review` of other changes. It reports findings and changes no code. |

- **Move rules** for cards and receipts: [Board](#board).
- **Delivery rules** for setups, checks, retries and recovery:
  [docs/delivery.md](docs/delivery.md).

## Requirements

- bb 0.50 or later.
- Git.
- At least one agent harness that bb supports, such as Claude Code or Codex.
- [GitHub CLI](https://cli.github.com) (`gh`), signed in, for PR Watch. The `gh-pr-artifact` extension is optional; with it, PR Watch publishes evidence as pull request artifacts.

## Install

Add the Treelanes marketplace, then install from it. bb installs the latest
release and shows the full listing, with screenshots, under Plugins:

```sh
bb marketplace add git:github.com/ahmedhesham6/bb-plugin-treelanes@main
bb plugin install treelanes@treelanes
```

Or install straight from Git:

```sh
bb plugin install git:https://github.com/ahmedhesham6/bb-plugin-treelanes
```

To build from a checkout, read [CONTRIBUTING.md](CONTRIBUTING.md). The store
listing lives in `marketplace.json` and `PLUGIN_OVERVIEW.md`; a test keeps them
in step with `package.json`.

## Quick start

1. Open **Treelanes** in the bb navigation. The board opens; a new install
   starts empty.
2. Optional: choose **Treelanes** under Settings → Appearance → Sidebar. The
   sidebar groups threads by worktree in this client.
3. Select **New work**, choose a Git worktree for the new thread, and give the
   task with `/delivery`, for example
   `/delivery Add a CSV export to the notes list`. A card for the worktree
   appears in Design.
4. Answer the agent's Design questions until the plan is clear, then accept the
   design or move the card to TDD. The card moves to TDD.
5. The board runs TDD, Quality Loop, Simplify, and PR Watch. When PR Watch
   reports the pull request ready to merge, review and merge it. The card moves
   to Done.

## Board

![The full Treelanes board, from Tickets to Done](docs/images/board.png)

The board shows one card per Git worktree, with the worktree's Unsettled
Threads. All threads in a worktree share its stage. The card and its threads
show the same status icons as the sidebar. A card leaves the board
when all its threads are settled; new work or attention brings a thread back.

A hand move comes from a drag or `bb treelanes move`:

```text
move card to stage
  stage worker live or starting      → refused
  stage is Done                      → needs a merged pull request for this branch
  saved setup                        → only Design → its first step
  next stage (Design → TDD, TDD → Quality Loop, …)
                                     → moves, and starts that stage's worker
  any other stage                    → moves only
```

An automatic move comes from the Stage Owner:

```text
on Completion Receipt
  task revision, stage revision and worktree digest match the current state
  each required check passed, or has a diagnosed base or environment failure
  (a base failure names its base commit)
  at least one required check passed, if the stage has required checks
    → the card moves to the next step, and the board starts its worker
  else
    → not recorded; the card shows the Blocked Attempt
```

Agents keep the Design Gate and the Code Review boundary, and move a Saved Task
through Implementation one stage at a time.

Select a worktree card to open its newest unsettled thread in the right pane.
Select a listed thread to open that thread. The pane also has an action that
opens the full thread. The board also has search, All, Active, and Attention
views, a New work action, stage buttons in the thread pane, and a small-screen
layout.

## Teams

A swarm works as a team. In Workflow, each step has one worker, and a team only
when you ask for one. The step's worker is the lead; each other member is its
own thread with one responsibility. The plan can name the members, and you, the
lead or any member can add or remove them while the step runs.

![The Team tab: two members agree on an export in the talk, and the member list shows one responsibility each](docs/images/team.png)

Open the Team tab on a Worktree Card to:

- read the talk and write to one member, a group, or all. Your text reaches the
  member's thread, also when it is idle.
- see each member's state, harness and model, and add or remove members.
- see how many shared tasks are done, and give or end one.

An idle member costs nothing. A lead that waits for its members shows "Waiting
for team", which is normal. The card moves after the lead's Completion Receipt,
when no member works.

Review steps can also run at the same time when you ask for it: adjacent steps with one `parallel`
name each have their own worker and receipt, and the card waits for all of them.

Members share the card's worktree and its files. The rules are in
[docs/delivery.md](docs/delivery.md#teams).

## Captains

A Captain is a long-lived agent thread in one project. You give it a name and a
purpose. It starts a Crew for that purpose: a Worktree Card for each code change,
and loose threads for research or a review, also in your other projects. It talks
with the lead of each card, keeps a plan, and wakes when an item finishes, fails,
asks something or is ready to merge.

<img src="docs/images/captain.png" alt="The thread of the Captain Platform: its chat, a question in the Needs you card above the message box, and the Overview tab with what needs you, what is in progress, what waits, the pull requests and the threads" width="800">

Select **New Captain** on the board to create one, or choose **Turn into a
Captain** in the actions of a thread that you have. The right pane of a Captain's
thread has three tabs:

- **Overview**: what needs you, what runs against the limit, what waits, the pull
  requests, the threads and what is finished. Select an item to open its thread
  beside the Captain, where bb can split the view.
- **Talk**: the messages of the Captain and its Crew, with a short line when items
  finish, and your answers.
- **Plan and rules**: the plan of the Captain, the rules for the Captain, and the
  rules for each worker in its Crew. You edit the rules here, or tell the Captain.

<img src="docs/images/needs-you.png" alt="The Needs you card above the message box: a question with three options, the first one recommended, and a field for your own answer" width="640">

**Needs you** shows above the message box of the Captain: one question at a time,
with options and one recommended answer. A merge request has a Merge button. Only
you merge. The Captain has no tool or command for it. If the local worktree
commit changes, the button stops and shows the new commit. Check the pull request
on GitHub before you merge. The button cannot detect a push from another machine.

<img src="docs/images/captains-sidebar.png" alt="The Captains section of the sidebar. Three pinned Captains are tiles: Support is paused, Mobile works, and Platform works and has a dot, because it needs you. Two rows are below them: Docs is idle, and Growth has one request, Pick the welcome email" width="272">

Captains show first in the sidebar. A pinned Captain is a tile, and a dot on it
says that it needs you. Each other Captain is a row with the count of what needs
you and its oldest request, or what it does now. Its Crew is in the Overview, so
the list hides the threads of the Crew unless you pin one or a search finds it.
They return to the list when they leave the Crew or the Captain ends.

- **Limit**: at most three items run at once. You can change the number for each
  Captain. An item that waits for your merge does not count.
- **Designs**: the Captain accepts the design of a card when its purpose, plan and
  rules cover the choices. It sends you only the open ones. A rule can keep every
  design for you.
- **Mode**: its cards run as a swarm unless you or a rule say Workflow. Cards that
  you start yourself do not change.
- **Pause Captain** in its menu stops new starts and wakes; items that run go on.
  **Turn back into a thread** ends the Captain; its thread and its Crew stay.

The rules are in [docs/delivery.md](docs/delivery.md#captains).

## Sidebar

<img src="docs/images/sidebar.png" alt="The Treelanes sidebar: a main thread, its Setup Step threads below it, and the nine members of a team below their lead" width="272">

One main thread per Git worktree, and all threads that come from it in one tree
below it: a team below its lead, a lead below the main thread, and a worktree
that a thread started below that thread. A row with threads below it has a
number and an arrow that fold them, and its status then covers them all. Pin a
worktree to keep it as a row of its own. Select a main thread to show its
children. Select another main thread to collapse the previous group. Selecting a
child keeps its group open. A Worktree Card has three lines, as in T3 Code: the project
and the age or the most urgent status (Input, Failed, Working, then Done,
with a count when more than one thread shares it); the title; and the
agent, branch, PR badge and thread count. The sidebar reveals hidden agent children in the
same Git Worktree when they link to a visible thread. Internal plugin threads
stay hidden. Grouping keeps parent links.

Use the row menu for split, read state, pin, regenerate title, archive,
delete, settle, snooze, restore, or "Use as main thread". A board worker row
shows its Setup Step title in place of its run name, and its menu has no
"Regenerate title", because the board finds runs by that name. Drag a main row to move its worktree. Drag a
child to change its order within that worktree. Focus the drag handle and use
arrow keys for keyboard movement.

Each worktree picks its Main Thread in this order:

```text
main thread for a worktree
  1. the thread saved with "Use as main thread"
  2. the board's initiating thread
  3. the oldest root thread in the worktree
  4. the oldest visible thread in the worktree
```

Pinned children raise their worktree into Pinned. Snoozed and Settled state
stays per thread. A tree stays in Inbox while any thread in it is unsettled.
Settle on a row with threads below it settles all of them, also those in the
worktrees that it started, and shows their number. It also ends their snoozes.
The menu does not offer Settle while one of them has live work or waits for you.

A row below the thread header shows parent and child chips. PR badges read
bb's GitHub PR Status plugin; a branch without a PR has no badge.

## Settings

Open Settings → Plugins → Treelanes.

![The task map in Settings, with a harness, model and effort for each step](docs/images/task-map.png)

- **How new tasks run**: the mode of each new task.
  - **Workflow** (default): the fixed steps of the task's kind, with one worker
    for each step.
  - **Swarm**: one step. You choose the model of the lead; the lead decides how
    many agents to start, on which harness and model, and in which order. The
    checks and main skills of the fixed steps still apply, and an agent who
    wrote none of the code does the review.

  Say "use swarm" or "use workflow" in a request to choose for one task. A
  task keeps its mode when you change the setting.
- **Task map, Swarm rows**:
  - **Lead**: the main model.
  - **Workers**: the models that the lead starts agents on, any number on each.
    With no row, it picks from all models.
  - **Reviewers**: each swarm starts one agent for each row. Rows can repeat a
    harness or a model, for example three on Claude Code and one on Codex. A
    row whose harness is not available is left out.

  ![The Swarm rows of the task map: a lead, two workers, and three reviewers of which two are on Claude Code](docs/images/swarm.png)

- **Task map**: one row for each template step of each task kind (feature,
  bug fix, refactor, perf), plus rows for the orchestrator and automatic
  titles. Each row picks a harness, model, and effort from the live catalogs.
  Open a kind to see its steps, and a step to see its checks and skills.

  ```text
  plan a template step
    saved harness, model, effort  → the plan must use them; a plan that differs is rejected
    your choice for one task      → replaces the saved choice for that step in that task
    "Orchestrator chooses"        → the orchestrator picks from the live catalog
    saved choice not in catalog   → Settings and `bb treelanes health` report it
  ```

  A saved orchestrator harness that differs from the initiating thread starts a
  new orchestrator thread. An unset model or effort uses the harness's catalog
  default.
- **Automatic subthread titles**: off by default. When on, the harness and
  model from the task map's titles row write short sidebar titles in a short
  hidden thread. Custom names and Setup Step titles stay.

## CLI

`bb treelanes help` lists every command. The ones you use most:

```sh
bb treelanes show [project-id]               # board state
bb treelanes move <stage> [thread-id] [note] # move a card
bb treelanes health [project-id]             # stuck starts, blockers, stale evidence
bb treelanes pause [environment-id]          # stop automatic work for a worktree
bb treelanes resume [environment-id]
bb treelanes settle <thread-id ...>         # put finished threads in Settled
bb treelanes captain '{"action":"create","name":"Export","purpose":"..."}' # start a Captain
```

Agents use the delivery commands that [docs/delivery.md](docs/delivery.md)
describes.

## Contributing

Issues and pull requests are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md)
before you start, and follow the [code of conduct](CODE_OF_CONDUCT.md). To
report a security problem, read [SECURITY.md](SECURITY.md).

## Credits

- The sidebar design takes ideas from the sidebar in
  [T3 Code](https://github.com/pingdotgg/t3code). The Worktree Card layout
  ports its card row, under the MIT license notice in
  [sidebar/t3code-LICENSE](sidebar/t3code-LICENSE). The running status icon
  copies [Lucide](https://lucide.dev)'s circle-dashed icon, under the ISC
  license notice in [assets/lucide-LICENSE](assets/lucide-LICENSE).
- The sidebar code started as a copy of an MIT-licensed sidebar plugin by
  Michael Yong. Its license notice is in [sidebar/LICENSE](sidebar/LICENSE).
- The pull request template follows the
  [visual-pr](https://github.com/humanlayer/skills/tree/main/plugins/visual-pr)
  format from HumanLayer.
- The shipped skills come from Matt Pocock
  ([mattpocock/skills](https://github.com/mattpocock/skills)), HumanLayer
  ([humanlayer/skills](https://github.com/humanlayer/skills)), Cursor
  ([cursor-team-kit](https://github.com/cursor/plugins/tree/main/cursor-team-kit)),
  Michael Yong ([bb](https://github.com/get-bb/bb)), and backnotprop
  ([pstack](https://github.com/backnotprop/pstack)), all under the MIT license.
  [skills/SOURCES.md](skills/SOURCES.md) maps each skill to its source and
  license notice.

## License

[MIT](LICENSE)
