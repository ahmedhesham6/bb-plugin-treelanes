# Treelanes

Treelanes is one bb plugin with a board and a sidebar for Git Worktrees.

## Terms

**Git Worktree**: A checked-out Git branch that bb marks as a managed or unmanaged worktree.

**Worktree Card**: One board card for one Git Worktree. It contains all Unsettled Threads in that worktree. Avoid: thread card, root card.

**Main Thread**: The saved thread that represents a Git Worktree in the sidebar. It remains the main thread when other threads start or finish work.
_Avoid_: core thread, root card

**Child Row**: A thread shown below another one in the sidebar: below its parent, or below the Main Thread of its worktree when its parent is not there. The Main Thread of a Git Worktree that another thread started is also a Child Row of that thread, unless it is pinned. This display does not change the thread's actual parent.

**Settled Thread**: A thread the user placed in Settled, with no newer attention or live work. Treelanes stores this state. Settled Threads do not appear on the board. An agent settles threads with `bb treelanes settle <thread-id ...>`.
_Avoid_: archive, which is a bb action that hides the thread everywhere

**Snoozed Thread**: A thread the user postponed until a wake time, with no newer attention or live work.

**Unsettled Thread**: A bb thread that is in a Git Worktree and is not a Settled Thread. A thread becomes unsettled again when it has new attention or live work.

**Display Title**: A short sidebar name for an automatic board thread. For a worker that runs a Setup Step, it is the step's title. Otherwise, when automatic titles are on, the model that the Task Map selects for titles writes it in a short hidden thread. A step title takes priority over a model title. The original title remains for run recovery. A manual rename takes priority. Automatic titles are off by default.

**Worktree Stage**: The workflow stage stored for a Git Worktree. All threads in the worktree share this stage.

**Design Gate**: The boundary between Design and TDD. It opens when the user moves the Worktree Card to TDD or the assigned design worker submits a current Completion Receipt.

**Implementation**: The grouped TDD, Quality Loop, and Simplify stages for work that changes code.

**Quality Loop**: The internal review-and-fix stage in Implementation. It ends only when the strict review has no findings.
_Avoid_: Code Review

**Code Review**: A `/code-review` review of external changes that reports findings and makes no code changes. It is not part of Implementation and starts no later stage.
_Avoid_: Quality Loop

**PR Watch**: The final delivery stage when the Saved Task includes a pull request. It collects all implementation files from staged, unstaged, and untracked changes, commits and pushes them, reuses the open pull request for the current branch and base or creates a ready-for-review pull request, then watches it. It fixes check failures caused by the branch. It records unrelated, existing, flaky, or missing-service failures and continues to the pull request. When it creates a pull request, it uses `/show-me` to write the description, then continues `/babysit-pr`. When the branch changes the UI, it captures the running UI and uses GitHub CLI to upload at least one screenshot to the pull request body. It publishes check evidence and UI captures as PR Artifacts and publishes them again after each push.

**PR Artifact**: A named Markdown or HTML report on a pull request's Artifacts tab. Each version records the commit it describes. PR Watch publishes `verification-report` and, for a UI change, `ui-walkthrough`.
_Avoid_: GitHub Actions artifact

**Saved Task**: The authorized outcome, scope, decisions, constraints, planned stages, checks, and allowed actions that workers share for a Worktree Card.

**Stage Owner**: The thread assigned to report completion for the current Worktree Stage.

**Completion Receipt**: A saved result from the Stage Owner that binds check evidence and resolved findings to the current Saved Task and worktree files.

**Task Setup**: The saved list of steps and reasons chosen for one Saved Task. It can add or remove future work as findings change.

**Setup Step**: One worker assignment with a stable ID, Worktree Stage, instructions, checks, and execution choices. Several Setup Steps can use the same Worktree Stage.

**Team**: The Team Members of one Setup Step and its lead, who work at the same time, each with one responsibility, and write to each other directly. It ends with its step. Its talk stays readable.
_Avoid_: crew, which belongs to a Captain

**Mode**: How the board does one Saved Task: **Workflow**, the template steps of its task kind with one worker each, or **Swarm**, one Setup Step named `work` whose Lead decides the Team and the order. The setting gives it to each new task; the user can choose another one for one task. A task keeps its mode when the setting changes.

**Reviewer row**: One entry of the Reviewers list in the Swarm settings. Each swarm starts one Team Member for each row; rows can repeat a harness or a model. A **worker row** is only a choice that the Lead can use, any number of times.

**Lead**: The Stage Owner of a step that has a Team. It submits the Completion Receipt. Messages between members do not pass through it.

**Team Member**: A thread in a Team, on any harness and model. The plan, the user, the lead or another member can start it or let an existing thread join, and it can leave while the step runs. An idle member costs nothing.

