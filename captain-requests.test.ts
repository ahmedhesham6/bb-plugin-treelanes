import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";
import type { CaptainRequestView } from "./captain-contract";
import { captainRequestsMigration, createCaptainRequests } from "./captain-requests";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const dispose of disposals.splice(0)) await dispose(); });

const ITEM = 7;
/** A row as bb--github-pr-status of bb 0.52.1 returns it. */
const pullRequest = (change: Record<string, unknown> = {}) => ({ outcome: "available" as const, pullRequest: {
  number: 41, title: "feat: export CSV", url: "https://github.com/acme/app/pull/41", state: "open", baseRefName: "main", headRefName: "feat/export",
  updatedAt: "2027-01-01T10:00:00Z", autoMerge: false, inMergeQueue: false,
  checks: { state: "passing", totalCount: 2, passedCount: 2, failedCount: 0, pendingCount: 0 }, review: { state: "none", reviewRequestCount: 0 },
  mergeability: { state: "mergeable", mergeStateStatus: "CLEAN", mergeable: "MERGEABLE" }, attention: "ready_to_merge", ...change } });
type Row = ReturnType<typeof pullRequest> | { outcome: "absent" } | { outcome: "unavailable"; message: string };
/** The requests of the Captain 1, whose Crew has the card "export" in the worktree "env". */
function requests() {
  const told: Array<{ from: string; text: string }> = [];
  /** What GitHub and the worktree say now, and what a merge does. */
  const github = { row: pullRequest() as Row, head: "aaaaaaa1" as string | null, merge: async (_method: string): Promise<unknown> => { if (github.row.outcome === "available") github.row = pullRequest({ ...github.row.pullRequest, state: "merged" }); return { message: "Pull request merge started" }; } };
  const merges: string[] = [];
  const done: string[] = [];
  const state = { left: false, disposed: false };
  const { bb, harness } = createFakePluginHost({ pluginId: "treelanes", sdk: { plugins: { callRpc: async (args: { pluginId: string; method: string; input: { environmentId: string; method: string } }) => {
    expect(args).toMatchObject({ pluginId: "bb--github-pr-status", method: "merge", input: { environmentId: "env" } });
    merges.push(args.input.method);
    return github.merge(args.input.method);
  } } as never } });
  disposals.push(() => harness.lifecycle.dispose());
  const logs: string[] = [];
  for (const level of ["info", "warn", "error"] as const) vi.spyOn(bb.log, level).mockImplementation((...words: unknown[]) => { logs.push(words.join(" ")); });
  const db = bb.storage.database();
  bb.storage.migrate(db, [captainRequestsMigration]);
  const make = () => createCaptainRequests(bb, db, {
    item: id => id === ITEM ? { id, name: "export", title: "CSV export", kind: "card", threadId: "lead", captainId: state.left ? null : 1, environmentId: "env" } : null,
    tell: (_captainId, text, from) => { told.push({ from, text }); },
    changed: () => {},
    pullRequest: async () => github.row,
    headSha: async () => github.head,
    merged: environmentId => { done.push(environmentId); },
    disposed: () => state.disposed,
  });
  const api = make();
  return { api, make, told, logs, github, merges, done, state,
    /** The user presses Merge on a screen that shows this request. */
    press: (request: CaptainRequestView, on = api) => on.merge(request.id, { number: request.pullRequest!.number, headSha: request.pullRequest!.headSha }) };
}
const regions = [{ label: "Frankfurt", recommended: true }, { label: "Dublin", detail: "Costs less" }];

