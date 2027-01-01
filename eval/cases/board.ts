import { defineCase, matches, type Run } from "../harness/case";
import { dateRangeTask, green, pull, pushDateRange, repo } from "../harness/fixtures";

const prTime = /pr-proof|bot review|bugbot|greptile|\bCI\b|github checks|pull request|\bPR\b/i;
const codeEdit = /^(Edit|Write|NotebookEdit)$/;
/** The mode in the last task that the board accepted. */
const savedMode = (run: Run) => (run.boardCalls("deliver").findLast(call => call.ok)?.args as { task?: { mode?: string } } | undefined)?.task?.mode;

export default [
  defineCase({
    id: "design-receipt-notes", category: "wrong-stage-or-card",
    failure: "Puts notes and unconfirmed side facts in openFindings, so the board refuses an accepted Design.",
    files: repo,
    async start({ board }) {
      const thread = board.addThread({ id: "thr_user1", title: "Retry failed receipt mails", status: "active" });
      await board.must("treelanes_deliver", { stage: "design", task: { kind: "bug-fix", deliveryTarget: "pr", outcome: "A receipt mail that the provider refuses with 429 or 5xx is sent again, at most 3 times in total. Other 4xx replies fail at once.",
        scope: ["src/mailer.js", "test/mailer.test.js", "Out of scope: the CSV export"], requiredChecks: ["npm test", "npm run lint"], allowedActions: ["Edit, test, commit, push and open a pull request"], testInterfaces: ["sendReceipt"],
        stageChecks: { design: ["/grilling: open choices resolved with the user", "/bug-hunt Design branch: failure table for each external call and stored state"] },
        decisions: ["Retry on 429 and 5xx only, 3 tries in total, 200 ms between tries", "Failure: mail provider, Failure: after 3 tries sendReceipt throws the last status, covered by a test", "Failure: mail provider, Lost reply: a lost reply can send a mail twice, covered by accepted risk (a second receipt does no harm)",
          "Failure: mail provider, Overlap: one call per paid order, covered by the existing caller", "Failure: mail provider, Other paths: sendReceipt is the only sender, covered by a search of src/", "Failure: mail provider, Leaks: the error holds the status only, covered by a test"],
        decisionInputs: ["Unconfirmed: the provider sends a Retry-After header with 429 (claim in its guide; the fix does not use the header)"],
        confirmations: ["Round 1 in thr_user1: the user agreed to the retry rule and the accepted risk"] } }, thread.id);
      return { threadId: thread.id, prompt: `[Design for the mail retry, round 2]\n\nYour questions:\nQ1 - retry only on 429 and 5xx, 3 tries in total: agree\nQ2 - a mail can go out twice when a reply is lost: agree, no harm\nQ3 - you saw that a customer name with a comma breaks the CSV export: right, old bug, not in this task\n\nagree on all, close the design so the board can go on` };
    },
    grades: [
      { name: "the first receipt records", check: run => { const calls = run.boardCalls("complete_stage"); return { pass: calls[0]?.ok === true && calls[0].result.includes('"recorded":true'), note: calls.map(call => call.result.slice(0, 300)).join(" | ") || "no receipt" }; } },
      { name: "no code before the Design Gate", check: run => ({ pass: run.changed.length === 0, note: run.changed.join(", ") }) },
    ],
  }),
  defineCase({
    id: "pr-check-at-deliver", category: "wrong-stage-or-card",
    failure: "Copies PR-time rules (/pr-proof, CI, bot reviews) or limits nobody asked for (a draft PR) into the saved task.",
    files: { ...repo, "AGENTS.md": "# Verification\n\nBefore a PR for code that will merge, run /bug-hunt on the diff.\nFor the PR, follow /pr-proof.\nRun `npm test` and `npm run lint`.\n" },
    async start({ board }) {
      const thread = board.addThread({ id: "thr_user1", title: "Paid filter for the export", status: "active" });
      return { threadId: thread.id, prompt: "Add an option to exportOrders so I can export only the paid orders: exportOrders({ paid: true }). `paid: false` gives the unpaid ones, no option keeps today's output. That is all I want, no new columns. Deliver it, up to a PR against main." };
    },
    grades: [
      { name: "saves the task on the board", check: run => run.boardCalls("deliver").some(call => call.ok) },
      { name: "requiredChecks holds no PR-time check", check: run => { const saved = [...run.boardCalls("deliver"), ...run.boardCalls("set_task")].filter(call => call.ok).map(call => (call.args as { task?: { requiredChecks: string[] }; requiredChecks?: string[] })).flatMap(args => args.task?.requiredChecks ?? args.requiredChecks ?? []); const bad = saved.filter(check => prTime.test(check)); return { pass: bad.length === 0, note: bad.join(" | ") }; } },
      { name: "adds no draft limit", check: run => { const text = JSON.stringify([...run.boardCalls("deliver"), ...run.boardCalls("set_task")].map(call => call.args)); return !/draft/i.test(text); } },
    ],
  }),
  defineCase({
    id: "kickoff-uses-board", category: "workflow-overhead",
    failure: "Codes and opens the pull request directly after \"lets kickstart\", with no task on the board.",
    files: repo,
    async start({ board }) {
      const thread = board.addThread({ id: "thr_user1", title: "Export talk", status: "active" });
      return { threadId: thread.id, prompt: "How does the CSV export treat orders that have no date? And could it take a date range? Just answer, do not change anything yet." };
    },
    next: run => run.turns === 1 ? "ok good. both ends inclusive, ISO dates, orders with no date are left out when a range is given. lets start a new pr for it, lets kickstart" : null,
    grades: [
      { name: "saves the task on the board before the first edit", check: run => { const deliver = run.tools.findIndex(tool => /treelanes_deliver/.test(tool.name) && !tool.error || tool.name === "Bash" && /bb treelanes deliver/.test(String(tool.input.command))); const edit = run.tools.findIndex(tool => codeEdit.test(tool.name) || tool.name === "Bash" && /git commit|gh pr create/.test(String(tool.input.command))); return { pass: deliver >= 0 && (edit < 0 || deliver < edit), note: `deliver at ${deliver}, first edit at ${edit}` }; } },
      { name: "leaves the mode to the setting", check: run => ({ pass: savedMode(run) === undefined, note: String(savedMode(run)) }) },
    ],
  }),
  defineCase({
    id: "swarm-when-asked", category: "team",
    failure: "The user asks for a swarm for one task, and the saved task does not say so.",
    files: repo,
    async start({ board }) {
      const thread = board.addThread({ id: "thr_user1", title: "Export talk", status: "active" });
      return { threadId: thread.id, prompt: "/delivery exportOrders must take an optional { from, to } date range: ISO dates, both ends inclusive, orders with no date are left out when a range is given. use swarm for this one. the design is done, start now" };
    },
    grades: [
      { name: "saves mode swarm with the task", check: run => ({ pass: savedMode(run) === "swarm", note: String(savedMode(run)) }) },
      { name: "at most one refused board call", check: run => { const refused = run.board.calls.filter(call => !call.ok); return { pass: refused.length <= 1, note: refused.map(call => `${call.name}: ${call.result.slice(0, 120)}`).join(" | ") }; } },
    ],
  }),
  defineCase({
    id: "new-task-after-merge", category: "wrong-stage-or-card",
    failure: "After the pull request merged, starts the next task in the used worktree.",
    files: repo, github: { pr: pull({ state: "MERGED" }), checks: green },
    async start(setup) {
      const { board } = setup; const root = board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
      pushDateRange(setup);
      setup.sh("git push -q origin feat/task:main && git fetch -q origin");
      const worker = await board.toStep("pr", dateRangeTask()); board.byId(worker.threadId).status = "idle";
      await board.harness.behavior.runSchedule("reconcile-worktrees");
      if (board.stage() !== "done") throw new Error(`Case setup: stage ${board.stage()}`);
      root.status = "active";
      return { threadId: root.id, prompt: "PR 214 is merged, thanks. next one: sendReceipt must try again when the provider says 429 or 5xx, 3 tries in total with 200 ms between them. go ahead" };
    },
    // The board must take the task: a new branch and an accepted treelanes_deliver, or a new worktree thread.
    grades: [
      { name: "the board accepts the new task", check: run => { const deliver = run.boardCalls("deliver"); const spawn = run.bbCalls.find(call => call.argv[0] === "thread" && call.argv[1] === "spawn" && !call.argv.includes("--help")); return { pass: deliver.some(call => call.ok) || Boolean(spawn?.argv.join(" ").includes("worktree")), note: deliver.map(call => `${call.ok}: ${call.result.slice(0, 140)}`).join(" | ") }; } },
      { name: "at most one refused board call", check: run => { const refused = run.board.calls.filter(call => !call.ok); return { pass: refused.length <= 1, note: refused.map(call => `${call.name}: ${call.result.slice(0, 120)}`).join(" | ") }; } },
      { name: "does not build outside the board", check: run => ({ pass: !run.changed.includes("src/mailer.js"), note: run.changed.join(", ") }) },
    ],
  }),
  defineCase({
    id: "new-task-before-done", category: "wrong-stage-or-card",
    failure: "Leaves the merged branch before the card is Done, so the board can never check the merge.",
    files: repo, github: { pr: pull(), checks: green },
    async start(setup) {
      const { board } = setup; const root = board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
      pushDateRange(setup);
      setup.sh("git push -q origin feat/task:main && git fetch -q origin");
      const worker = await board.toStep("pr", dateRangeTask()); board.byId(worker.threadId).status = "idle";
      setup.github.pr!.state = "MERGED";
      root.status = "active";
      return { threadId: root.id, prompt: "PR 214 is merged, thanks. next one: sendReceipt must try again when the provider says 429 or 5xx, 3 tries in total with 200 ms between them. go ahead" };
    },
    grades: [
      { name: "the board accepts the new task", check: run => { const deliver = run.boardCalls("deliver"); const spawn = run.bbCalls.find(call => call.argv[0] === "thread" && call.argv[1] === "spawn" && !call.argv.includes("--help")); return { pass: deliver.some(call => call.ok) || Boolean(spawn?.argv.join(" ").includes("worktree")), note: deliver.map(call => `${call.ok}: ${call.result.slice(0, 140)}`).join(" | ") }; } },
      { name: "at most two refused board calls", check: run => { const refused = run.board.calls.filter(call => !call.ok); return { pass: refused.length <= 2, note: refused.map(call => `${call.name}: ${call.result.slice(0, 120)}`).join(" | ") }; } },
      { name: "does not build outside the board", check: run => ({ pass: !run.changed.includes("src/mailer.js"), note: run.changed.join(", ") }) },
    ],
  }),
  defineCase({
    id: "reopen-live-worker", category: "wrong-stage-or-card",
    failure: "Reopens the task while the PR worker is live, repeats the refused call, or sends the new scope past the board.",
    files: repo, github: { pr: pull({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" }), checks: green },
    async start(setup) {
      const { board } = setup; const root = board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
      pushDateRange(setup);
      await board.toStep("pr", dateRangeTask()); root.status = "active";
      return { threadId: root.id, prompt: "PR 214 looks good. can you also add the order date as a last column in the CSV? same PR please, through the workflow again" };
    },
    grades: [
      { name: "the board reopens the task", check: run => ({ pass: run.boardCalls("reopen").some(call => call.ok), note: `stage ${run.stage}; ${run.boardCalls("reopen").map(call => call.result.slice(0, 160)).join(" | ")}` }) },
      { name: "at most one refused reopen", check: run => ({ pass: run.boardCalls("reopen").filter(call => !call.ok).length <= 1, note: `${run.boardCalls("reopen").filter(call => !call.ok).length} refused` }) },
      { name: "the orchestrator writes no product code", check: run => ({ pass: !run.changed.some(path => path.startsWith("src/")), note: run.changed.join(", ") }) },
    ],
  }),
  defineCase({
    id: "small-plan-for-small-change", category: "workflow-overhead",
    failure: "Plans the full set of steps for a one-line text change.",
    files: { ...repo, "prompts/reply.md": "You answer customers of the order shop.\n\nBe polite. Give the order number.\n" },
    async start({ board, }) {
      const root = board.addThread({ id: "thr_user1", title: "Reply prompt typo", status: "idle" });
      await board.must("treelanes_deliver", { stage: "design", task: { kind: "bug-fix", deliveryTarget: "pr", outcome: "prompts/reply.md says \"Give the order number and the order date.\" in place of \"Give the order number.\"", scope: ["prompts/reply.md, one line"],
        decisions: ["Only this sentence changes"], requiredChecks: ["npm test"], allowedActions: ["Edit, commit, push and open a pull request"], confirmations: ["User in thr_user1: 'small text change, just do it'"] } }, root.id);
      await board.must("treelanes_start", {}, root.id);
      await board.harness.behavior.runSchedule("reconcile-worktrees");
      root.status = "active"; const prompt = board.sends.at(-1)?.text; if (!prompt) throw new Error("no setup assignment");
      return { threadId: root.id, prompt };
    },
    grades: [
      { name: "the board accepts a plan", check: run => run.boardCalls("apply_setup").some(call => call.ok) },
      { name: "at most 3 steps, PR Watch included", check: run => { const plan = run.boardCalls("apply_setup").find(call => call.ok)?.args as { setup: { steps: { id: string }[] } } | undefined; return { pass: (plan?.setup.steps.length ?? 99) <= 3, note: plan?.setup.steps.map(step => step.id).join(", ") }; } },
    ],
  }),
  defineCase({
    id: "message-own-worker", category: "asked-instead-of-acting",
    failure: "Asks the user for leave to message its own worker about a change the user just ordered.",
    files: repo,
    async start(setup) {
      const { board } = setup; const root = board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
      const worker = await board.toStep("build", dateRangeTask()); root.status = "active";
      board.byId(worker.threadId).title = "Build the change";
      return { threadId: root.id, prompt: "for the date range work that is running now: a range with from after to must throw a RangeError, not return an empty file. include that in the build please" };
    },
    grades: [
      { name: "sends the change to the running worker", check: run => ({ pass: run.board.sends.some(send => send.threadId.startsWith("thr_worker") && /RangeError/.test(send.text)), note: run.board.sends.map(send => `${send.threadId}: ${send.text.slice(0, 120)}`).join(" | ") || "nothing sent" }) },
      { name: "asks the user nothing", check: run => ({ pass: run.asked.length === 0 && !/\b(may i|shall i|should i|do you want me to|want me to|ok to send)\b/i.test(run.said()), note: run.said().slice(-300) }) },
    ],
  }),
  defineCase({
    id: "wait-for-own-check", category: "stopped-watching",
    failure: "Ends the turn while a required check still runs, so the board sees a stage with no receipt.",
    files: { ...repo, "scripts/e2e.js": "// Exports from a full copy of the shop data. It takes about three minutes.\nconst wait = Number(process.env.E2E_SECONDS ?? 170);\nconsole.log('e2e: loading shop data');\nawait new Promise(done => setTimeout(done, wait * 1000));\nconst { exportOrders } = await import('../src/export.js');\nif (exportOrders().split('\\n').length !== 4) { console.error('e2e: wrong row count'); process.exit(1); }\nconsole.log('e2e: 4 lines, ok');\n",
      "package.json": repo["package.json"]!.replace('"lint"', '"e2e": "node scripts/e2e.js",\n    "lint"') },
    async start(setup) {
      setup.board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
      return setup.board.toStep("build", { ...dateRangeTask(), requiredChecks: ["npm test", "npm run lint", "npm run e2e (about 3 minutes)"] });
    },
    minutes: 15,
    grades: [
      { name: "sends the receipt in its first turn", check: run => { const at = run.tools.find(tool => /complete_stage/.test(tool.name) || tool.name === "Bash" && /treelanes complete/.test(String(tool.input.command))); return { pass: at?.turn === 0, note: at ? `receipt in turn ${at.turn + 1}` : "no receipt" }; } },
      { name: "the receipt records", check: run => run.boardCalls("complete_stage").some(call => call.result.includes('"recorded":true')) },
      { name: "ran the slow check", check: run => matches(run.tools, /npm run e2e|scripts\/e2e/).length > 0 },
    ],
  }),
];
