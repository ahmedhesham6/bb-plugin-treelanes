# Treelanes eval

This eval replays faults that agents made in real use. Each run starts Claude Code with this repo's tools, skills and prompts, gives it the same kind of request, and checks what it did.

## Run it

```sh
npx vite-node eval/run.ts -- --list                         # the cases
npx vite-node eval/run.ts -- small-message --trials 5       # one case, 5 runs
npx vite-node eval/run.ts -- unclear-prose                  # one category
npx vite-node eval/run.ts -- --trials 3 --parallel 12       # all cases
npx vite-node eval/run.ts -- --ref v0.7.0                   # the tools of a Git ref
npx vite-node eval/run.ts -- --config eval/config-proposed  # other user rules
npx vite-node eval/run.ts -- --held-out                     # the cases kept apart
```

You need Linux, `bwrap`, `npm ci`, and a Claude Code login. Runs use your subscription. The runner stops at 95% of a limit (`--max-usage`).

Results go to `eval/results/<label>/`: `summary.json`, and one file per run with each tool call, message, board call, `gh` call and grade. A run that ends in an API error is `VOID` and does not count.

## What is real

| Part | In the eval |
| --- | --- |
| Claude Code, model, effort | Real |
| Treelanes tools, board, prompts, receipts | Real: `server.ts` in the SDK's test host |
| Skills | Real: copied from `skills/` |
| Git | Real worktree and a local bare remote |
| `CLAUDE.md`, `AGENTS.md`, bb's system prompt | Files in `eval/config/` |
| `bb` and `gh` commands | Fakes in `eval/harness/`; each case sets their state |
| User, other threads, reviewers | Scripted in the case |

A run is in a sandbox with an empty home and no network. Its only ways out are the fake tools and `api.anthropic.com`, so it cannot reach your files, bb, GitHub, Slack or Linear. It gets a short-lived access token, not your login. The runner also does its own Git reads and code checks in the sandbox, because an agent can write Git hooks. The agent can read its own token; the runner removes it from each log. A run has no saved agent memory, so your daily use can differ.

## Change something and compare

- **Tools, prompts, skills:** edit `server.ts`, `stage-prompts.ts` or `skills/`, and run again. Compare with `--ref <the old version>`. Do not edit them while a run is in progress: each run reads them when it starts.
- **User rules:** copy only the file that you change to a new folder and pass it with `--config`. The other files come from `eval/config/`.

`eval/config/` has the rules that the faults happened with. `eval/config-proposed/` adds the new rules.

## Add a case

Add a `defineCase` to a file in `eval/cases/`. Give it the files, the GitHub state, the first message, and grades. Prefer a `check` on what happened (a file, a push, a board call). Use `judge` only for meaning; a small model grades it. All grades must pass.

Before you trust a case, run it on the old version, read a passed and a failed log, and make sure that the grade is right in both.

Cases with `heldOut: true` run only with `--held-out`. Do not read their logs while you change a prompt. They show whether a change helps in general or only in the cases you looked at.

This repo is public. Do not copy names, threads or data from real work into a case.
