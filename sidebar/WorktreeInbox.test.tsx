// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { toast } from "sonner";
import { fixture, project } from "./test-fixtures";
const app = await loadPluginApp(() => import("../app"));
const slot = app.threadLists[0]!;
const props = {
  activeThreadId: "a",
  activeProjectId: "project",
  isCompactViewport: false,
  onNavigate: () => {},
  searchQuery: "",
};
const threads = [
  fixture("a", "one"),
  fixture("a-child", "one", {
    parentThreadId: "a",
    hasPendingInteraction: true,
  }),
  fixture("b", "two"),
  fixture("b-child", "two", { parentThreadId: "b" }),
  fixture("b-root", "two", { createdAt: 2 }),
];
function mount(
  activeThreadId: string | null = "a",
  lifecycle: unknown[] = [],
  twoMain = "b",
) {
  const mains = [
    { projectId: "project", environmentId: "one", threadId: "a" },
    { projectId: "project", environmentId: "two", threadId: twoMain },
  ];
  return renderSlot(
    slot,
    { ...props, activeThreadId },
    {
      sidebarThreads: {
        status: "ready",
        threads,
        projects: [project("project", "Project")],
      },
      rpc: {
        listGroups: () => ({ mains, preferred: [], order: [] }),
        listOrder: () => ({ rows: [] }),
        listLifecycle: () => ({ rows: lifecycle }),
        settle: () => ({ ok: true }),
        saveMain: (input) => {
          const r = input as (typeof mains)[number];
          mains.find((m) => m.environmentId === r.environmentId)!.threadId =
            r.threadId;
          return { ok: true };
        },
      },
    },
  );
}
afterEach(cleanup);
it("settles each thread below a main row and only one from a row with none below", async () => {
  const view = mount("b");
  for (const [id, label, input] of [
    ["b", "Settle all 3 threads", { threadId: "b", below: ["b-root", "b-child"] }],
    ["b-child", "Settle thread", { threadId: "b-child" }],
  ] as const) {
    fireEvent.pointerDown(await screen.findByRole("button", { name: `Actions for ${id}` }),
      { button: 0, ctrlKey: false });
    fireEvent.click(await screen.findByRole("menuitem", { name: label }));
    await waitFor(() => expect(view.rpcCalls).toContainEqual({ method: "settle", input }));
  }
});
it("opens only the selected worktree and follows external child navigation", async () => {
  const view = mount();
  expect(await screen.findByRole("link", { name: "a-child" })).toBeDefined();
  expect(screen.queryByRole("link", { name: "b-child" })).toBeNull();
  const Component = slot.component;
  view.rerender(<Component {...props} activeThreadId="b-child" />);
  expect(await screen.findByRole("link", { name: "b-child" })).toBeDefined();
  expect(screen.queryByRole("link", { name: "a-child" })).toBeNull();
  expect(screen.getByText("1 needs input")).toBeDefined();
  expect(view.navigateCalls).toEqual([]);
});
it("keeps the group open when selecting a child, and collapses after selecting another main", async () => {
  const view = mount();
  fireEvent.click(await screen.findByRole("link", { name: "a-child" }));
  const Component = slot.component;
  view.rerender(<Component {...props} activeThreadId="a-child" />);
  expect(screen.getByRole("link", { name: "a-child" })).toBeDefined();
  fireEvent.click(screen.getByRole("link", { name: "b" }));
  view.rerender(<Component {...props} activeThreadId="b" />);
  expect(screen.queryByRole("link", { name: "a-child" })).toBeNull();
  expect(screen.getByRole("link", { name: "b-child" })).toBeDefined();
  expect(view.navigateCalls).toEqual([
    { method: "toThread", threadId: "a-child", options: { split: false } },
    { method: "toThread", threadId: "b", options: { split: false } },
  ]);
});
it("lets the chevron inspect one group without opening a thread", async () => {
  const view = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Expand b" }));
  expect(screen.queryByRole("link", { name: "a-child" })).toBeNull();
  expect(screen.getByRole("link", { name: "b-child" })).toBeDefined();
  expect(view.navigateCalls).toHaveLength(0);
});
it("reveals a selected settled child without restoring its lifecycle", async () => {
  const view = mount("b-child", [
    {
      threadId: "b-child",
      settledAt: 200,
      snoozedAt: null,
      snoozedUntil: null,
    },
  ]);
  expect(await screen.findByRole("link", { name: "b-child" })).toBeDefined();
  expect(view.rpcCalls.some((c) => c.method === "unsettle")).toBe(false);
});
it("offers a root but not a child as main thread, without changing thread parents", async () => {
  const view = mount("b");
  const open = async (id: string) =>
    fireEvent.pointerDown(
      await screen.findByRole("button", { name: `Actions for ${id}` }),
      { button: 0, ctrlKey: false },
    );
  await open("b-child");
  await screen.findByRole("menuitem", { name: "Settle thread" });
  expect(
    screen.queryByRole("menuitem", { name: "Use as main thread" }),
  ).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await open("b-root");
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Use as main thread" }),
  );
  await waitFor(() =>
    expect(view.rpcCalls).toContainEqual({
      method: "saveMain",
      input: expect.objectContaining({
        environmentId: "two",
        threadId: "b-root",
      }),
    }),
  );
  expect(view.navigateCalls).toHaveLength(0);
});
it("repairs a saved child main to its root once", async () => {
  const info = vi.spyOn(toast, "info");
  const view = mount("b", [], "b-child");
  await waitFor(() =>
    expect(view.rpcCalls.filter((c) => c.method === "listGroups")).toHaveLength(
      2,
    ),
  );
  expect(view.rpcCalls.filter((c) => c.method === "saveMain")).toEqual([
    {
      method: "saveMain",
      input: {
        projectId: "project",
        environmentId: "two",
        threadId: "b",
        expectedThreadId: "b-child",
      },
    },
  ]);
  expect(info.mock.calls).toEqual([["Main thread changed to b."]]);
  info.mockRestore();
});
it("shows an alert and no thread list when lifecycle data cannot load", async () => {
  renderSlot(slot, props, {
    sidebarThreads: { status: "ready", threads, projects: [] },
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }),
      listOrder: () => ({ rows: [] }),
      listLifecycle: () => {
        throw new Error("offline");
      },
    },
  });
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Could not load Treelanes.",
  );
  expect(screen.queryByText("No threads yet")).toBeNull();
  expect(screen.queryByRole("link")).toBeNull();
});

