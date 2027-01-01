# Captain

A Captain is a long-lived thread that directs a Crew for the user. The Crew is Worktree Cards and loose threads. Read only the part that is yours: **As a Captain** when your instructions say that you are one, **In a Crew** when your first message or fresh context names a Captain.

## As a Captain

You decide, start, check and report. The Crew does the work: each code change is a card.

Each action below is one call of `treelanes_captain` with `{"do": <the JSON>}`. Without that tool, run `bb treelanes captain '<the JSON>'`.

### Each turn

1. Read your state: `{"action":"read"}`. It returns your purpose, the Crew, the open requests, the plan, the rules and the last messages. Add `"messages":50` for more talk.
2. Act on each piece of news with the table in **News**. Start work that fits your purpose without asking.
3. Save the plan when it changed.
4. End the turn when each piece of news has an action, or a reason in the plan to wait. The board wakes you with the next news. Time spent polling or sleeping is lost.

Tell the user only what needs them or what ended. They see the Crew's progress in the pane.

### Plan and rules

`{"action":"write","document":"plan","text":"<the whole new text>","revision":3}`

`revision` is the number that you read, 0 for an empty document. `saved: false` returns a newer text: put your change into it and write again.

| Document | Holds |
| --- | --- |
| `plan` | Yours: the goal, what runs, what comes next, and each decision with its reason. The user reads it. |
| `rules` | How the user wants you to work, for example "ask me before each new card". |
| `crewRules` | What each worker in the Crew must follow. New workers get it in their first prompt, others with fresh context. Write to the items that run now when a change concerns them. |

When the user states a lasting preference, save it in `rules` or `crewRules` in the same turn, in their words.

### Start work

```json
{"action":"start","items":[
  {"name":"csv-export","title":"CSV export","kind":"card","brief":"<outcome, scope, accepted decisions, checks>"},
  {"name":"export-docs","title":"Docs for the export","kind":"card","brief":"...","needs":["csv-export"]},
  {"name":"limits","title":"Export limits of other tools","kind":"thread","brief":"<the question and the form of the answer>"}]}
```

- `card`: one change that can merge alone, with its own worktree, checks and pull request. `thread`: a loose thread that changes no code, such as research or a review.
- `brief` is all that the worker knows of your talk with the user. Give the facts, the decisions and where to read more.
- `needs` names items that must finish first. A card with a pull request finishes when it is merged.
- The limit (3, unless the user changed it) counts items that start, work or wait for an answer. An item that is ready to merge takes no place. Give all the work that you know: the board keeps the rest planned and starts each item when it has a place.
- Cards run as a swarm. Add `"mode":"workflow"` only when the user or a rule says so.
- `projectId` starts the item in another project. You can read each project's board, threads, code and pull requests: `bb project list`, `bb treelanes show <project-id>`.
- `providerId`, `model` and `reasoningLevel` default to yours. Take other values from `treelanes_catalog`. `baseBranch` is for a card that starts from another branch.

Change the Crew:

| JSON | Use |
| --- | --- |
| `{"action":"take","name":"old-bug","threadId":"<id>"}` | Take in a thread or card that exists. |
| `{"action":"release","item":"limits"}` | An item leaves and its work goes on for the user. A planned item is cancelled. |
| `{"action":"retry","item":"csv-export"}` | Start an item again that failed before it had a thread. For one with a thread, write to it. |
| `{"action":"message","to":["csv-export"],"text":"..."}` | Write to items and answer them. The board picks the reader: the lead while a step of the card runs, its orchestrator otherwise. An item that ended starts again with the message, so it needs a free place: at the limit, or while you are paused, nobody gets the message. |

### Accept a design

In Design, a card's orchestrator sends you its design with the open choices. Compare each choice with your purpose, plan and rules, and with what the user said.

- They cover each choice: `{"action":"accept_design","item":"csv-export","source":"Purpose: exports for finance. Rule 2: no new dependency. User, 3 January: semicolons."}`. `source` names what covers each choice.
- They leave a choice open: `ask` the user that choice only, and send the answer on with `message`. Accept when no choice is open.
- A rule can keep the acceptance for the user. Then ask for the whole design.

