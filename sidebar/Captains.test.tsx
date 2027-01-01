// @vitest-environment jsdom
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import type { CaptainSummary } from "../captain-contract";
import { fixture, project } from "./test-fixtures";

const app = await loadPluginApp(() => import("../app"));
type Crew = CaptainSummary["crew"][number];
const crew = (id: number, title: string, over: Partial<Crew> = {}): Crew => ({ id, name: `item-${id}`, title, kind: "card", state: "working", threadId: `thread-${id}`, environmentId: `env-${id}`, ...over });
const captain = (over: Partial<CaptainSummary> = {}): CaptainSummary => ({ id: 1, threadId: "platform", projectId: "project", name: "Platform", color: 2, paused: false, status: "idle", needsYou: 0, crew: [], ...over });
const loose = (id: string, over: Partial<PluginSidebarThread> = {}) => fixture(id, null, over);

async function open(threads: PluginSidebarThread[], captains: CaptainSummary[] | null, props = {}) {
  const view = renderSlot(app.threadLists[0]!, { activeThreadId: null, activeProjectId: null, isCompactViewport: false, onNavigate: () => {}, searchQuery: "", ...props }, {
    sidebarThreads: { status: "ready", threads, projects: [project("project", "web"), project("other", "api")] },
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }), saveMain: () => ({ ok: true }), saveGroupOrder: () => ({ ok: true }),
      listLifecycle: () => ({ rows: [] }), listOrder: () => ({ rows: [] }),
      getCaptains: () => { if (!captains) throw new Error("No such method"); return { captains }; },
    } as never,
  });
  await waitFor(() => expect(screen.queryByText("Loading threads…")).toBeNull());
  if (captains?.length) await screen.findByRole("region", { name: "Captains" });
  return view;
}
const names = (within_: HTMLElement) => within(within_).getAllByRole("link").filter(link => link.hasAttribute("data-sidebar-thread-id")).map(link => link.getAttribute("aria-label"));
const section = (name = "Captains") => screen.getByRole("region", { name });
afterEach(cleanup);