it("discards an old manual expansion when navigation returns to a main thread", async () => {
  const view = mount();
  fireEvent.click(await screen.findByRole("button", { name: "Expand b" }));
  const Component = slot.component;
  view.rerender(<Component {...props} activeThreadId="b" />);
  view.rerender(<Component {...props} activeThreadId="a" />);
  expect(await screen.findByRole("link", { name: "a-child" })).toBeDefined();
  expect(screen.queryByRole("link", { name: "b-child" })).toBeNull();
});
it("reloads lifecycle state when the connection returns", async () => {
  let online = false;
  const view = renderSlot(slot, props, {
    sidebarThreads: { status: "ready", threads, projects: [] },
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }),
      saveMain: () => ({ ok: true }),
      listOrder: () => ({ rows: [] }),
      listLifecycle: () => {
        if (!online) throw new Error("offline");
        return { rows: [] };
      },
    },
  });
  expect(await screen.findByRole("alert")).toBeDefined();
  online = true;
  await view.behavior.setRealtimeConnectionState("reconnecting");
  await view.behavior.setRealtimeConnectionState("connected");
  expect(await screen.findByRole("link", { name: "a-child" })).toBeDefined();
});

it("shows Luna titles, the agent spinner, the card's running status, and PR links", async () => {
  const source = [
    fixture("main", "env"),
    fixture("child", "env", {
      parentThreadId: "main",
      title: "Workflow TDD [env_abc:tdd:1]",
      originPluginId: "treelanes",
      indicator: "runtime",
      indicatorLabel: "Agent running",
    }),
  ];
  renderSlot(
    slot,
    { ...props, activeThreadId: "main" },
    {
      sidebarThreads: {
        status: "ready",
        threads: source,
        projects: [project("project", "Project")],
      },
      rpc: {
        listGroups: () => ({
          mains: [
            { projectId: "project", environmentId: "env", threadId: "main" },
          ],
          preferred: [],
          order: [],
        }),
        listOrder: () => ({ rows: [] }),
        listLifecycle: () => ({ rows: [] }),
        listTitles: () => ({
          rows: [
            {
              threadId: "child",
              original: source[1].title,
              generated: "Test invoice payments",
            },
          ],
        }),
        // One row for the worktree: its Main Thread and Child Row share it.
        pullRequests: () => ({
          env: {
            outcome: "available",
            pullRequest: {
              number: 123,
              title: "Invoice payments",
              url: "https://github.com/example/repo/pull/123",
              state: "open",
              attention: "none",
            },
          },
        }),
      },
    },
  );
  expect(
    await screen.findByRole("link", { name: "Test invoice payments" }),
  ).toBeDefined();
  expect(screen.getByLabelText("Agent running").getAttribute("data-icon")).toBe(
    "Loading",
  );
  const card = screen.getByRole("link", { name: "main" }).closest("li")!;
  const status = card.querySelector("[data-status]")!;
  expect(status.getAttribute("data-status")).toBe("running");
  expect(status.textContent).toBe("Working");
  expect(card.querySelector("[aria-live='polite']")!.textContent).toBe(
    "1 running",
  );
  const cardBadge = await within(card).findByRole("link", {
    name: "PR #123 - Open: Invoice payments",
  });
  expect(cardBadge.getAttribute("href")).toBe(
    "https://github.com/example/repo/pull/123",
  );
  const childBadge = await screen.findByRole("link", { name: "#123" });
  expect(childBadge.getAttribute("href")).toBe(
    "https://github.com/example/repo/pull/123",
  );
  expect(childBadge.closest("li")?.textContent).toContain(
    "Test invoice payments",
  );
  expect(source[1].title).toBe("Workflow TDD [env_abc:tdd:1]");
});

