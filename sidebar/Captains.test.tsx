// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, createEvent, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { CAPTAIN_CHANGED, type CaptainSummary } from "../captain-contract";
import { fixture, project } from "./test-fixtures";

const app = await loadPluginApp(() => import("../app"));
type Crew = CaptainSummary["crew"][number];
const crew = (id: number, title: string, over: Partial<Crew> = {}): Crew => ({ id, name: `item-${id}`, title, kind: "card", state: "working", threadId: `thread-${id}`, environmentId: `env-${id}`, projectId: "project", ...over });
const captain = (over: Partial<CaptainSummary> = {}): CaptainSummary => ({ id: 1, threadId: "platform", projectId: "project", name: "Platform", color: 2, paused: false, status: "idle", needsYou: 0, oldestRequest: null, crew: [], ...over });
/** An item as a server from before the field projectId sends it. */
const oldCrew = (id: number, title: string) => { const { projectId: _, ...item } = crew(id, title); return item; };
const loose = (id: string, over: Partial<PluginSidebarThread> = {}) => fixture(id, null, over);

/** captains is null for a read that fails. */
async function open(threads: PluginSidebarThread[], captains: CaptainSummary[] | null, props = {}, rpc = {}) {
  const view = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate: () => {}, searchQuery: "", ...props }, {
    sidebarThreads: { status: "ready", threads, projects: [project("project", "web"), project("other", "api")] },
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }), saveMain: () => ({ ok: true }), saveGroupOrder: () => ({ ok: true }),
      listLifecycle: () => ({ rows: [] }), listOrder: () => ({ rows: [] }), settle: () => ({ ok: true }),
      getCaptains: () => { if (!captains) throw new Error("The server is away."); return { captains }; }, ...rpc,
    } as never,
  });
  await waitFor(() => expect(screen.queryByText("Loading threads…")).toBeNull());
  await settled(view);
  return view;
}
/** Waits until the list shows the Captains of the last read. A read that fails leaves no other sign than the call. */
async function settled(view: ReturnType<typeof renderSlot>) {
  await waitFor(() => expect(view.inspection.rpcCalls.some(call => call.method === "getCaptains")).toBe(true));
  await act(async () => { await new Promise(done => setTimeout(done, 20)); });
}
const links = (place: HTMLElement) => within(place).getAllByRole("link").filter(link => link.hasAttribute("data-sidebar-thread-id"));
const section = (name = "Captains") => screen.queryByRole("region", { name });
/** The rows that each section shows now. */
const shown = () => Object.fromEntries(["Captains", "Pinned", "Inbox"].flatMap(name => { const place = section(name); return place ? [[name, links(place).map(link => link.getAttribute("aria-label"))]] : []; }));
const current = () => screen.getAllByRole("link").filter(link => link.getAttribute("aria-current")).map(link => link.getAttribute("aria-label"));
const rowOf = (name: string) => within(section()!).getByRole("link", { name }).closest("li")!;
const scopeTo = (name: string) => { fireEvent.keyDown(screen.getByLabelText(/Project scope/), { key: "Enter" }); fireEvent.click(screen.getByRole("option", { name })); };
afterEach(cleanup);

