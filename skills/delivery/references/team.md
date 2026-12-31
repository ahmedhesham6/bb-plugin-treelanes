# Team on a Setup Step

A Setup Step can have a team. The step's worker is the lead and the Stage Owner. Each other member is a thread of its own, on any harness and model, with one responsibility. All members work at the same time and write to each other directly. How the team shares and checks its work is the team's choice; the board keeps only its usual guards.

Every tool below also runs in the shell with the same JSON: `bb treelanes team`, `message`, `team-task` and `lesson`.

## Members

`treelanes_team` with no input reads the members, the shared tasks and the talk. Use `with` for the messages of one member and `beforeMessage` for older ones.

Any member can add members while the step runs, one or tens:

```json
{"add":[{"name":"parser","responsibility":"Own src/parser and its tests","groups":["code"]},
        {"name":"breaker","responsibility":"Try to break the parser by running it","providerId":"catalog-provider-id","model":"catalog-model-id","reasoningLevel":"high"}]}
```

A field you leave out comes from the lead's Execution Choice. Give `threadId` to let an existing thread of this project join, for example a worker in its own Git Worktree. That thread can also add itself: `{"environmentId":"<the card's worktree>","add":[{"threadId":"<own ID>","name":"...","responsibility":"..."}]}`. `{"remove":"parser"}` takes a member out, and its open tasks go back to the list. `{"groups":{"name":"parser","join":["core"]}}` changes groups.

New members share the card's worktree, so agree who edits which files. More members help when the parts are independent; each one costs its own context.

## Messages

`treelanes_message` takes `to` (member names, a group, `lead`, `user` or `all`) and `text`. It wakes each reader, also an idle one. A busy reader gets it in its running turn. Write what the reader needs to act, and skip thanks and receipts of messages. `user` shows in the card's Team tab.

`waitingFor` in the result names readers who get it later: the card is paused, the user stopped that thread, or it has not started yet. Do not send it again.

## Shared tasks

`treelanes_team_task` takes one `change`: `create`, `claim`, `give`, `release`, `done` or `cancel`. A task with `for` belongs to that member; without it, any member can claim it. A task with `needs` waits until those tasks end, and then the board wakes its member with their results. To wait for several members, create a task for yourself that needs their tasks, and end your turn.

## Waiting

End your turn when you have nothing to do. An idle member costs nothing, and a message or a ready task wakes it. Do not poll and do not sleep. The board does not treat a lead that waits for its members as stuck. If nobody works and no receipt exists, the board wakes the lead.

## Receipt

Only the lead submits the step's Completion Receipt, for the final files, after the members' work is in. The card moves when the receipt is saved, every member is idle, and no file changed after the receipt. The team ends with its step: members and talk stay readable in the Team tab.

## Lessons

`treelanes_lesson` with `add` saves one short fact for later workers in this project: something that cost time to learn and that the repository does not say. Fresh context shows the newest ones; `query` finds others. Remove a lesson that is wrong. A rule that belongs in the repository goes in the repository.