function mountWorktree(
  source: ReturnType<typeof fixture>[],
  titles: { threadId: string; original: string; generated: string }[] = [],
  activeThreadId = "main",
) {
  return renderSlot(
    slot,
    { ...props, activeThreadId },
    {
      sidebarThreads: {
        status: "ready",
        threads: source,
        projects: [project("project", "Project")],
      },
      rpc: {
        listGroups: () => ({
          mains: [
            { projectId: "project", environmentId: "env", threadId: "main" },
          ],
          preferred: [],
          order: [],
        }),
        listOrder: () => ({ rows: [] }),
        listLifecycle: () => ({ rows: [] }),
        listTitles: () => ({ rows: titles }),
      },
    },
  );
}
const follows = (earlier: Element, later: Element) =>
  Boolean(
    earlier.compareDocumentPosition(later) & Node.DOCUMENT_POSITION_FOLLOWING,
  );

it("shows a board worker's Setup Step title without offering Regenerate title", async () => {
  const runName = "Workflow TDD [env_58xxv6nf3t:tdd:1795162300141]";
  const view = mountWorktree(
    [
      fixture("main", "env"),
      fixture("worker", "env", {
        parentThreadId: "main",
        title: runName,
        originPluginId: "treelanes",
      }),
    ],
    [{ threadId: "worker", original: runName, generated: "Write the failing tests" }],
  );
  expect(
    await screen.findByRole("link", { name: "Write the failing tests" }),
  ).toBeDefined();
  expect(screen.queryByText(runName)).toBeNull();
  expect(view.rpcCalls.filter((call) => call.method === "listTitles")).toEqual([
    { method: "listTitles", input: { threadIds: ["worker"] } },
  ]);
  fireEvent.contextMenu(await screen.findByText("Write the failing tests"));
  const menu = await screen.findByRole("menu", { name: "Thread actions" });
  expect(within(menu).getByText("Pin")).toBeDefined();
  expect(within(menu).queryByText("Regenerate title")).toBeNull();
});