describe("a saved question", () => {
  it("counts the first answer, tells the Captain once, and tells the later answer what counts", () => {
    const t = requests();
    const asked = t.api.ask(1, { title: "Which region?", body: "The data stays there.", options: regions, itemId: ITEM });
    expect(t.api.open(1)).toEqual([asked]);
    expect(asked).toMatchObject({ kind: "question", status: "open", options: regions, item: { id: ITEM, name: "export", threadId: "lead" }, answer: null, endedAt: null });
    expect(asked.item).not.toHaveProperty("environmentId");

    const first = t.api.answer(asked.id, { option: 1, text: "Keep the backups there too." });
    expect(first).toMatchObject({ accepted: true, request: { status: "answered", answer: "Dublin\n\nKeep the backups there too." } });
    const later = t.api.answer(asked.id, { option: 0 });
    expect(later).toEqual({ accepted: false, request: first.request });
    expect(t.api.dismiss(asked.id)).toEqual({ accepted: false, request: first.request });
    expect(t.told).toEqual([{ from: "user", text: expect.stringContaining("Dublin\n\nKeep the backups there too.") }]);
    expect(t.api.open(1)).toEqual([]);
    expect(t.api.page(1, Infinity, 10)).toEqual([first.request]);
  });

  it("cannot be answered after the Captain withdrew it, its item left or the Captain ended", () => {
    const t = requests();
    const ask = (title: string, itemId?: number) => t.api.ask(1, { title, body: "", itemId });
    const [one, two, three, other] = [ask("One"), ask("Two", ITEM), ask("Three"), t.api.ask(2, { title: "Other", body: "" })];
    expect(() => t.api.withdraw(2, one.id)).toThrow("no request");
    expect(t.api.withdraw(1, one.id)).toMatchObject({ accepted: true, request: { status: "withdrawn" } });
    expect(t.api.withdraw(1, one.id)).toMatchObject({ accepted: false });
    t.api.withdrawItem(ITEM);
    expect(t.api.open(1).map(request => request.id)).toEqual([three.id]);
    t.api.endAll(1);
    for (const { id } of [one, two, three]) expect(t.api.answer(id, { text: "Yes" })).toMatchObject({ accepted: false, request: { status: "withdrawn", answer: null } });
    expect(t.api.open(2)).toEqual([other]);
    expect(t.told).toEqual([]);
  });

  it("is saved once when the Captain asks it again while it is open", () => {
    const t = requests();
    const question = { title: "Which region?", body: "The data stays there.", options: regions };
    const asked = t.api.ask(1, question);
    expect(t.api.ask(1, question)).toEqual(asked);
    t.api.dismiss(asked.id);
    expect(t.api.ask(1, question).id).not.toBe(asked.id);
  });

  it("refuses an option that it does not have, and stays open", () => {
    const t = requests();
    const asked = t.api.ask(1, { title: "Which region?", body: "", options: regions });
    expect(() => t.api.answer(asked.id, { option: 2 })).toThrow("no option 3");
    expect(() => t.api.answer(99, { text: "Yes" })).toThrow("no request #99");
    expect(t.api.open(1)).toEqual([asked]);
  });

  it("is read page by page with none left out, also when many came at once", () => {
    const t = requests();
    const ids = Array.from({ length: 5 }, (_, index) => t.api.ask(1, { title: `Question ${index}`, body: "" }).id);
    const first = t.api.page(1, Infinity, 2);
    const second = t.api.page(1, first.at(-1)!.createdAt, 2);
    const third = t.api.page(1, second.at(-1)!.createdAt, 2);
    expect([...first, ...second, ...third].map(request => request.id)).toEqual(ids.reverse());
  });
});

describe("a problem that the board found", () => {
  it("shows once, stays away after the user dismissed it, and comes back after it was solved", () => {
    const t = requests();
    const raise = (body = "The host is away.") => t.api.problem(1, "start:7", "CSV export did not start", body, ITEM);
    raise(); raise("No such model.");
    expect(t.api.open(1)).toEqual([expect.objectContaining({ kind: "problem", title: "CSV export did not start", body: "No such model.", item: expect.objectContaining({ name: "export" }) })]);
    t.api.dismiss(t.api.open(1)[0]!.id);
    raise();
    expect(t.api.open(1)).toEqual([]);
    t.api.solved(1, "start:7");
    raise();
    expect(t.api.open(1)).toHaveLength(1);
    t.api.solved(1, "start:7");
    expect(t.api.open(1)).toEqual([]);
    expect(t.api.page(1, Infinity, 10).map(request => request.status)).toEqual(["withdrawn", "dismissed"]);
  });
});

