// @vitest-environment jsdom

import { renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CAPTAIN_CHANGED, type CaptainRequestView, type CaptainSummary, type CaptainTalkEntry, type CaptainView, type CrewItemView, type CrewRef } from "./captain-contract";
import { useCaptain, useCaptains } from "./captain-data";
import { useDesk } from "./captain-desk";
import { CaptainDocuments } from "./captain-documents";
import { CaptainOverview } from "./captain-pane";
import { CaptainTalk } from "./captain-talk";

// A test that fails must not leave its page for the next one.
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
let count = 0;
/** One time for all items: the order must not depend on the clock. */
const start = Date.now();
const captain = (over: Partial<CaptainView> = {}): CaptainView => ({
  id: 1, threadId: "captain", projectId: "project", name: "Platform", color: 2, paused: false, status: "idle", needsYou: 0,
  purpose: "Keep the billing work moving.", maxRunning: 3, running: 0, requests: [], crew: [],
  documents: { plan: { text: "", revision: 0, updatedAt: null }, rules: { text: "", revision: 0, updatedAt: null }, crewRules: { text: "", revision: 0, updatedAt: null } },
  ...over,
});

const item = (id: number, title: string, over: Partial<CrewItemView> = {}): CrewItemView => ({
  id, name: `item-${id}`, title, kind: "card", state: "working", detail: null, needs: [], projectId: "project", projectName: "web", threadId: `thread-${id}`, environmentId: `env-${id}`,
  stage: "TDD", team: null, designAccepted: null, providerId: "claude-code", model: "claude-opus-5-6", pullRequest: null, updatedAt: start - 120_000, ...over,
});
const request = (id: number, title: string, over: Partial<CaptainRequestView> = {}): CaptainRequestView => ({
  id, kind: "question", item: null, title, body: "", options: [], pullRequest: null, status: "open", answer: null, note: null, createdAt: Date.now() - 20 * 3_600_000, endedAt: null, ...over,
});
const pull = (number: number, over = {}) => ({ outcome: "available" as const, number, url: `https://github.com/acme/web/pull/${number}`, title: `Pull ${number}`, state: "open" as const, checks: "passing", mergeable: "mergeable", ...over });
type Calls = Record<string, (input: any) => unknown>;

async function open(component: any, view: () => CaptainView, rpc: Calls = {}) {
  const threadId = `captain-${++count}`;
  const slot = renderSlot({ component }, { threadId, environment: null }, { rpc: { getCaptain: () => ({ ...view(), threadId }), ...rpc } as any });
  await waitFor(() => expect(slot.queryByText("Loading the Captain…")).toBeNull());
  return { slot, threadId, change: () => slot.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId }),
    calls: (method: string) => slot.inspection.rpcCalls.filter(call => call.method === method).map(call => call.input as any),
    /** The threads that opened beside the Captain. */
    opened: () => slot.inspection.navigateCalls.map(call => "options" in call && call.options?.split ? call.threadId : call) };
}
type Slot = Awaited<ReturnType<typeof open>>["slot"];
const section = (slot: Slot, name: string) => within(slot.getByRole("region", { name }));
const titles = (slot: Slot, name: string) => section(slot, name).getAllByRole("listitem").map(row => within(row).getAllByRole("button")[0]!.getAttribute("aria-label"));