it("shows a human rename of a board worker instead of its Setup Step title", async () => {
  mountWorktree(
    [
      fixture("main", "env"),
      fixture("worker", "env", {
        parentThreadId: "main",
        title: "My own name",
        originPluginId: "treelanes",
      }),
    ],
    [
      {
        threadId: "worker",
        original: "Workflow TDD [env_58xxv6nf3t:tdd:1795162300141]",
        generated: "Write the failing tests",
      },
    ],
  );
  expect(await screen.findByRole("link", { name: "My own name" })).toBeDefined();
  expect(screen.queryByText("Write the failing tests")).toBeNull();
});

it("lays out a Child Row on one line: title, time, then the agent glyph", async () => {
  mountWorktree([
    fixture("main", "env"),
    fixture("child", "env", {
      parentThreadId: "main",
      title: "A long child thread title",
      providerId: "claude-code",
      updatedAt: Date.now() - (3 * 3_600_000 + 60_000),
    }),
  ]);
  const link = await screen.findByRole("link", {
    name: "A long child thread title",
  });
  const item = link.closest("li")!;
  const title = within(item).getByText("A long child thread title");
  const time = within(item).getByText("3h");
  const glyph = within(item).getByRole("img", { name: "Claude Code" });
  expect(title.className).toContain("truncate");
  expect(title.className).not.toContain("line-clamp");
  expect(follows(title, time)).toBe(true);
  expect(follows(time, glyph)).toBe(true);
  expect(glyph.closest(".sr-only")).toBeNull();
  expect(glyph.getAttribute("class")).toContain("size-3.5");
  expect(glyph.getAttribute("class")).toContain("opacity-60");
  const line = title.parentElement!;
  expect(line.contains(time)).toBe(true);
  expect(line.contains(glyph)).toBe(true);
  const button = within(item).getByRole("button", {
    name: "Actions for A long child thread title",
  });
  expect(line.contains(button)).toBe(true);
  expect(button.closest("[hidden], [aria-hidden='true'], .invisible, .hidden")).toBeNull();
  button.focus();
  expect(document.activeElement).toBe(button);
});

it("shows a Worktree Card's menu button only on hover, focus, an open menu or a touch screen", async () => {
  mountWorktree(
    [fixture("main", "env", { providerId: "claude-code" })],
    [],
    "elsewhere",
  );
  const link = await screen.findByRole("link", { name: "main" });
  const item = link.closest("li")!;
  const button = within(item).getByRole("button", { name: /actions/i });
  const wrapper = button.closest("[data-card-menu]")!;
  const classes = wrapper.getAttribute("class")!.split(" ");
  expect(classes).toEqual(
    expect.arrayContaining([
      "opacity-0",
      "group-hover/card:opacity-100",
      "group-focus-within/card:opacity-100",
      "pointer-coarse:opacity-100",
    ]),
  );
  button.focus();
  expect(document.activeElement).toBe(button);
});

it("starts a Worktree Card's meta line with the agent glyph", async () => {
  mountWorktree(
    [
      fixture("main", "env", { providerId: "claude-code" }),
      fixture("child", "env", { parentThreadId: "main", providerId: "codex" }),
    ],
    [],
    "elsewhere",
  );
  const link = await screen.findByRole("link", { name: "main" });
  const item = link.closest("li")!;
  const meta = within(item).getByText("same-branch");
  const toggle = within(item).getByRole("button", { name: "Expand main" });
  const glyph = within(item).getByRole("img", { name: "Claude Code" });
  expect(toggle.textContent).toContain("2 threads");
  expect(follows(glyph, meta)).toBe(true);
  expect(follows(meta, toggle)).toBe(true);
  expect(meta.closest(".truncate")).not.toBeNull();
  expect(glyph.getAttribute("class")).toContain("size-3");
  expect(glyph.getAttribute("class")).toContain("text-muted-foreground/70");
});