**Captain**: A role of one bb thread in its home project. It directs a Crew for the user toward a purpose that the user gave. It writes no code, runs no Setup Step and never merges. A project can have many Captains.
_Avoid_: orchestrator, which directs one Worktree Card; lead, which directs one Team

**Crew**: The Crew items of one Captain. An item is in one Crew at a time. A Crew lasts as long as its Captain; a Team ends with its Setup Step. The sidebar shows the Captain in place of the threads of its Crew, except one that is pinned or that a search finds.

**Crew item**: One Worktree Card or Loose thread that a Captain started or took in. It has a name that is unique in its Crew, and it can need other items to finish first. At most three run at once, unless the user changes the limit; an item that waits for the user's merge does not count.

**Loose thread**: A Crew item that is a thread without a Worktree Card, for example for research or a review. It changes no code.

**Captain request**: What a Captain or the board saved for the user in Needs you: a question, a merge request, or a problem. The first answer, dismissal or withdrawal counts. Only the Merge button of a merge request merges.

**Plan** (of a Captain): The text in which a Captain keeps its goal, its next work and its decisions. The Captain writes it and the user reads it.
_Avoid_: Task Setup, which is the plan of one Saved Task

**Captain rules**: How the user wants the Captain to work. The user edits them or tells the Captain.

**Crew rules**: What each worker in the Crew must follow. Workers get them in their first prompt and in fresh context.

**Shared Task**: One piece of a Team's work that a member creates, claims or gives to another. It can wait for other Shared Tasks. It is not a Saved Task.

**Waiting for team**: The state of an idle lead while a member works. It is normal: the board sends no continuation and reports no fault.

**Team tab**: The view on a Worktree Card where the user reads the talk of a Team, writes in it, and sees its members and Shared Tasks.

**Parallel Group**: Two or more adjacent Setup Steps of one Worktree Stage that run at the same time in one Git Worktree. Each step has its own worker and Completion Receipt. The first step's worker is the Stage Owner. The card moves on when every step has a receipt for the current files and Saved Task. When files change after a receipt, the board wakes that step's worker to check the change. PR Watch is never in a Parallel Group.
_Avoid_: team, which is several workers in one Setup Step

**Execution Choice**: The bb provider, model, supported reasoning effort, selected skill references, and reason for one Setup Step. The provider selects the harness. The board stores the resolved choice before dispatch.

**Task Map**: The Settings section that lists each task kind's template steps, plus the orchestrator and automatic titles, with a harness, model, and effort for each. A saved choice binds setup planning and validation for steps that have not started. "Orchestrator chooses" leaves the choice open. Settings and health report a saved choice that the live catalog cannot run.

**Step Choice**: A harness, model, and effort that the user sets for one template step of one Saved Task. It replaces the Task Map choice for that step in that task and binds the plan in the same way. A setup worker or a board-dispatched stage worker cannot change it.

**Checked Setup**: A completed Task Setup with its actual Completion Receipts, or matching PR merge. It is an example for future tasks, not approval or evidence for new work.

**Automatic Delivery**: An authorized Saved Task submitted once so the board manages setup planning and worker dispatch.

**Setup Request**: A durable request for a setup-only worker to propose a Task Setup. The board validates the proposal before saving it.

**Plan Recovery**: At most two new Setup Requests for explicit changes to the plan after technical failures in an Automatic Delivery. A failed turn alone does not start Plan Recovery. Each keeps the saved scope, actions, common checks, completed steps, and active checks.

**Reopen**: A user-requested return from PR Watch to Design for changed work. The same task keeps its original orchestrator and prior versions and receipts. The active setup clears; a new setup request waits for Design completion or explicit Start. Fresh steps require fresh checks.

**Next Task**: A new Saved Task on a Worktree Card that is Done. It needs a new branch from the current base and starts with `treelanes_deliver`. Earlier task versions and receipts stay as history. A new task while the card is not Done needs its own Git Worktree.
_Avoid_: reopen, which changes the same task

**Blocked Attempt**: A current failed or incomplete result saved from the Stage Owner. It retains the exact check statuses and evidence without completing the stage. The card and health show the blocker. Automatic recovery stops until fresh passing evidence clears it or the owner requests a concrete in-scope recovery action.

**Same-thread Retry**: A bounded retry of a failed turn in its assigned thread. It keeps the execution choice, task revision, and stage. A saved claim prevents duplicate dispatch after reload. Each assignment permits two retries. It cannot grant approval, clear a check blocker, or restart an idle or stopped worker.

**One-time Import**: `bb treelanes import` copies the data of the earlier workflow-board and worktree-sidebar plugins into a new Treelanes install in one transaction. It refuses a destination that has data, and a second run does nothing.