describe("Overview", () => {
  const busy = () => captain({
    running: 2, maxRunning: 3,
    requests: [request(1, "Pick A or B for the checklist"), request(-5, "Invite teammates asks in its thread", { kind: "thread", body: "May I read the logs?", item: { id: 5, name: "item-5", title: "Invite teammates", kind: "thread", threadId: "thread-5" } })],
    crew: [
      item(1, "Search filters", { team: { members: 4, working: 3 }, pullRequest: pull(41, { checks: "pending" }) }),
      item(2, "Billing export", { state: "planned", threadId: null, environmentId: null, stage: null, detail: "Waits for Search filters." }),
      item(3, "Audit log", { state: "ready", pullRequest: pull(42, { checks: "failing" }) }),
      item(4, "Rate limits", { state: "merged", stage: "Done", pullRequest: pull(40, { state: "merged" }) }),
      item(5, "Invite teammates", { kind: "thread", state: "asking", stage: null, environmentId: null, providerId: "codex", model: "gpt-6.3-astra" }),
      item(6, "Read the old API", { kind: "thread", state: "finished", stage: null, environmentId: null }),
      item(7, "Offline mode", { state: "failed", detail: "The worktree could not start.", threadId: null, environmentId: null }),
      item(8, "Old importer", { state: "finished", pullRequest: { outcome: "unknown" } }),
    ],
  });

  it("lists the work in Capy's order, each item in its section with its count", async () => {
    const { slot } = await open(CaptainOverview, busy);
    expect(slot.getAllByRole("region").map(part => part.getAttribute("aria-label"))).toEqual(["Needs you", "In progress", "Waiting", "Pull requests", "Threads", "Finished"]);
    expect(slot.getAllByRole("heading", { level: 3 }).map(heading => heading.textContent)).toEqual(["Needs you2", "In progress2 / 3", "Waiting2", "Pull requests2 open", "Threads1", "Finished2"]);
    expect(titles(slot, "In progress")).toEqual(["Search filters", "Invite teammates"]);
    expect(titles(slot, "Waiting")).toEqual(["Offline mode", "Billing export"]);
    // Failing pull requests come first.
    expect(titles(slot, "Pull requests")).toEqual(["Pull 42", "Pull 41"]);
    expect(titles(slot, "Threads")).toEqual(["Read the old API"]);
    expect(titles(slot, "Finished")).toEqual(["Rate limits", "Old importer"]);
    slot.lifecycle.unmount();
  });

  it("shows on a row what the item does, its model, time, stage, team and pull request", async () => {
    const { slot } = await open(CaptainOverview, busy);
    const [card, thread] = section(slot, "In progress").getAllByRole("listitem");
    expect(within(card!).getByRole("img", { name: "Working" })).toBeTruthy();
    expect(within(card!).getByRole("img", { name: "Claude Code" })).toBeTruthy();
    for (const text of ["claude-opus-5-6", "2m", "TDD", "3 of 4 working"]) expect(within(card!).getByText(text)).toBeTruthy();
    expect(within(card!).getByRole("link", { name: "Pull request 41, waiting on checks" }).getAttribute("href")).toBe("https://github.com/acme/web/pull/41");
    expect(within(thread!).getByRole("img", { name: "Waits for your answer" })).toBeTruthy();
    expect(section(slot, "Waiting").getByText("Waits for Search filters.")).toBeTruthy();
    expect(section(slot, "Waiting").getByText("The worktree could not start.")).toBeTruthy();
    expect(section(slot, "Needs you").getByText("May I read the logs?")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("shows a pull request status that could not be read as unknown, not as none or merged", async () => {
    const { slot } = await open(CaptainOverview, () => captain({ crew: [item(1, "Audit log", { state: "ready", pullRequest: { outcome: "unknown" } }), item(2, "No branch yet")] }));
    expect(titles(slot, "Pull requests")).toEqual(["Audit log"]);
    expect(section(slot, "Pull requests").getByText("Pull request status unknown")).toBeTruthy();
    expect(slot.getByRole("heading", { name: /Pull requests/ }).textContent).toBe("Pull requests1 unknown");
    expect(section(slot, "In progress").queryByText(/pull request/i)).toBeNull();
    slot.lifecycle.unmount();
  });

  it("opens the card's thread or the loose thread with a click", async () => {
    const { slot, opened } = await open(CaptainOverview, busy);
    for (const [part, name] of [["In progress", "Search filters"], ["Threads", "Read the old API"], ["Pull requests", "Pull 42"], ["Needs you", "Invite teammates asks in its thread"]] as const) fireEvent.click(section(slot, part).getByRole("button", { name }));
    expect(opened()).toEqual(["thread-1", "thread-6", "thread-3", "thread-5"]);
    slot.lifecycle.unmount();
  });

  it("opens a question in the Needs you card, and closes the pane on a phone, where it covers the card", async () => {
    const Both = (props: any) => <><CaptainOverview {...props} /><output>{String(useDesk(props.threadId).open)}</output></>;
    const { slot } = await open(Both, busy);
    fireEvent.click(section(slot, "Needs you").getByRole("button", { name: "Pick A or B for the checklist" }));
    expect(slot.container.querySelector("output")!.textContent).toBe("1");
    expect(slot.inspection.experimental_panelCalls).toEqual([]);
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.includes("max-width") }));
    fireEvent.click(section(slot, "Needs you").getByRole("button", { name: "Pick A or B for the checklist" }));
    expect(slot.inspection.experimental_panelCalls).toEqual([{ method: "close" }]);
    slot.lifecycle.unmount();
  });

  it("searches each section at once, also a folded one, and clears with Escape", async () => {
    const { slot } = await open(CaptainOverview, busy);
    expect(slot.getByRole("heading", { level: 2 }).textContent).toBe("PlatformOverview");
    fireEvent.click(section(slot, "Finished").getByRole("button", { name: /Finished/ }));
    expect(section(slot, "Finished").queryAllByRole("listitem")).toHaveLength(0);
    const search = slot.getByRole("searchbox", { name: "Search the Crew" }) as HTMLInputElement;
    fireEvent.change(search, { target: { value: "old" } });
    expect(slot.getAllByRole("region").map(part => part.getAttribute("aria-label"))).toEqual(["Threads", "Finished"]);
    expect(titles(slot, "Finished")).toEqual(["Old importer"]);
    fireEvent.change(search, { target: { value: "#42" } });
    expect(titles(slot, "Pull requests")).toEqual(["Pull 42"]);
    fireEvent.change(search, { target: { value: "nothing like this" } });
    expect(slot.getByRole("status").textContent).toContain("Nothing matches");
    fireEvent.keyDown(search, { key: "Escape" });
    expect(search.value).toBe("");
    expect(section(slot, "In progress").getAllByRole("listitem")).toHaveLength(2);
    slot.lifecycle.unmount();
  });

  it("shows the first rows of a long section and the rest on request", async () => {
    const { slot } = await open(CaptainOverview, () => captain({ crew: Array.from({ length: 30 }, (_, index) => item(index + 1, `Card ${index + 1}`, { state: "merged" })) }));
    expect(section(slot, "Finished").getAllByRole("listitem")).toHaveLength(8);
    fireEvent.click(section(slot, "Finished").getByRole("button", { name: "22 more" }));
    expect(section(slot, "Finished").getAllByRole("listitem")).toHaveLength(30);
    slot.lifecycle.unmount();
  });

  it("pauses, resumes, changes the limit and shows a change that failed", async () => {
    let now = captain({ crew: [item(1, "Search filters")], running: 1 });
    let fail = false;
    const { slot, calls } = await open(CaptainOverview, () => now, { updateCaptain: ({ captainId, ...change }) => { if (fail) throw new Error("The server is away."); now = { ...now, ...change }; return { ok: true }; } });
    fireEvent.click(slot.getByRole("button", { name: "Captain settings" }));
    fireEvent.change(slot.getByRole("combobox", { name: "Crew items that run at once" }), { target: { value: "5" } });
    await waitFor(() => expect(slot.getByRole("heading", { name: /In progress/ }).textContent).toBe("In progress1 / 5"));
    fireEvent.click(slot.getByRole("button", { name: "Pause" }));
    await slot.findByText(/starts nothing new/);
    fail = true;
    fireEvent.click(slot.getByRole("button", { name: "Resume" }));
    expect((await slot.findByRole("alert")).textContent).toContain("The server is away.");
    expect(slot.getByRole("button", { name: "Resume" })).toBeTruthy();
    expect(calls("updateCaptain")).toEqual([{ captainId: 1, maxRunning: 5 }, { captainId: 1, paused: true }, { captainId: 1, paused: false }]);
    slot.lifecycle.unmount();
  });

  it("changes the name and purpose, and turns the Captain back into a thread after a question", async () => {
    let now: CaptainView = captain();
    const { slot, calls } = await open(CaptainOverview, () => now, { updateCaptain: ({ captainId, ...change }) => { now = { ...now, ...change }; return { ok: true }; }, endCaptain: () => ({ ok: true }) });
    fireEvent.click(slot.getByRole("button", { name: "Captain settings" }));
    fireEvent.change(slot.getByRole("textbox", { name: "Purpose" }), { target: { value: "Own the billing area." } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls("updateCaptain")).toEqual([{ captainId: 1, purpose: "Own the billing area." }]));
    fireEvent.click(slot.getByRole("button", { name: "Turn back into a thread" }));
    expect(calls("endCaptain")).toEqual([]);
    fireEvent.click(slot.getByRole("button", { name: "Turn back" }));
    await waitFor(() => expect(calls("endCaptain")).toEqual([{ captainId: 1 }]));
    slot.lifecycle.unmount();
  });

  it("saves only what the user changed, and shows what another page saved since", async () => {
    let now: CaptainView = captain();
    const { slot, change, calls } = await open(CaptainOverview, () => now, { updateCaptain: ({ captainId, ...change }) => { now = { ...now, ...change }; return { ok: true }; } });
    const field = (name: string) => slot.getByRole("textbox", { name }) as HTMLInputElement;
    fireEvent.click(slot.getByRole("button", { name: "Captain settings" }));
    fireEvent.change(field("Name"), { target: { value: "Payments" } });
    now = { ...now, purpose: "Own the billing area." };
    await change();
    await waitFor(() => expect(field("Purpose").value).toBe("Own the billing area."));
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(calls("updateCaptain")).toEqual([{ captainId: 1, name: "Payments" }]));
    // A saved name is no longer an edit, so a later change from elsewhere shows.
    now = { ...now, name: "Money" };
    await change();
    await waitFor(() => expect(field("Name").value).toBe("Money"));
    slot.lifecycle.unmount();
  });

  it("starts a failed item again, removes an item, and shows who accepted a design", async () => {
    const { slot, calls } = await open(CaptainOverview, () => captain({ crew: [
      item(1, "Offline mode", { state: "failed", detail: "The worktree could not start.", threadId: null }),
      item(2, "Search filters", { designAccepted: { source: "Plan, part 2", at: 1 }, needs: ["item-1"] }),
    ] }), { changeCrewItem: () => ({ ok: true }) });
    // A row with no thread yet has nothing to open, so a click shows its details.
    fireEvent.click(slot.getByRole("button", { name: "Offline mode" }));
    expect(slot.getAllByText("The worktree could not start.")).toHaveLength(1);
    fireEvent.click(slot.getByRole("button", { name: "Start again" }));
    await waitFor(() => expect(calls("changeCrewItem")).toEqual([{ captainId: 1, itemId: 1, change: "retry" }]));
    fireEvent.click(slot.getByRole("button", { name: "More about Search filters" }));
    const running = section(slot, "In progress");
    expect(running.getByText(/accepted the design. Source: Plan, part 2/)).toBeTruthy();
    expect(running.queryByRole("button", { name: "Start again" })).toBeNull();
    fireEvent.click(running.getByRole("button", { name: "Remove from the Crew" }));
    fireEvent.click(running.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls("changeCrewItem").at(-1)).toEqual({ captainId: 1, itemId: 2, change: "release" }));
    slot.lifecycle.unmount();
  });

  it("says what comes here before the first work, and that a thread is no Captain", async () => {
    const { slot } = await open(CaptainOverview, () => captain());
    expect(slot.getByText(/No Crew yet/)).toBeTruthy();
    expect(slot.queryAllByRole("region")).toHaveLength(0);
    slot.lifecycle.unmount();
    const other = renderSlot({ component: CaptainOverview }, { threadId: `captain-${++count}`, environment: null }, { rpc: { getCaptain: () => null } as any });
    await other.findByText("This thread is no Captain.");
    other.lifecycle.unmount();
  });
});

