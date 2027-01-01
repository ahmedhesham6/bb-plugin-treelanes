# Team on a Setup Step

A Setup Step can have a team. The step's worker is the lead and the Stage Owner. Each other member is a thread of its own, on any harness and model, with one responsibility. All members work at the same time and write to each other directly. How the team shares and checks its work is the team's choice; the board keeps only its usual guards.

Every tool below also runs in the shell with the same JSON: `bb treelanes team`, `message` and `team-task`.

## Members

`treelanes_team` with no input reads the members, the shared tasks and the talk. Use `with` for the messages of one member and `beforeMessage` for older ones.

In `workflow` mode, start a team only when the user asked for one. In a team, any member can add members while the step runs, one or tens:

```json
{"add":[{"name":"parser","responsibility":"Own src/parser and its tests","groups":["code"]},
        {"name":"breaker","responsibility":"Try to break the parser by running it","providerId":"catalog-provider-id","model":"catalog-model-id","reasoningLevel":"high"}]}
```

A field you leave out comes from the lead's Execution Choice. Give `threadId` to let an existing thread of this project join, for example a worker in its own Git Worktree. That thread can also add itself: `{"environmentId":"<the card's worktree>","add":[{"threadId":"<own ID>","name":"...","responsibility":"..."}]}`. `{"remove":"parser"}` takes a member out, and its open tasks go back to the list. `{"groups":{"name":"parser","join":["core"]}}` changes groups.

New members share the card's worktree, so agree who edits which files. More members help when the parts are independent; each one costs its own context.

## Lead a swarm

In step `work` of a swarm task you are the lead, and there is no plan of steps to follow. The step's skills and checks say what must be true at the end; you decide who does it, and when.

- Read the task and the code first. Start a member for each part that can go on without the others, and give each one the files or question that it alone owns. When the work is one small change, do it yourself; you then need only the reviewer.
- Work at the same time as the members: take a part of your own. Members who are in the plan already run; give them real work from the start.
- Start workers on the choices in `swarmWorkers` of your context, any number on each, also several on one harness or model. When it is empty, choose from `treelanes_catalog`.
- Reviewers in the plan already run. Without one, start one on another model than the writer's when there is code to read, not at the very end. A reviewer writes none of the code, tries to break it with real runs, and writes its findings to the member who owns the code. That member fixes and answers directly.
- Several reviewers get the same change and work apart: they find different faults, also on one model. Keep each finding that a run proves, not only those that they agree on.
- Do not let the whole team wait for one slow member. Give each job an end, and when a job holds up the others for minutes, take it over or give it to a member who is free.
- Add a member when a new part appears. Remove one when its part is done and nobody will need it.
- Before the receipt, use each skill of the step on the final change, or have a member do it. The evidence names who used it and what it found.

## Messages

`treelanes_message` takes `to` (member names, a group, `lead`, `user` or `all`) and `text`. It wakes each reader, also an idle one. A busy reader gets it in its running turn. Write what the reader needs to act, and skip thanks and receipts of messages. `user` shows in the card's Team tab. When fresh context has `captain`, `to` also takes `captain`: read [captain](captain.md), In a Crew. `lead`, `user`, `all`, `orchestrator`, `captain` and `board` are never member names.

`waitingFor` in the result names readers who get it later: the card is paused, the user stopped that thread, it has not started yet, or a send failed. Do not send it again; the board tells you if it cannot arrive.

If your thread is in more than one team, add `environmentId` of the team you mean to `treelanes_message` and `treelanes_team_task`. The first line of a message from another worktree's team names it.

## Shared tasks

`treelanes_team_task` takes one `change`: `create`, `claim`, `give`, `release`, `done` or `cancel`. A task with `for` belongs to that member; without it, any member can claim it. A task with `needs` waits until those tasks end, and then the board wakes its member with their results. To wait for several members, create a task for yourself that needs their tasks, and end your turn.

## Waiting

End your turn when you have nothing to do. An idle member costs nothing, and a message or a ready task wakes it. Do not poll and do not sleep. The board does not treat a lead that waits for its members as stuck. If nobody works and no receipt exists, the board wakes the lead.

## Receipt

Only the lead submits the step's Completion Receipt, for the final files, after the members' work is in. The card moves when the receipt is saved, every member is idle, and no file changed after the receipt. The team ends with its step: members and talk stay readable in the Team tab.