describe("Captains in the sidebar", () => {
  it("looks the same as before when there is no Captain", async () => {
    const threads = [loose("one"), fixture("two", "env-2")];
    const draw = async (captains: CaptainSummary[] | null) => { const view = await open(threads, captains); const html = view.container.innerHTML.replace(/radix-[^"]*|«[^»]*»|_r_\w+_/g, ""); cleanup(); return html; };
    expect(await draw([])).toBe(await draw(null));
  });

  it("shows pinned Captains as tiles, then the others as rows, with nothing below them and nothing to fold", async () => {
    await open([
      loose("plain"), loose("platform", { title: "Platform" }), loose("growth", { title: "Growth", isPinned: true }),
      fixture("thread-1", "env-1", { title: "Search filters" }), fixture("member", "env-1", { parentThreadId: "thread-1" }), loose("thread-2", { title: "Read the old API" }),
    ], [
      captain({ crew: [crew(1, "Search filters"), crew(2, "Read the old API", { kind: "thread", environmentId: null }), crew(3, "Billing export", { state: "planned", threadId: null, environmentId: null })] }),
      captain({ id: 2, threadId: "growth", name: "Growth" }),
    ]);
    expect(shown()).toEqual({ Captains: ["Growth", "Platform"], Inbox: ["plain"] });
    expect(section()!.compareDocumentPosition(section("Inbox")!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(section()!).getByRole("heading", { name: "Captains" })).toBeTruthy();
    expect(within(section()!).getByRole("button", { name: "New Captain" })).toBeTruthy();
    expect(section()!.querySelector("[aria-expanded]:not([aria-haspopup])")).toBeNull();
    expect(screen.queryByText("Billing export")).toBeNull();
  });

  it("says in a row what needs the user, else what the Captain does", async () => {
    const row = async (over: Partial<CaptainSummary>, thread: Partial<PluginSidebarThread> = {}) => {
      await open([loose("platform", { title: "Platform", ...thread })], [captain(over)]);
      const found = rowOf("Platform").textContent; cleanup(); return found;
    };
    expect(await row({ needsYou: 2, oldestRequest: "Approve the key rotation" })).toMatch(/2 need you.*Approve the key rotation/);
    expect(await row({ needsYou: 1, oldestRequest: "Approve the key rotation", paused: true })).toMatch(/Paused.*Approve the key rotation/);
    expect(await row({ paused: true })).toContain("Paused");
    expect(await row({ crew: [crew(1, "a")] })).toContain("Waiting on its Crew");
    expect(await row({ status: "working" })).toContain("Working");
    expect(await row({ status: "failed" })).toContain("Failed");
    expect(await row({}, { indicator: "unread-success", isUnread: true, updatedAt: Date.now() - 16 * 60_000 })).toMatch(/16m.*Idle/);
  });

  it("reads a summary from before the new fields", async () => {
    const { oldestRequest: _, ...old } = captain({ needsYou: 1, crew: [oldCrew(1, "Search filters")] });
    await open([loose("platform", { title: "Platform" }), fixture("thread-1", "env-1", { title: "Search filters" })], [old]);
    expect(shown()).toEqual({ Captains: ["Platform"] });
    expect(rowOf("Platform").textContent).toMatch(/1 need you.*Waiting on its Crew/);
  });

  it.each([true, false])("shows the working mark, and first what the Captain's own thread says (tile: %s)", async isPinned => {
    const marks = async (thread: Partial<PluginSidebarThread>, state: Crew["state"], over: Partial<CaptainSummary> = {}) => {
      await open([loose("platform", { title: "Platform", isPinned, ...thread })], [captain({ crew: [crew(1, "Search filters", { state })], ...over })]);
      const found = Array.from(rowOf("Platform").querySelectorAll("[aria-label]:not(a, button)")).map(mark => mark.getAttribute("aria-label")); cleanup(); return found;
    };
    expect(await marks({ indicator: "unread-success", isUnread: true }, "working")).toContain("Its Crew works");
    expect(await marks({ indicator: "waiting-for-input", indicatorLabel: "Needs input" }, "working")).toEqual(["Needs input"]);
    expect(await marks({}, "finished")).not.toContain("Its Crew works");
  });

  it("shows on a tile that something needs the user, and that the Captain is paused", async () => {
    const tile = async (over: Partial<CaptainSummary>) => { await open([loose("platform", { title: "Platform", isPinned: true })], [captain(over)]); const found = rowOf("Platform").textContent; cleanup(); return found; };
    expect(await tile({ needsYou: 3, oldestRequest: "Merge" })).toContain("3 need you");
    expect(await tile({ paused: true })).toContain("Paused");
    expect(await tile({})).toBe("Platform");
  });
});

describe("a Crew thread in the sidebar", () => {
  const card = (over: Partial<PluginSidebarThread> = {}) => [fixture("thread-1", "env-1", { title: "Search filters", createdAt: 2, ...over }), fixture("member", "env-1", { title: "Tests", parentThreadId: "thread-1" })];
  const platform = (over: Partial<PluginSidebarThread> = {}) => loose("platform", { title: "Platform", ...over });
  const holds = captain({ crew: [crew(1, "Search filters")] });

  it.each<[string, PluginSidebarThread[], CaptainSummary[] | null, object, object]>([
    ["the Captains cannot be read", [platform(), ...card()], null, {}, { Inbox: ["Search filters", "Platform"] }],
    ["its Captain ended", [platform(), ...card()], [], {}, { Inbox: ["Search filters", "Platform"] }],
    ["its Captain let it go", [platform(), ...card({ parentThreadId: "platform" })], [captain()], {}, { Captains: ["Platform"], Inbox: ["Search filters"] }],
    ["the thread of its Captain is archived", [platform({ isArchived: true }), ...card()], [holds], {}, { Inbox: ["Search filters"] }],
    ["the thread of its Captain is deleted", card(), [holds], {}, { Inbox: ["Search filters"] }],
    ["the user pinned it", [platform(), ...card({ isPinned: true })], [holds], {}, { Captains: ["Platform"], Pinned: ["Search filters"] }],
    ["the user pinned another thread of its card", [platform(), card()[0]!, { ...card()[1]!, isPinned: true }], [holds], {}, { Captains: ["Platform"], Pinned: ["Tests"] }],
    ["a search finds it", [platform(), ...card()], [holds], { searchQuery: "filters" }, { Inbox: ["Search filters"] }],
    ["a search finds it and its Captain", [platform({ title: "Platform filters" }), ...card()], [holds], { searchQuery: "filters" }, { Captains: ["Platform filters"], Inbox: ["Search filters"] }],
  ])("shows in the list when %s", async (_, threads, captains, props, expected) => {
    await open(threads, captains, props);
    expect(shown()).toEqual(expected);
  });

  it("leaves the other threads in the list: of its worktree when it is a loose one, and those that it started", async () => {
    await open([platform(), fixture("thread-1", "env-1", { title: "Research" }), fixture("mine", "env-1"), loose("helper", { parentThreadId: "thread-1" })],
      [captain({ crew: [crew(1, "Research", { kind: "thread" })] })]);
    expect(shown().Captains).toEqual(["Platform"]);
    expect([...shown().Inbox!].sort()).toEqual(["helper", "mine"]);
  });

  it("keeps the last Captains when a later read fails", async () => {
    let fail = false;
    const view = await open([platform(), ...card()], [], {}, { getCaptains: () => { if (fail) throw new Error("The server is away."); return { captains: [holds] }; } });
    fail = true;
    await view.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId: "platform" });
    await settled(view);
    expect(shown()).toEqual({ Captains: ["Platform"] });
  });

  it("follows the project scope: its Captain shows in the project of each item, and no thread gets lost", async () => {
    const threads = [platform(), loose("plain"), fixture("thread-1", "env-1", { title: "Search filters", projectId: "other" })];
    await open(threads, [captain({ crew: [crew(1, "Search filters", { projectId: "other" })] })]);
    scopeTo("api");
    expect(shown()).toEqual({ Captains: ["Platform"] });
    scopeTo("web");
    expect(shown()).toEqual({ Captains: ["Platform"], Inbox: ["plain"] });
    cleanup();
    // A server from before the field does not say the project, so the thread shows itself.
    await open(threads, [captain({ crew: [oldCrew(1, "Search filters")] })]);
    scopeTo("api");
    expect(shown()).toEqual({ Inbox: ["Search filters"] });
  });

  it.each([true, false])("makes its Captain a current one while it is open (tile: %s)", async isPinned => {
    await open([platform({ isPinned }), ...card()], [holds], { activeThreadId: "member" });
    expect(current()).toEqual(["Platform"]);
    cleanup();
    await open([platform({ isPinned }), ...card({ isPinned: true })], [holds], { activeThreadId: "thread-1" });
    expect(current()).toEqual(["Platform", "Search filters"]);
  });

  it("does not change the Main Thread of its worktree, and settles that worktree only from its Main Thread", async () => {
    const mains = [{ projectId: "project", environmentId: "env-1", threadId: "thread-1" }];
    const view = await open([platform(), card()[0]!, { ...card()[1]!, isPinned: true }], [holds], {}, { listGroups: () => ({ mains, preferred: [], order: [] }) });
    expect(shown().Pinned).toEqual(["Tests"]);
    fireEvent.contextMenu(screen.getByRole("link", { name: "Tests" }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Settle thread" }));
    await waitFor(() => expect(view.inspection.rpcCalls.filter(call => call.method === "settle").map(call => call.input)).toEqual([{ threadId: "member" }]));
    expect(view.inspection.rpcCalls.filter(call => call.method === "saveMain")).toEqual([]);
  });
});

it("counts a worktree that a Captain's own thread started once when it settles", async () => {
  const view = await open([loose("platform", { title: "Platform" }), fixture("audit", "env-1", { parentThreadId: "platform" }), fixture("worker", "env-1", { parentThreadId: "audit" })], [captain()]);
  fireEvent.contextMenu(screen.getByRole("link", { name: "audit" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Settle all 2 threads" }));
  await waitFor(() => expect(view.inspection.rpcCalls.filter(call => call.method === "settle").map(call => call.input)).toEqual([{ threadId: "audit", below: ["worker"] }]));
});

it("keeps a Captain as the Main Thread of its worktree, for when it is a thread again", async () => {
  const view = await open([fixture("platform", "env-1", { title: "Platform", createdAt: 1 }), fixture("peer", "env-1", { createdAt: 2 })], [captain()], {}, {
    listGroups: () => ({ mains: [{ projectId: "project", environmentId: "env-1", threadId: "platform" }], preferred: [], order: [] }),
  });
  expect(shown()).toEqual({ Captains: ["Platform"], Inbox: ["peer"] });
  expect(view.inspection.rpcCalls.filter(call => call.method === "saveMain")).toEqual([]);
});

describe("the order of Captains", () => {
  const two = (isPinned: boolean) => [loose("a", { title: "Alpha", createdAt: 1, isPinned }), loose("b", { title: "Beta", createdAt: 2, isPinned }), loose("plain", { isPinned })];
  const captains = [captain({ id: 1, threadId: "a", name: "Alpha" }), captain({ id: 2, threadId: "b", name: "Beta" })];

  it.each([["tiles by their sides", true, { clientX: 90, clientY: 1 }], ["rows by their heights", false, { clientX: 1, clientY: 90 }]] as const)("drags %s, and only among Captains of one form", async (_, isPinned, point) => {
    const view = await open(two(isPinned), captains);
    expect(shown().Captains).toEqual(["Beta", "Alpha"]);
    const dataTransfer = { effectAllowed: "", dropEffect: "", setData() {}, setDragImage() {} };
    const dragTo = (target: HTMLElement) => {
      target.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 }) as DOMRect;
      fireEvent.dragStart(screen.getByRole("link", { name: "Beta" }), { dataTransfer });
      const over = createEvent.dragOver(target, { dataTransfer });
      for (const [key, value] of Object.entries(point)) Object.defineProperty(over, key, { value });
      fireEvent(target, over); fireEvent.drop(target, { dataTransfer });
    };
    dragTo(screen.getByRole("link", { name: "plain" }).closest("li")!);
    dragTo(rowOf("Alpha"));
    await waitFor(() => expect(view.inspection.rpcCalls.filter(call => call.method === "saveGroupOrder").map(call => call.input)).toEqual([{ groupIds: ["a", "b"] }]));
  });

  it.each([true, false])("has the row menu, also by keyboard (tile: %s)", async isPinned => {
    const view = await open(two(isPinned), captains);
    fireEvent.keyDown(within(rowOf("Beta")).getByRole("button", { name: "Actions for Beta" }), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: isPinned ? "Unpin" : "Pin" })).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: /Settle|Snooze/ })).toBeNull();
    fireEvent.click(screen.getByRole("menuitem", { name: "Move down" }));
    await waitFor(() => expect(view.inspection.rpcCalls.filter(call => call.method === "saveGroupOrder").map(call => call.input)).toEqual([{ groupIds: ["a", "b"] }]));
  });
});