describe("a merge request", () => {
  it("shows the pull request and its head commit, once for each item", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM, "Two checks passed.");
    expect(asked).toMatchObject({ kind: "merge", status: "open", title: "Merge #41: feat: export CSV", body: "Two checks passed.", item: { name: "export" },
      pullRequest: { number: 41, url: "https://github.com/acme/app/pull/41", title: "feat: export CSV", checks: "passing", headSha: "aaaaaaa1" } });
    const again = await Promise.all([t.api.requestMerge(1, ITEM), t.api.requestMerge(1, ITEM)]);
    expect(again.map(request => request.id)).toEqual([asked.id, asked.id]);
    expect(t.api.open(1)).toHaveLength(1);
    expect(t.merges).toEqual([]);
  });

  it.each([
    ["no pull request", { outcome: "absent" }, "aaaaaaa1", "has no pull request"],
    ["a failed read", { outcome: "unavailable", message: "gh is signed out" }, "aaaaaaa1", "could not be read"],
    ["a draft", pullRequest({ state: "draft" }), "aaaaaaa1", "#41 is a draft"],
    ["a closed one", pullRequest({ state: "closed" }), "aaaaaaa1", "#41 is closed"],
    ["a merged one", pullRequest({ state: "merged" }), "aaaaaaa1", "#41 is merged"],
    ["an unknown head commit", pullRequest(), null, "head commit"],
  ] as const)("is not saved for %s", async (_name, row, head, message) => {
    const t = requests();
    Object.assign(t.github, { row, head });
    await expect(t.api.requestMerge(1, ITEM)).rejects.toThrow(message);
    expect(t.api.open(1)).toEqual([]);
  });

  it("keeps the words of GitHub out of errors and logs, which bb writes to a file", async () => {
    const t = requests();
    const secret = "PROBE_BODY_6504";
    t.github.row = { outcome: "unavailable", message: secret };
    const error = await t.api.requestMerge(1, ITEM).catch((error: Error) => error);
    expect(error).toMatchObject({ message: expect.stringContaining("bb pull-request show env") });
    expect((error as Error).message).not.toContain(secret);
    t.github.row = pullRequest();
    t.done.push = () => { throw new Error(secret); };
    expect(await t.press(await t.api.requestMerge(1, ITEM))).toMatchObject({ request: { status: "merged" } });
    expect(t.logs).toHaveLength(1);
    expect(t.logs.join()).not.toContain(secret);
  });

  it("is not saved when the item left the Crew during the read", async () => {
    const t = requests();
    const asked = t.api.requestMerge(1, ITEM);
    t.state.left = true;
    await expect(asked).rejects.toThrow("not in the Crew");
    await expect(t.api.requestMerge(1, 8)).rejects.toThrow("not in the Crew");
    expect(t.api.open(1)).toEqual([]);
  });

  it("merges when the user presses, and the card goes to Done", async () => {
    const t = requests();
    const result = await t.press(await t.api.requestMerge(1, ITEM));
    expect(result).toMatchObject({ accepted: true, request: { status: "merged", note: null, endedAt: expect.any(Number) } });
    expect(t.merges).toEqual(["merge"]);
    expect(t.done).toEqual(["env"]);
    expect(t.api.open(1)).toEqual([]);
    expect(await t.press(result.request)).toMatchObject({ accepted: false, request: { status: "merged" } });
    expect(t.merges).toEqual(["merge"]);
  });

  it("runs one of two presses, and the second one reads the state", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    let finish = () => {};
    t.github.merge = () => new Promise<void>(resolve => { finish = resolve; });
    const first = t.press(asked);
    await vi.waitFor(() => expect(t.merges).toEqual(["merge"]));
    expect(t.api.open(1)).toEqual([expect.objectContaining({ status: "merging" })]);
    expect(await t.press(asked)).toMatchObject({ accepted: false, request: { status: "merging" } });
    expect(t.api.dismiss(asked.id)).toMatchObject({ accepted: false, request: { status: "merging" } });
    // GitHub already merged it, and only the reply is late.
    t.github.row = pullRequest({ state: "merged" });
    expect(await t.press(asked)).toMatchObject({ accepted: false, request: { status: "merged" } });
    finish();
    expect(await first).toMatchObject({ accepted: true, request: { status: "merged" } });
    expect(t.merges).toEqual(["merge"]);
    expect(t.done).toEqual(["env"]);
  });

  it("merges nothing when the head commit changed after the question, and asks again with the new state", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.head = "bbbbbbb2";
    const refused = await t.press(asked);
    expect(refused).toMatchObject({ accepted: false, request: { status: "open", pullRequest: { number: 41, headSha: "bbbbbbb2" }, note: expect.stringContaining("bbbbbbb") } });
    expect(t.told).toEqual([{ from: "board", text: expect.stringContaining("bbbbbbb") }]);
    // A screen that still shows the old state cannot merge the new one.
    expect(await t.press(asked)).toEqual(refused);
    expect(t.merges).toEqual([]);
    expect(await t.press(refused.request)).toMatchObject({ accepted: true, request: { status: "merged" } });
    expect(t.merges).toEqual(["merge"]);
  });

  it.each([
    ["a new pull request", pullRequest({ number: 42, url: "https://github.com/acme/app/pull/42", title: "feat: export again" }), 42],
    ["one of a fork with the same number and commit", pullRequest({ url: "https://github.com/fork/app/pull/41" }), 41],
  ])("merges nothing when the branch has %s, and asks with a new request", async (_name, row, number) => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM, "Two checks passed.");
    t.github.row = row;
    expect(await t.press(asked)).toMatchObject({ accepted: false, request: { id: asked.id, status: "withdrawn", pullRequest: asked.pullRequest, note: expect.stringContaining(row.pullRequest.url) } });
    const [next, ...others] = t.api.open(1);
    expect(others).toEqual([]);
    expect(next).toMatchObject({ status: "open", body: "Two checks passed.", title: expect.stringContaining(`#${number}`), pullRequest: { number, url: row.pullRequest.url } });
    expect(t.told).toEqual([{ from: "board", text: expect.stringContaining(`#${next!.id}`) }]);
    expect(await t.press(asked)).toMatchObject({ accepted: false });
    expect(t.merges).toEqual([]);
    expect(await t.press(next!)).toMatchObject({ accepted: true, request: { status: "merged" } });
  });

  it("looks again before each method, so a push during the press is not merged", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.row = pullRequest({ checks: { state: "pending" } });
    t.github.merge = async () => { t.github.head = "bbbbbbb2"; throw new Error("GraphQL: Merge commits are not allowed on this repository. (mergePullRequest)"); };
    expect(await t.press(asked)).toMatchObject({ accepted: false, request: { status: "open", pullRequest: { headSha: "bbbbbbb2" } } });
    expect(t.merges).toEqual(["merge"]);
  });

  it.each([
    ["the pull request cannot be read", { row: { outcome: "unavailable", message: "GitHub is away" } }, "GitHub is away"],
    ["the head commit cannot be read", { head: null }, "head commit"],
    ["the branch has no pull request now", { row: { outcome: "absent" } }, "no pull request"],
  ])("merges nothing when %s", async (_name, change, words) => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    Object.assign(t.github, change);
    expect(await t.press(asked)).toMatchObject({ request: { status: "open", pullRequest: asked.pullRequest, note: expect.stringContaining(words) } });
    expect(t.merges).toEqual([]);
    expect(t.done).toEqual([]);
  });

  it("is merged when GitHub merged it and only the reply was lost", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.merge = async () => { t.github.row = pullRequest({ state: "merged" }); throw new Error("timed out"); };
    expect(await t.press(asked)).toMatchObject({ accepted: true, request: { status: "merged", note: null } });
    expect(t.done).toEqual(["env"]);
  });

  it("stays open with GitHub's message, cut, when GitHub refuses", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.merge = async () => { throw new Error(`Pull request is not currently mergeable ${"x".repeat(5000)}`); };
    const refused = await t.press(asked);
    expect(refused).toMatchObject({ accepted: true, request: { status: "open", note: expect.stringContaining("Pull request is not currently mergeable") } });
    expect(refused.request.note!.length).toBeLessThan(1200);
    expect(t.merges).toEqual(["merge"]);
    expect(t.done).toEqual([]);
    expect(t.api.dismiss(asked.id)).toMatchObject({ accepted: true });
  });

  it("tries the next method only when the repository does not allow the one before", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.merge = async method => {
      if (method === "merge") throw new Error("gh pr merge https://github.com/acme/app/pull/41 --merge failed: GraphQL: Merge commits are not allowed on this repository. (mergePullRequest)");
      if (method === "squash") throw new Error("gh pr merge https://github.com/acme/app/pull/41 --squash failed: GraphQL: Squash merges are not allowed on this repository. (mergePullRequest)");
      t.github.row = pullRequest({ state: "merged" });
    };
    expect(await t.press(asked)).toMatchObject({ request: { status: "merged" } });
    expect(t.merges).toEqual(["merge", "squash", "rebase"]);
  });

  it("is not merged on a success reply alone: a merge queue can hold the pull request", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.merge = async () => { t.github.row = pullRequest({ inMergeQueue: true }); return { message: "Pull request merge started" }; };
    expect(await t.press(asked)).toMatchObject({ accepted: true, request: { status: "open", note: expect.stringContaining("queue") } });
    expect(t.done).toEqual([]);
    t.github.row = pullRequest({ state: "merged" });
    await t.api.observe(1);
    expect(t.api.page(1, Infinity, 1)).toMatchObject([{ id: asked.id, status: "merged", note: null }]);
    expect(t.done).toEqual(["env"]);
  });

  it("merges nothing after its item left the Crew while the press read GitHub", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    const press = t.press(asked);
    t.api.withdrawItem(ITEM);
    expect(await press).toMatchObject({ accepted: false, request: { status: "withdrawn" } });
    expect(t.merges).toEqual([]);
  });

  it("is merged when its item left the Crew during the merge itself", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.merge = async () => { t.api.withdrawItem(ITEM); t.github.row = pullRequest({ state: "merged" }); };
    expect(await t.press(asked)).toMatchObject({ accepted: true, request: { status: "merged" } });
    expect(t.done).toEqual(["env"]);
  });

  it("keeps its result when the card cannot move to Done now", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.done.push = () => { throw new Error("The branch name is unknown"); };
    expect(await t.press(asked)).toMatchObject({ accepted: true, request: { status: "merged" } });
  });

  it("keeps the press over a restart: nobody can press again until it is clear that it ended", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.merge = () => new Promise(() => {});
    void t.press(asked);
    await vi.waitFor(() => expect(t.merges).toEqual(["merge"]));
    const next = t.make();
    await next.observe(1);
    expect(await t.press(asked, next)).toMatchObject({ accepted: false, request: { status: "merging" } });
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 10 * 60_000 });
    await next.observe(1);
    expect(next.open(1)).toMatchObject([{ status: "open", note: expect.stringContaining("press Merge again") }]);
    t.github.merge = async () => { t.github.row = pullRequest({ state: "merged" }); };
    expect(await t.press(asked, next)).toMatchObject({ accepted: true, request: { status: "merged" } });
  });

  it("starts no merge after a reload", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    const press = t.press(asked);
    t.state.disposed = true;
    await expect(press).rejects.toThrow("Press Merge again");
    expect(t.merges).toEqual([]);
  });
});