describe("Captains in the sidebar", () => {
  it("looks the same as before when there is no Captain", async () => {
    const threads = [loose("one"), fixture("two", "env-2")];
    const draw = async (captains: CaptainSummary[] | null) => { const view = await open(threads, captains); await new Promise(done => setTimeout(done, 30)); const html = view.container.innerHTML.replace(/radix-[^"]*|«[^»]*»|_r_\w+_/g, ""); cleanup(); return html; };
    expect(await draw([])).toBe(await draw(null));
  });

  it("shows Captains first with their Crew below, and not again in the list", async () => {
    await open([
      loose("plain", { createdAt: 9 }), loose("platform", { title: "Platform" }),
      fixture("thread-1", "env-1", { title: "Search filters" }), fixture("member", "env-1", { parentThreadId: "thread-1" }),
      loose("thread-2", { title: "Read the old API" }),
    ], [captain({ needsYou: 2, crew: [crew(1, "Search filters"), crew(2, "Read the old API", { kind: "thread", environmentId: null })] })]);
    expect(names(section())).toEqual(["Platform", "Search filters", "Read the old API"]);
    expect(names(section("Inbox"))).toEqual(["plain"]);
    expect(section().compareDocumentPosition(section("Inbox")) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(section()).getByText("2 need you")).toBeTruthy();
  });

  it("keeps Crew below its Captain when it is pinned, in another project or started by another thread", async () => {
    await open([
      loose("plain"), loose("platform", { title: "Platform", isPinned: true }),
      fixture("thread-1", "env-1", { title: "Pinned card", isPinned: true, createdAt: 3 }),
      fixture("thread-2", "env-2", { title: "Other project", projectId: "other", createdAt: 2 }),
      fixture("thread-3", "env-3", { title: "Started by plain", parentThreadId: "plain", createdAt: 1 }),
    ], [captain({ crew: [crew(1, "a"), crew(2, "b"), crew(3, "c")] })]);
    expect(names(section())).toEqual(["Platform", "Pinned card", "Other project", "Started by plain"]);
    expect(screen.queryByRole("region", { name: "Pinned" })).toBeNull();
    expect(names(section("Inbox"))).toEqual(["plain"]);
  });

  it("shows planned Crew without a thread, and that a Captain is paused", async () => {
    await open([loose("platform", { title: "Platform" })], [captain({ paused: true, crew: [crew(1, "Billing export", { state: "planned", threadId: null, environmentId: null })] })]);
    expect(within(section()).getByText("Billing export")).toBeTruthy();
    expect(within(section()).getByRole("img", { name: "Waiting" })).toBeTruthy();
    expect(within(section()).getByText("Paused")).toBeTruthy();
  });

  it("shows that the Crew works while the Captain itself waits", async () => {
    const row = (over: Partial<PluginSidebarThread>, state: Crew["state"]) => open(
      [loose("platform", { title: "Platform", ...over }), fixture("thread-1", "env-1", { title: "Search filters" })], [captain({ crew: [crew(1, "Search filters", { state })] })]);
    await row({ indicator: "unread-success", isUnread: true }, "working");
    expect(within(section()).getByRole("img", { name: "Its Crew works" })).toBeTruthy();
    cleanup();
    await row({ indicator: "waiting-for-input", indicatorLabel: "Needs input" }, "working");
    expect(within(section()).queryByRole("img", { name: "Its Crew works" })).toBeNull();
    expect(within(section()).getByLabelText("Needs input")).toBeTruthy();
    cleanup();
    await row({}, "finished");
    expect(within(section()).queryByRole("img", { name: "Its Crew works" })).toBeNull();
  });

  it("shows the state of a Crew item as the Overview does, and first what its thread says now", async () => {
    const marks = async (state: Crew["state"], over: Partial<PluginSidebarThread> = {}, member = false) => {
      await open([loose("platform", { title: "Platform" }), fixture("thread-1", "env-1", { title: "Search filters", ...over }), ...(member ? [fixture("member", "env-1", { parentThreadId: "thread-1" })] : [])],
        [captain({ crew: [crew(1, "Search filters", { state })] })]);
      const row = within(section()).getByRole("link", { name: "Search filters" }).parentElement!;
      const found = [within(row).queryAllByRole("img").map(each => each.getAttribute("aria-label")).find(label => label !== "Codex") ?? null, row.querySelector("[data-status]")?.getAttribute("data-status") ?? null];
      cleanup();
      return found;
    };
    const unread = { indicator: "unread-success", isUnread: true } as const;
    expect(await marks("failed", unread)).toEqual(["Failed", null]);
    expect(await marks("failed", unread, true)).toEqual(["Failed", null]);
    expect(await marks("ready")).toEqual(["Ready to merge", null]);
    expect(await marks("finished", { indicator: "runtime" }, true)).toEqual([null, "running"]);
  });

  it("gives the title of a working card the room that the word takes", async () => {
    const card = [fixture("thread-1", "env-1", { title: "Search filters", indicator: "runtime" }), fixture("member", "env-1", { parentThreadId: "thread-1" })];
    await open([loose("platform", { title: "Platform" }), ...card], [captain({ crew: [crew(1, "Search filters")] })]);
    expect(section().querySelector('[data-status="running"]')!.textContent).toBe("");
    cleanup();
    await open(card, []);
    expect(section("Inbox").querySelector('[data-status="running"]')!.textContent).toBe("Working");
  });

  it("folds the Crew of one Captain, and keeps it folded when the user opens another thread", async () => {
    const threads = [loose("plain"), loose("platform", { title: "Platform" }), fixture("thread-1", "env-1", { title: "Search filters" })];
    const captains = [captain({ crew: [crew(1, "Search filters")] })];
    await open(threads, captains);
    fireEvent.click(within(section()).getByRole("button", { name: "Collapse Platform" }));
    expect(names(section())).toEqual(["Platform"]);
    fireEvent.click(screen.getByRole("link", { name: "plain" }));
    expect(names(section())).toEqual(["Platform"]);
    fireEvent.click(within(section()).getByRole("button", { name: "Expand Platform" }));
    expect(names(section())).toEqual(["Platform", "Search filters"]);
  });

  it("returns Crew to the list when the Captain ends or lets it go", async () => {
    await open([loose("platform", { title: "Platform" }), fixture("thread-1", "env-1", { title: "Let go", parentThreadId: "platform" })], [captain()]);
    expect(names(section())).toEqual(["Platform"]);
    expect(names(section("Inbox"))).toEqual(["Let go"]);
    cleanup();
    await open([loose("platform", { title: "Platform" }), fixture("thread-1", "env-1", { title: "Crew" })], []);
    expect(screen.queryByRole("region", { name: "Captains" })).toBeNull();
    expect(names(section("Inbox"))).toEqual(["Crew", "Platform"]);
  });

  it("finds a Captain's Crew by a search and by its project", async () => {
    const threads = [loose("plain"), loose("platform", { title: "Platform" }), fixture("thread-1", "env-1", { title: "Search filters", projectId: "other" })];
    await open(threads, [captain({ crew: [crew(1, "Search filters")] })], { searchQuery: "filters" });
    expect(names(section())).toEqual(["Platform", "Search filters"]);
    expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
  });
});