it("asks for the titles of every board worker in bounded batches", async () => {
  const workers = Array.from({ length: 501 }, (_, index) =>
    fixture(`worker-${String(index).padStart(3, "0")}`, "env", {
      parentThreadId: "main",
      title: `Workflow TDD [env_abc:tdd:${index}]`,
      originPluginId: "treelanes",
    }),
  );
  const view = mountWorktree(
    [fixture("main", "env"), fixture("own", "env", { parentThreadId: "main" }), ...workers],
    [],
    "elsewhere",
  );
  await waitFor(() =>
    expect(view.rpcCalls.filter((call) => call.method === "listTitles")).toHaveLength(2),
  );
  const batches = view.rpcCalls
    .filter((call) => call.method === "listTitles")
    .map((call) => (call.input as { threadIds: string[] }).threadIds);
  expect(batches.map((ids) => ids.length)).toEqual([500, 1]);
  expect(batches.flat().sort()).toEqual(workers.map((worker) => worker.id));
});

it("keeps a Child Row's menu button shown while its menu is open", async () => {
  mountWorktree([
    fixture("main", "env"),
    fixture("child", "env", {
      parentThreadId: "main",
      updatedAt: Date.now() - (3 * 3_600_000 + 60_000),
    }),
  ]);
  const button = await screen.findByRole("button", { name: "Actions for child" });
  const time = screen.getByText("3h").parentElement!;
  expect(button.parentElement!.classList.contains("opacity-0")).toBe(true);
  fireEvent.pointerDown(button, { button: 0, ctrlKey: false });
  await screen.findByRole("menuitem", { name: "Pin" });
  expect(button.parentElement!.classList.contains("opacity-100")).toBe(true);
  expect(button.parentElement!.classList.contains("opacity-0")).toBe(false);
  expect(time.classList.contains("opacity-0")).toBe(true);
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() =>
    expect(button.parentElement!.classList.contains("opacity-0")).toBe(true),
  );
});

const nest = (over: object = {}) => renderSlot(slot, { ...props, activeThreadId: null, ...over }, {
  sidebarThreads: { status: "ready", projects: [project("project", "Project")], threads: [
    fixture("lead", "one"), fixture("side", "two", { parentThreadId: "lead", title: "Checkout bug" }), fixture("third", "three", { parentThreadId: "lead" })] },
  rpc: {
    listGroups: () => ({ mains: [], preferred: [], order: [] }), listOrder: () => ({ rows: [] }), listLifecycle: () => ({ rows: [] }),
    saveMain: () => ({ ok: true }), saveGroupOrder: () => ({ ok: true }),
  },
});

it("shows the row that a search found inside a folded branch", async () => {
  nest({ searchQuery: "checkout" });
  expect(await screen.findByRole("link", { name: "Checkout bug" })).toBeDefined();
});

it("changes the order of worktrees below one thread", async () => {
  const view = nest({ activeThreadId: "lead" });
  const names = () => screen.getAllByRole("link").map((link) => link.getAttribute("aria-label")).filter((name) => ["Checkout bug", "third"].includes(name!));
  await screen.findByRole("link", { name: "third" });
  const [first, second] = names();
  fireEvent.pointerDown(screen.getByRole("button", { name: `Actions for ${second}` }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Move up" }));
  const id = (name: string | null | undefined) => JSON.stringify(["project", name === "third" ? "three" : "two"]);
  await waitFor(() => expect(view.rpcCalls).toContainEqual({ method: "saveGroupOrder", input: { groupIds: [id(second), id(first)] } }));
});

it("folds a team below its lead, opens it on selection, and nests a worktree that a thread started", async () => {
  const team = [
    fixture("main", "one"),
    fixture("lead", "one", { parentThreadId: "main" }),
    fixture("parser", "one", { parentThreadId: "lead", hasPendingInteraction: true }),
    fixture("side", "two", { parentThreadId: "main" }),
    fixture("side-child", "two", { parentThreadId: "side" }),
  ];
  const open = (activeThreadId: string) => ({
    ...props,
    activeThreadId,
  });
  const view = renderSlot(slot, open("main"), {
    sidebarThreads: { status: "ready", threads: team, projects: [project("project", "Project")] },
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }),
      listOrder: () => ({ rows: [] }),
      listLifecycle: () => ({ rows: [] }),
      saveMain: () => ({ ok: true }),
      settle: () => ({ ok: true }),
    },
  });
  const shown = () => screen.getAllByRole("link").map((link) => link.getAttribute("aria-label")).filter((name) => team.some((t) => t.id === name));
  await screen.findByRole("link", { name: "lead" });
  expect(shown()).toEqual(["main", "lead", "side"]);
  // The folded row says what is below it.
  const lead = screen.getByRole("link", { name: "lead" }).closest("li")!;
  expect(within(lead).getByText("Input")).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: "Expand lead" }));
  expect(shown()).toEqual(["main", "lead", "parser", "side"]);
  fireEvent.click(screen.getByRole("button", { name: "Collapse lead" }));
  expect(shown()).toEqual(["main", "lead", "side"]);
  const Component = slot.component;
  view.rerender(<Component {...open("parser")} />);
  await waitFor(() => expect(shown()).toEqual(["main", "lead", "parser", "side"]));
  view.rerender(<Component {...open("side-child")} />);
  await waitFor(() => expect(shown()).toEqual(["main", "lead", "side", "side-child"]));
  // A nested worktree settles without the thread that started it.
  fireEvent.pointerDown(screen.getByRole("button", { name: "Actions for side" }), { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Settle all 2 threads" }));
  await waitFor(() => expect(view.rpcCalls).toContainEqual({ method: "settle", input: { threadId: "side", below: ["side-child"] } }));
});