describe("Talk", () => {
  const ref = (id: number, title: string): CrewRef => ({ id, name: `item-${id}`, title, kind: "card", threadId: `thread-${id}` });
  const message = (id: number, from: string, to: string[], text: string, over = {}): CaptainTalkEntry => ({ type: "message", id: `m${id}`, at: id * 1000, from, to, item: ref(1, "Search filters"), text, waitingFor: [], failedFor: [], ...over });
  const asked = (id: number, title: string, over: Partial<CaptainRequestView> = {}): CaptainTalkEntry => ({ type: "request", id: `r${id}`, at: id * 1000, request: request(id, title, over) });
  const talkOf = (entries: () => CaptainTalkEntry[]) => ({ getCaptainTalk: () => ({ entries: entries(), cursor: null }) });
  const order = (slot: Slot) => Array.from(slot.container.querySelectorAll<HTMLElement>("[data-message]")).map(row => row.dataset.message);

  it("shows messages, updates and requests as one chat, and follows the live changes", async () => {
    const entries: CaptainTalkEntry[] = [message(1, "captain", ["lead"], "Use the new schema"), message(2, "lead", ["captain"], "The schema is in")];
    const { slot, change, opened } = await open(CaptainTalk, () => captain(), talkOf(() => entries));
    expect((await slot.findByText("Use the new schema")).closest("li")!.textContent).toContain("Platform");
    expect(slot.getByText("The schema is in").closest("li")!.textContent).toContain("Search filters");
    entries.push({ type: "update", id: "e3", at: 3000, text: "3 cards finished", items: [1, 2, 3].map(id => ({ item: ref(id, `Card ${id}`), state: "finished" as const, detail: null })) }, asked(4, "Pick a day"));
    await change();
    await slot.findByText("3 cards finished");
    expect(order(slot)).toEqual(["m1", "m2", "e3", "r4"]);
    fireEvent.click(slot.getByRole("button", { name: "Card 2" }));
    expect(opened()).toEqual(["thread-2"]);
    slot.lifecycle.unmount();
  });

  it("says that a question is for the user, also right below the Captain's words to a Crew item", async () => {
    const { slot } = await open(CaptainTalk, () => captain(), talkOf(() => [message(1, "captain", ["lead"], "Use the same totals"), asked(2, "How should we show tax?"), message(3, "captain", ["user"], "I wait for you"), asked(4, "Pick a day")]));
    await slot.findByText("Use the same totals");
    const hidden = Array.from(slot.container.querySelectorAll("[data-message]")).map(row => row.querySelector("time")!.closest(".sr-only") !== null);
    expect(hidden).toEqual([false, false, true, true]);
    slot.lifecycle.unmount();
  });

  it("keeps an answered question readable with its answer, and a dismissed one crossed off", async () => {
    const { slot } = await open(CaptainTalk, () => captain(), talkOf(() => [
      asked(1, "Pick A or B", { body: "A is faster. B is safer.", options: [{ label: "A" }, { label: "B", recommended: true }], status: "answered", answer: "B, and add a test", endedAt: 9 }),
      asked(2, "Close the old pull request", { status: "dismissed", endedAt: 9 }),
      asked(3, "Merge the billing migration", { kind: "merge", status: "merged", endedAt: 9 }),
    ]));
    expect(await slot.findByText("B, and add a test")).toBeTruthy();
    expect(slot.queryByText("A is faster. B is safer.")).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Pick A or B, answered" }));
    expect(slot.getByText("A is faster. B is safer.")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Close the old pull request, dismissed" }).querySelector(".line-through")).toBeTruthy();
    expect(slot.getByRole("button", { name: "Merge the billing migration, merged" })).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("names the Crew items that the Captain waits for, and each name opens its item", async () => {
    let crew = [item(1, "Search filters"), item(2, "Offline mode", { state: "starting", threadId: null }), item(3, "Invite teammates", { state: "asking" })];
    const { slot, change, opened } = await open(CaptainTalk, () => captain({ crew }), talkOf(() => []));
    expect((await slot.findByTestId("waiting-line")).textContent).toBe("Waiting on Search filters and Offline mode");
    fireEvent.click(slot.getByRole("button", { name: "Search filters" }));
    expect(opened()).toEqual(["thread-1"]);
    crew = [1, 2, 3, 4, 5].map(id => item(id, `Card ${id}`));
    await change();
    await waitFor(() => expect(slot.getByTestId("waiting-line").textContent).toBe("Waiting on Card 1, Card 2, Card 3 and 2 more"));
    crew = [item(1, "Search filters", { state: "finished" })];
    await change();
    await waitFor(() => expect(slot.queryByTestId("waiting-line")).toBeNull());
    slot.lifecycle.unmount();
  });

  it("loads older entries, closes the gap after many new ones, and shows a late answer to an old question", async () => {
    let newest = 24;
    let answer: string | null = null;
    const all = () => Array.from({ length: newest }, (_, index) => index === 2 ? asked(3, "Old question", answer ? { status: "answered", answer } : {}) : message(index + 1, "captain", ["lead"], `Text ${index + 1}`));
    const { slot, change } = await open(CaptainTalk, () => captain(), { getCaptainTalk: ({ cursor }) => {
      const before = all().filter(entry => cursor === undefined || entry.at < cursor);
      const page = before.slice(-10);
      return { entries: page, cursor: before.length > 10 ? page[0]!.at : null };
    } });
    await slot.findByText("Text 24");
    expect(order(slot)).toHaveLength(10);
    fireEvent.click(slot.getByRole("button", { name: "Load older messages" }));
    await slot.findByText("Text 5");
    fireEvent.click(slot.getByRole("button", { name: "Load older messages" }));
    await slot.findByText("Old question");
    newest = 52; answer = "Yes";
    await change();
    await slot.findByText("Text 52");
    expect(order(slot)).toEqual(all().map(entry => entry.id));
    expect(slot.getByText("Yes")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("keeps the chat when a read fails, and says when it is empty", async () => {
    let fail = false;
    const { slot, change } = await open(CaptainTalk, () => captain(), { getCaptainTalk: () => { if (fail) throw new Error("The server is away."); return { entries: [], cursor: null }; } });
    await slot.findByText(/No messages yet/);
    fail = true;
    await change();
    expect((await slot.findByRole("alert")).textContent).toContain("The server is away.");
    expect(slot.getByText(/No messages yet/)).toBeTruthy();
    slot.lifecycle.unmount();
  });
});

describe("Plan and rules", () => {
  const withRules = (text: string, revision: number, over: Partial<CaptainView> = {}) => captain({ documents: {
    plan: { text: "Ship the **export** first.", revision: 4, updatedAt: Date.now() - 300_000 }, rules: { text, revision, updatedAt: 1 }, crewRules: { text: "Open PRs as drafts.", revision: 2, updatedAt: 1 } }, ...over });
  const box = (slot: Slot) => slot.getByRole("textbox") as HTMLTextAreaElement;

  it("shows the plan to read and not to edit", async () => {
    const { slot } = await open(CaptainDocuments, () => withRules("", 0));
    expect(slot.getByText(/Ship the/)).toBeTruthy();
    expect(slot.getByText(/5m/)).toBeTruthy();
    expect(slot.queryByRole("button", { name: "Edit" })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: "Captain rules" }));
    expect(slot.getByText(/No rules yet/)).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("saves rules with the revision that the user read", async () => {
    let now = withRules("Ask before a deploy.", 3);
    const { slot, calls } = await open(CaptainDocuments, () => now, { saveCaptainRules: ({ text, revision }) => { now = withRules(text, revision + 1); return { text, revision: revision + 1, updatedAt: 2, saved: true }; } });
    fireEvent.click(slot.getByRole("button", { name: "Captain rules" }));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    expect(box(slot).value).toBe("Ask before a deploy.");
    fireEvent.change(box(slot), { target: { value: "Ask before each deploy." } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await slot.findByText("Ask before each deploy.");
    expect(slot.queryByRole("textbox")).toBeNull();
    expect(calls("saveCaptainRules")).toEqual([{ captainId: 1, document: "rules", text: "Ask before each deploy.", revision: 3 }]);
    slot.lifecycle.unmount();
  });

  it("shows the newer text when the Captain saved first, and keeps the user's text", async () => {
    // The read that follows the save fails, so only the save's answer has the newer text.
    let away = false;
    const { slot, calls } = await open(CaptainDocuments, () => { if (away) throw new Error("The server is away."); return withRules("Old", 3); }, {
      saveCaptainRules: ({ text, revision }) => { away = true; return revision === 3 ? { text: "From the Captain", revision: 4, updatedAt: 2, saved: false } : { text, revision: revision + 1, updatedAt: 3, saved: true }; } });
    fireEvent.click(slot.getByRole("button", { name: "Captain rules" }));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    fireEvent.change(box(slot), { target: { value: "From the user" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    await slot.findByText("From the Captain");
    expect(box(slot).value).toBe("From the user");
    // A second press of Save must not write over a text that the user has not decided on.
    expect((slot.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(slot.getByRole("button", { name: "Save mine over it" }));
    await waitFor(() => expect(slot.queryByRole("textbox")).toBeNull());
    expect(calls("saveCaptainRules").map(call => call.revision)).toEqual([3, 4]);
    expect(slot.getByText("From the user")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("warns while the user still writes, and can take the newer text", async () => {
    let now = withRules("Old", 3);
    const { slot, change } = await open(CaptainDocuments, () => now);
    fireEvent.click(slot.getByRole("button", { name: "Captain rules" }));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    fireEvent.change(box(slot), { target: { value: "From the user" } });
    now = withRules("From the Captain", 4);
    await change();
    await slot.findByText("From the Captain");
    expect(box(slot).value).toBe("From the user");
    fireEvent.click(slot.getByRole("button", { name: "Use the newer text" }));
    expect(box(slot).value).toBe("From the Captain");
    expect((slot.getByRole("button", { name: "Save" }) as HTMLButtonElement).disabled).toBe(true);
    slot.lifecycle.unmount();
  });

  it("does not give the unsaved text of an ended Captain to a new Captain in the same thread", async () => {
    let now = withRules("", 0, { id: 71 });
    const { slot, change } = await open(CaptainDocuments, () => now);
    fireEvent.click(slot.getByRole("button", { name: "Captain rules" }));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    fireEvent.change(box(slot), { target: { value: "From the old Captain" } });
    now = withRules("", 0, { id: 72 });
    await change();
    await waitFor(() => expect(slot.queryByRole("textbox")).toBeNull());
    fireEvent.click(slot.getByRole("button", { name: "Captain rules" }));
    expect(slot.getByText(/No rules yet/)).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("keeps an unsaved text when a save fails and when the tab closes", async () => {
    const { slot, threadId } = await open(CaptainDocuments, () => withRules("Old", 3), { saveCaptainRules: () => { throw new Error("The server is away."); } });
    fireEvent.click(slot.getByRole("button", { name: "Crew rules" }));
    fireEvent.click(slot.getByRole("button", { name: "Edit" }));
    fireEvent.change(box(slot), { target: { value: "Half a rule" } });
    fireEvent.click(slot.getByRole("button", { name: "Save" }));
    expect((await slot.findByRole("alert")).textContent).toContain("The server is away.");
    slot.lifecycle.unmount();
    count -= 1;
    const again = await open(CaptainDocuments, () => withRules("Old", 3));
    expect(again.threadId).toBe(threadId);
    fireEvent.click(again.slot.getByRole("button", { name: "Crew rules, not saved" }));
    expect(box(again.slot).value).toBe("Half a rule");
    again.slot.lifecycle.unmount();
  });
});

describe("Captain data", () => {
  // The tab's useVisible, the composer banner and the sidebar each use the hooks.
  function Probe({ threadId }: { threadId: string }) {
    const { captain: one, error } = useCaptain(threadId);
    const { captain: same } = useCaptain(threadId);
    const { captains } = useCaptains();
    return <p>{one === undefined ? "loading" : one === null ? "no Captain" : `${one.name} ${same?.name}`}|{captains?.map(item => item.name).join() ?? "loading"}|{error?.message ?? "fine"}</p>;
  }
  function probe(getCaptain: () => CaptainView | null) {
    const threadId = `probe-${++count}`;
    const list: CaptainSummary[] = [captain()];
    const slot = renderSlot({ component: Probe }, { threadId }, { rpc: { getCaptain, getCaptains: () => ({ captains: list }) } as any });
    return { slot, threadId, reads: () => slot.inspection.rpcCalls.filter(call => call.method === "getCaptain").length, list };
  }

  it("shares one read between components and reads again once for each change", async () => {
    let name = "Platform";
    const { slot, threadId, reads } = probe(() => captain({ name }));
    await slot.findByText("Platform Platform|Platform|fine");
    expect(reads()).toBe(1);
    name = "Billing";
    await slot.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId });
    await slot.findByText("Billing Billing|Platform|fine");
    expect(reads()).toBe(2);
    await slot.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId: "another" });
    expect(reads()).toBe(2);
    name = "Payments";
    await slot.behavior.emitRealtime("board-changed", {});
    await slot.findByText("Payments Payments|Platform|fine");
    name = "Growth";
    await slot.behavior.setRealtimeConnectionState("reconnecting");
    await slot.behavior.setRealtimeConnectionState("connected");
    await slot.findByText("Growth Growth|Platform|fine");
    slot.lifecycle.unmount();
  });

  it("keeps the last good data when a read fails", async () => {
    let fail = false;
    const { slot, threadId } = probe(() => { if (fail) throw new Error("The server is away."); return captain(); });
    await slot.findByText("Platform Platform|Platform|fine");
    fail = true;
    await slot.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId });
    await slot.findByText("Platform Platform|Platform|The server is away.");
    slot.lifecycle.unmount();
  });

  it("reads a thread that is no Captain again only when it becomes one", async () => {
    let view: CaptainView | null = null;
    const { slot, threadId, reads } = probe(() => view);
    await slot.findByText("no Captain|Platform|fine");
    await slot.behavior.emitRealtime("board-changed", {});
    expect(reads()).toBe(1);
    view = captain();
    await slot.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId });
    await waitFor(() => expect(slot.container.textContent).toContain("Platform Platform"));
    slot.lifecycle.unmount();
  });
});