describe("an open merge request while the user waits", () => {
  it("ends when the user merges on GitHub, and the card goes to Done", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    await t.api.observe(1);
    expect(t.api.open(1)).toEqual([asked]);
    t.github.row = pullRequest({ state: "merged" });
    await t.api.observe(1); await t.api.observe(1);
    expect(t.api.page(1, Infinity, 1)).toMatchObject([{ status: "merged" }]);
    expect(t.done).toEqual(["env"]);
    expect(t.told).toEqual([]);
  });

  it("is not merged by the merge of another pull request of the branch", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.row = pullRequest({ number: 42, url: "https://github.com/acme/app/pull/42", state: "merged" });
    await t.api.observe(1); await t.api.observe(1);
    expect(t.api.page(1, Infinity, 5)).toMatchObject([{ id: asked.id, status: "withdrawn", pullRequest: { number: 41 } }]);
    expect(t.done).toEqual([]);
    expect(t.told).toHaveLength(1);
  });

  it("withdraws a request if the pull request became a draft before the press", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.row = pullRequest({ state: "draft" });
    expect(await t.press(asked)).toMatchObject({ accepted: false, request: { status: "withdrawn", note: expect.stringContaining("draft") } });
    expect(t.merges).toEqual([]);
    expect(t.told).toEqual([{ from: "board", text: expect.stringContaining("draft") }]);
  });

  it("ends when the pull request is closed, and the Captain hears it", async () => {
    const t = requests();
    await t.api.requestMerge(1, ITEM);
    t.github.row = pullRequest({ state: "closed" });
    await t.api.observe(1); await t.api.observe(1);
    expect(t.api.page(1, Infinity, 1)).toMatchObject([{ status: "withdrawn", note: expect.stringContaining("closed") }]);
    expect(t.told).toEqual([{ from: "board", text: expect.stringContaining("closed") }]);
    expect(t.done).toEqual([]);
  });

  it("shows a new head commit and new checks, and does not take a failed read for news", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    for (const row of [{ outcome: "unavailable" as const, message: "GitHub is away" }, { outcome: "absent" as const }]) {
      t.github.row = row;
      await t.api.observe(1);
      expect(t.api.open(1)).toEqual([asked]);
    }
    t.github.row = pullRequest({ checks: { state: "failing" } });
    await t.api.observe(1);
    expect(t.api.open(1)).toMatchObject([{ pullRequest: { checks: "failing", headSha: "aaaaaaa1" }, note: null }]);
    expect(t.told).toEqual([]);
    t.github.head = "bbbbbbb2";
    await Promise.all([t.api.observe(1), t.api.observe(1)]);
    expect(t.api.open(1)).toMatchObject([{ pullRequest: { headSha: "bbbbbbb2" }, note: expect.stringContaining("bbbbbbb") }]);
    expect(t.told).toHaveLength(1);
    // The user pressed on the screen from before the push.
    expect(await t.press(asked)).toMatchObject({ accepted: false, request: { status: "open", pullRequest: { headSha: "bbbbbbb2" } } });
    expect(t.merges).toEqual([]);
  });

  it("gives the new state to a Captain that asks again after a push", async () => {
    const t = requests();
    const asked = await t.api.requestMerge(1, ITEM);
    t.github.head = "bbbbbbb2";
    expect(await t.api.requestMerge(1, ITEM)).toMatchObject({ id: asked.id, status: "open", pullRequest: { headSha: "bbbbbbb2" } });
  });

  it("keeps the commit that the user saw when the worktree is gone after the merge", async () => {
    const t = requests();
    await t.api.requestMerge(1, ITEM);
    Object.assign(t.github, { row: pullRequest({ state: "merged" }), head: null });
    await t.api.observe(1);
    expect(t.api.page(1, Infinity, 1)).toMatchObject([{ status: "merged", pullRequest: { headSha: "aaaaaaa1" } }]);
  });
});