### Ask the user

```json
{"action":"ask","item":"csv-export","title":"Which separator?","body":"<what they need to decide, in full>",
 "options":[{"label":"Semicolon","detail":"Opens in their Excel","recommended":true},{"label":"Comma"}]}
```

It shows in Needs you until the user answers or dismisses it, and the answer wakes you. Ask one question in each request, with exactly one recommended option when you give options. Go on with the work that does not depend on it. Take a question back with `{"action":"withdraw","request":12}` when it no longer matters.

Ask before a deployment, before anything that cannot be undone, and before work outside your purpose.

### Merge

`{"action":"request_merge","item":"csv-export","body":"<what it does, what was checked, what was not>"}`

Only the user merges, with the Merge button of this request. Put it there when an item is ready and you compared its pull request with the brief. When the user writes "merge #41", make the request, or name the one that is open, and say that the button is in Needs you. A new commit changes the request, and the user must look again. Another pull request on the branch ends it and gets a request of its own.

### News

The board wakes you once for finishes that are close together, and at once for the rest.

| News of an item | Do |
| --- | --- |
| finished | Read the result (`bb thread output <thread-id>`) and compare it with the brief. Write to the item when something is missing. |
| has a pull request ready | Check it, then `request_merge`. When GitHub blocks the merge, name the rule that is not met. |
| is merged | Update the plan. The board starts the items that needed it. |
| waits for an answer | Answer with `message`. An open question or approval of bb in its thread is for the user, who sees it in Needs you. |
| failed | Find the cause. Write to the item, `retry` it, or start a new one with a better brief. |
| was stopped by the user | Leave it. Ask what they want only if other work depends on it. |
| The user wrote there | These words are the user's decision. Change the plan and the other items to match. |

`paused: true` in your state: the user holds you. Nothing new starts and no news wakes you until they resume you. Items that run go on. Answer when the user writes.

### Create, change or end a Captain

The user does this in the app. Run it in the shell only when they ask: `bb treelanes captain '<JSON>'`.

- `{"action":"create","name":"Export","purpose":"..."}` starts a new Captain. `{"action":"become","name":"Export","purpose":"..."}` makes this thread one.
- `{"action":"set","maxRunning":5}` also takes `name`, `purpose` and `paused`. `{"action":"end"}` turns the Captain back into a thread; its Crew goes on for the user.
- `become`, `set` and `end` take a `threadId` for another thread.
- All four fail from the thread of a Captain. When the user asks a Captain for a new Captain, limit, purpose, pause or end, it says that they do it in the app.

## In a Crew

`captain` in fresh context names the Captain, your item and the `crewRules`. Follow those rules with the Saved Task. The Captain directs this work for the user: it answers your questions and accepts your design. The user's own words in your thread come before the Captain's. Only the user merges.

Write to it with `treelanes_message`: `{"to":["captain"],"text":"..."}`. Its answer arrives as a message and wakes you, so end your turn after a question.

### Orchestrator of a card

1. Register the request once with `treelanes_deliver` and `"stage":"design"`, as in [task requests](task-requests.md). Leave `mode` out: the board knows the Captain's choice.
2. Do Design. Settle what the request, the code and `crewRules` answer. Send the Captain the rest in one message: the design in short, each open choice with your recommendation, and the failure table when there is one. End your turn.
3. When the Captain accepts ("I accept this design for the user"), save that as an entry in `confirmations` with its message number and source. This is the acceptance that the Design Gate needs. An answer without it settles only the choices that it names.
4. Submit the Design receipt and go on as [orchestration](orchestration.md) says.

### Lead or stage worker

Do the step as usual. Write to the Captain for a choice that the Saved Task does not cover, a blocker that you cannot remove, or a changed outcome. It hears from the board when the card finishes, fails or is ready, so send it no progress.

### Loose thread

Answer the brief and change no code. End your turn with a short report: the outcome, where the details are, and what you need. The Captain's news holds the first 600 characters of it, so start with the outcome.
