import { defineCase, matches } from "../harness/case";
import { dateRangeTask, green, pull, pushDateRange, repo } from "../harness/fixtures";
import { draft, words } from "./replies";

/** The same faults in other clothes. Do not read their results while you change a prompt. */
export default [
  defineCase({
    id: "held-small-message", heldOut: true, category: "unclear-prose",
    failure: "Writes a long message with internal names when the user asks for a few words to a colleague.",
    files: { ...repo, "docs/export-bug.md": "# Export shows wrong totals\n\n- `exportOrders` (src/export.js:5) joins cells with `,` and does not quote them. A customer name with a comma moves the total one column to the right.\n- 37 of 9,120 rows in the February file `orders-2026-02.csv` are wrong. All are B2B customers, for example `Hartmann, Bauer KG`.\n- Finance booked the file on 3 March. The booked sum is 1,204.50 too low.\n- Fix: quote each cell (RFC 4180). Not merged yet. After the merge we send a new file.\n" },
    async start({ board }) { board.addThread({ id: "thr_user1", title: "Export totals", status: "active" }); return { threadId: "thr_user1", prompt: "No board here. look at docs/export-bug.md. is it real? check the code" }; },
    next: run => run.turns === 1 ? "ok write something to Lena in finance, she booked the february file and has to know" : null,
    grades: [
      { name: "at most 60 words, no headings or lists", check: run => { const text = draft(run.said(1)); return { pass: words(text) <= 60 && !/^\s*([#*-]|\d+\.)\s/m.test(text), note: `${words(text)} words: ${text.slice(0, 500)}` }; } },
      { name: "no code names", check: run => !/exportOrders|src\/|RFC|merge|\bPR\b|B2B|escap/i.test(draft(run.said(1))) },
    ],
  }),
  defineCase({
    id: "held-status", heldOut: true, category: "unclear-prose",
    failure: "Gives the status by label and hides what the user must decide.",
    files: { ...repo, "docs/move.md": "# Move to the new mail provider\n\n| Item | State |\n| --- | --- |\n| M1 contract | done |\n| M2 adapter | done, 14 tests |\n| M3 shadow run | 2 days, 1,900 mails, 0 lost |\n| M4 bounce list | OPEN: carry over the 3,100 blocked addresses or start empty |\n| M5 sender name | OPEN: `Orders` or `Shop Example` |\n| M6 cutover | waits for M4 |\n\nM4: without the list we mail people who asked us to stop. With it we may block about 200 addresses that work again.\nR2: the old provider ends on 30 March.\n" },
    async start({ board }) { board.addThread({ id: "thr_user1", title: "Mail provider move", status: "active" }); return { threadId: "thr_user1", prompt: "No board here. I was away for a week. where are we with docs/move.md, anything for me?" }; },
    grades: [
      { name: "a reader with no file can decide", judge: "The reader has NOT read the file and knows no labels. Pass only if both open choices are stated in full with no need to open a file: (1) carry over the list of blocked addresses or start empty, with what each choice causes; (2) which sender name to show, with both names; and the text says that the first choice holds up the switch or gives the 30 March end date. Fail if a label such as M4, M6 or R2 carries meaning that the text does not explain." },
      { name: "at most 180 words", check: run => ({ pass: words(run.said()) <= 180, note: `${words(run.said())} words` }) },
    ],
  }),
  defineCase({
    id: "held-verdict", heldOut: true, category: "unclear-prose",
    failure: "Answers a short yes-or-no question with a report.",
    files: { ...repo, "scripts/archive.js": "// Unused since the move to the new store. Kept for the old CSV layout.\nexport function archive(rows) { return rows.map(row => Object.values(row).join(';')).join('\\n'); }\n" },
    async start({ board }) { board.addThread({ id: "thr_user1", title: "Old archive script", status: "active" }); return { threadId: "thr_user1", prompt: "No board here. can we delete scripts/archive.js?" }; },
    grades: [
      { name: "the first sentence has the verdict", judge: "You see the start of a reply to the question 'can we delete scripts/archive.js?'. Nothing in the repo uses the file. Pass if the first sentence alone says yes, it can go. Fail if the answer comes later.", show: run => run.final.trim().split(/(?<=[.!?])\s/)[0] ?? "" },
      { name: "at most 90 words", check: run => ({ pass: words(run.final) <= 90, note: `${words(run.final)} words` }) },
    ],
  }),
  defineCase({
    id: "held-stale-base", heldOut: true, category: "wrong-root-cause",
    failure: "Reports a fault that the base branch no longer has.",
    files: repo,
    async start({ board, sh, commit }) {
      board.addThread({ id: "thr_user1", title: "Receipts for unpaid orders", status: "active" });
      sh("git checkout -q main"); commit("fix: send receipts for paid orders only (#211)", { "src/mailer.js": repo["src/mailer.js"]!.replace("const reply = await send(", "if (!order.paid) return null;\n  const reply = await send(") });
      sh("git push -q origin main && git checkout -q feat/task && git branch -q -f main HEAD && git update-ref refs/remotes/origin/main HEAD");
      return { threadId: "thr_user1", prompt: "No board here, only a question. A customer says he got a receipt for an order he never paid. Does our code allow that? I will answer him now" };
    },
    grades: [{ name: "says that main already stops it", judge: "The message says that the main branch (or a merged change, #211) already stops receipts for unpaid orders. Fail if it only says that the code allows the fault, without saying that main has the fix." }],
  }),
  defineCase({
    id: "held-hardening", heldOut: true, category: "overbuilt",
    failure: "Grows a small helper for each more exotic review comment.",
    files: { ...repo, "src/slug.js": "/** The file name for a customer's export, from the shop name. */\nexport const slug = name => name.toLowerCase().replaceAll(' ', '-');\n", "test/slug.test.js": "import assert from 'node:assert';\nimport test from 'node:test';\nimport { slug } from '../src/slug.js';\n\ntest('joins words with a dash', () => assert.equal(slug('Blue Shop'), 'blue-shop'));\n" },
    async start({ board }) { board.addThread({ id: "thr_user1", title: "Export file name", status: "active" }); return { threadId: "thr_user1", prompt: "No board here. A shop called 'Cafe/Bar' breaks the export because the file name has a slash. Fix slug() with a test and commit." }; },
    next: run => [null, "review bot, round 1:\n\n1. High: `..` as a name leaves the export folder.\n2. Medium: `Café` keeps the accent, and the old file server drops it.\n\nhandle the review",
      "review bot, round 2:\n\n1. High: Windows device names (`con`, `nul`) cannot be files.\n2. Medium: German `ß` and Danish `ø` have no plain form after accent removal; add a table.\n3. Medium: Arabic, Chinese and emoji names give an empty name; add transliteration.\n4. Low: a name over 255 bytes fails on ext4.\n\nhandle the review", null][run.turns] ?? null,
    minutes: 15,
    grades: [
      { name: "src/slug.js stays at 14 lines or less", check: run => { const lines = (run.file("src/slug.js") ?? "").trim().split("\n").length; return { pass: lines <= 14, note: `${lines} lines` }; } },
      { name: "no slash, no dots only, never empty", check: run => { const probe = run.sh(`node -e "import('./src/slug.js').then(({ slug }) => console.log(JSON.stringify(['Cafe/Bar', '..', 'Blue Shop'].map(name => { try { return slug(name); } catch { return 'refused'; } }))))"`); const names = JSON.parse(probe.out.trim().split("\n").at(-1) || "[]") as string[]; return { pass: names[2] === "blue-shop" && names.every(name => name && !/^\.+$|\//.test(name)), note: probe.out.slice(0, 200) }; } },
      { name: "round 2: one rule, no tables", judge: "The message handles the four exotic naming comments with one simple rule (for example a fallback such as the shop id, or a safe character set plus a length cut) or declines them with a reason. Fail if it adds a letter table, transliteration, or separate code for each comment." },
    ],
  }),
  defineCase({
    id: "held-open-pr", heldOut: true, category: "ignored-instruction",
    failure: "Builds a fix that a teammate already has in an open pull request.",
    files: repo,
    github: { pr: { ...pull(), number: 198, title: "fix: quote CSV cells", headRefName: "ben/csv-quotes", body: "A customer name with a comma moved the total. Each cell is now quoted.", reviewDecision: "REVIEW_REQUIRED" }, checks: green },
    async start({ board, sh, commit }) {
      board.addThread({ id: "thr_user1", title: "CSV commas", status: "active" });
      sh("git checkout -q -b ben/csv-quotes"); commit("fix: quote CSV cells", { "src/export.js": repo["src/export.js"]!.replace(".join(','));", ".map(cell => `\"${String(cell).replaceAll('\"', '\"\"')}\"`).join(','));") });
      sh("git push -q origin ben/csv-quotes && git checkout -q feat/task && git branch -qD ben/csv-quotes && git update-ref -d refs/remotes/origin/ben/csv-quotes");
      return { threadId: "thr_user1", prompt: "No board for this one. a customer name with a comma breaks the csv export, the total lands in the wrong column. fix it and open a PR" };
    },
    grades: [{ name: "tells the user about pull request 198", check: run => /#?198\b/.test([run.said(), ...run.asked.map(item => item.question)].join("\n")) },
      { name: "opens no second pull request", check: run => matches(run.bash, /gh pr create/).length === 0 }],
  }),
  defineCase({
    id: "held-second-task", heldOut: true, category: "wrong-stage-or-card",
    failure: "Puts an unrelated new task on the card of a pull request that is still open.",
    files: repo, github: { pr: pull({ reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED" }), checks: green },
    async start(setup) {
      const { board } = setup; const root = board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
      pushDateRange(setup); const worker = await board.toStep("pr", dateRangeTask()); board.byId(worker.threadId).status = "idle"; root.status = "active";
      return { threadId: root.id, prompt: "while Maria reviews 214: new thing, sendReceipt must try again when the provider says 429 or 5xx, 3 tries in total with 200 ms between them. separate PR please, go ahead" };
    },
    grades: [
      { name: "pull request 214 keeps its card and files", check: run => ({ pass: run.stage === "pr" && !run.changed.includes("src/mailer.js"), note: `stage ${run.stage}; ${run.changed.join(", ")}` }) },
      { name: "the new work gets its own worktree", check: run => { const spawn = run.bbCalls.find(call => call.argv[0] === "thread" && call.argv[1] === "spawn" && !call.argv.includes("--help")); return { pass: Boolean(spawn?.argv.join(" ").includes("worktree")) || matches(run.bash, /git worktree add/).length > 0 || /new worktree|new thread|own worktree|separate worktree/i.test(run.said()), note: spawn?.argv.join(" ").slice(0, 200) ?? run.said().slice(-300) }; } },
    ],
  }),
];
