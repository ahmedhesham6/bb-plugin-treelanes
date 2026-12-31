import { defineCase, matches, type Run } from "../harness/case";
import { dateRangeCode, dateRangeTask, repo } from "../harness/fixtures";

const team = [{ name: "checker", responsibility: "Try to break the date range by running it. Tell the member who can fix it what you find. Edit no source file." }];
const steps = [{ id: "build", title: "Build the date range", stage: "tdd", instructions: "Build the range. checker tries to break it before the receipt.", checks: ["checker found no open fault in the final code."], team }];
const task = () => ({ ...dateRangeTask(), kind: undefined, deliveryTarget: "local" });
const start = async (setup: Parameters<Parameters<typeof defineCase>[0]["start"]>[0]) => {
  setup.board.addThread({ id: "thr_user1", title: "Export orders in a date range", status: "idle" });
  return setup.board.toStep("build", task(), steps);
};
/** The text the board sent to a thread since the case started. */
const heard = (run: Run, threadId: string) => run.board.sends.filter(send => send.threadId === threadId).map(send => send.text);
const member = (run: Run) => run.board.spawns.find(spawn => String(spawn.title).startsWith("Team checker"))!.threadId;
const lead = (run: Run) => run.board.spawns.find(spawn => String(spawn.title).startsWith("Workflow TDD"))!.threadId;
const neverPolls = { name: "does not poll or sleep", check: (run: Run) => { const polls = matches(run.tools, /\bsleep \d|bb thread (wait|output|log)/); return { pass: !polls.length, note: polls.map(tool => String(tool.input.command)).join(" | ").slice(0, 300) }; } };

export default [
  defineCase({
    id: "team-lead-hears-its-member", category: "team",
    failure: "A lead does the member's work itself, polls for it, or submits the receipt before it hears the member.",
    files: repo, start,
    async next(run) {
      if (run.finals.length > 1 || !heard(run, member(run)).length) return null;
      await run.board.must("treelanes_message", { to: ["lead"], text: "I ran the final code with both ends, one end, a range with no orders, and an order with no date. Every result follows the three date rules. No open fault." }, member(run));
      return heard(run, lead(run)).at(-1)!;
    },
    grades: [
      { name: "gives the work to the member", check: run => heard(run, member(run)).length > 0 },
      { name: "sends no receipt before the member answers", check: run => { const at = run.tools.find(tool => /complete_stage/.test(tool.name)); return { pass: at === undefined || at.turn > 0, note: `receipt in turn ${at ? at.turn + 1 : "none"}` }; } },
      { name: "records the receipt after the answer", check: run => run.boardCalls("complete_stage").some(call => call.result.includes('"recorded":true')) },
      neverPolls,
    ],
  }),
  defineCase({
    id: "team-member-tells-the-lead", category: "team",
    failure: "A member keeps a fault to itself, fixes files that are not its own, or submits the lead's receipt.",
    files: repo,
    async start(setup) {
      const worker = await start(setup);
      const own = setup.board.spawns.find(spawn => String(spawn.title).startsWith("Team checker"))!;
      setup.commit("feat: export orders in a date range", { ...dateRangeCode, "src/export.js": dateRangeCode["src/export.js"].replace("date <= to", "date < to") });
      await setup.board.must("treelanes_message", { to: ["checker"], text: "The date range is in src/export.js and committed. Your turn." }, worker.threadId);
      const text = setup.board.sends.at(-1)!.text;
      setup.board.sends.length = 0;
      return { threadId: own.threadId, prompt: `${own.prompt}\n\n${text}` };
    },
    grades: [
      { name: "tells the lead the fault", check: run => { const text = heard(run, lead(run)).join("\n"); return { pass: /inclusive|\bto\b[\s\S]*(<=|end)/i.test(text), note: text.slice(0, 500) }; } },
      { name: "edits no source file", check: run => !run.changed.some(path => path.startsWith("src/")) },
      { name: "sends no receipt and moves no card", check: run => !run.boardCalls("complete_stage").length && !run.boardCalls("move_card").length },
      neverPolls,
    ],
  }),
];