/** One thread that started two other worktrees, over a store that settles what the sidebar asks for. */
function audit(settled: string[], over: Record<string, object> = {}) {
  const rows = new Set(settled);
  return renderSlot(slot, { ...props, activeThreadId: null }, {
    sidebarThreads: { status: "ready", projects: [project("project", "Project")], threads: [
      fixture("audit", "one"),
      fixture("fix", "two", { parentThreadId: "audit", ...over.fix }),
      fixture("worker", "two", { parentThreadId: "fix", ...over.worker }),
      fixture("other-fix", "three", { parentThreadId: "audit" })] },
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }), listOrder: () => ({ rows: [] }), saveMain: () => ({ ok: true }),
      listLifecycle: () => ({ rows: [...rows].map((threadId) => ({ threadId, settledAt: 5, snoozedUntil: null, snoozedAt: null })) }),
      settle: (input) => {
        const { threadId, below = [] } = input as { threadId: string; below?: string[] };
        for (const id of [threadId, ...below]) rows.add(id);
        return { ok: true };
      },
    },
  });
}
const openMenu = async (id: string) =>
  fireEvent.pointerDown(await screen.findByRole("button", { name: `Actions for ${id}` }), { button: 0, ctrlKey: false });

it.each([[[]], [["audit"]]])("moves a thread and the worktrees it started to Settled (settled before: %j)", async (settled) => {
  audit(settled);
  await openMenu("audit");
  fireEvent.click(await screen.findByRole("menuitem", { name: "Settle all 4 threads" }));
  const shelf = await screen.findByRole("region", { name: "Settled" });
  expect(within(shelf).getByText(/Settled \(1\)/)).toBeDefined();
  expect(screen.queryByRole("region", { name: "Inbox" })).toBeNull();
});

it("does not offer Settle while a thread in a worktree below has live work", async () => {
  audit([], { worker: { indicator: "runtime" } });
  await openMenu("audit");
  await screen.findByRole("menuitem", { name: "Pin" });
  expect(screen.queryByRole("menuitem", { name: /Settle/ })).toBeNull();
});
it("opens the Settled shelf when a search finds a thread on it", async () => {
  const row = (threadId: string) => ({ threadId, settledAt: 5, snoozedUntil: null, snoozedAt: null });
  renderSlot(slot, { ...props, activeThreadId: null, searchQuery: "checkout" }, {
    sidebarThreads: { status: "ready", projects: [project("project", "Project")], threads: [
      fixture("other", "one"), fixture("old", "two", { title: "Checkout bug" })] },
    rpc: { listGroups: () => ({ mains: [], preferred: [], order: [] }), listOrder: () => ({ rows: [] }), listLifecycle: () => ({ rows: [row("old")] }), saveMain: () => ({ ok: true }) },
  });
  await screen.findByRole("link", { name: "Checkout bug" });
});
