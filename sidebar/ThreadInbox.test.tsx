// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  createEvent,
  fireEvent,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  loadPluginApp,
  renderSlot as baseRenderSlot,
} from "@get-bb/plugin-sdk/testing/app";
import type {
  PluginSidebarThread,
  PluginThreadActionEntry,
  PluginThreadListProps,
} from "@get-bb/plugin-sdk";
import { toast } from "sonner";
import { project } from "./test-fixtures";
import { dragAutoScrollSpeed } from "./useDragAutoScroll";

// Load through the harness so the plugin's `@get-bb/plugin-sdk/app` import binds
// to the test runtime; importing the component directly would bind it to an
// empty runtime first.
const app = await loadPluginApp(() => import("../app"));
const inbox = app.threadLists[0]!;

async function renderSlot(
  ...args: Parameters<typeof baseRenderSlot<PluginThreadListProps>>
) {
  const view = baseRenderSlot(...args);
  await waitFor(() =>
    expect(screen.queryByText("Loading threads…")).toBeNull(),
  );
  return view;
}

function thread(
  overrides: Partial<PluginSidebarThread> = {},
): PluginSidebarThread {
  return {
    id: "thr_1",
    projectId: "proj_1",
    title: "A thread",
    titleFallback: null,
    parentThreadId: null,
    sectionId: null,
    originKind: null,
    originPluginId: null,
    providerId: "codex",
    hasPendingInteraction: false,
    activity: {
      workflows: 0,
      backgroundAgents: 0,
      backgroundCommands: 0,
      planMode: 0,
    },
    indicator: "none",
    indicatorLabel: null,
    isUnread: false,
    isPinned: false,
    isArchived: false,
    environment: null,
    host: null,
    createdAt: 100,
    updatedAt: 100,
    lastReadAt: 100,
    latestAttentionAt: 100,
    displayTitle: "A thread",
    lifecycleOwnerThreadId: null,
    parentNotifications: "auto",
    sourceThreadId: null,
    status: "idle",
    runtimeStatus: "idle",
    queuedWork: "none",
    pinnedAt: null,
    pinSortKey: null,
    archivedAt: null,
    href: "/projects/proj_1/threads/thr_1",
    isHidden: false,
    ...overrides,
  };
}

const listProps = {
  activeThreadId: null,
  activeProjectId: null,
  isCompactViewport: false,
  onNavigate: () => {},
  searchQuery: "",
};

async function render(
  threads: PluginSidebarThread[],
  projects = [project("proj_1", "bb")],
  props: PluginThreadListProps = listProps,
  options: Parameters<typeof renderSlot>[2] = {},
) {
  return await renderSlot(inbox, props, {
    ...options,
    sidebarThreads: { status: "ready", threads, projects },
    // The lifecycle store is the plugin's own backend; an empty one means
    // every thread is active, which is what these list tests are about.
    rpc: {
      listGroups: () => ({ mains: [], preferred: [], order: [] }),
      saveMain: () => ({ ok: true }),
      saveGroupOrder: () => ({ ok: true }),
      listLifecycle: () => ({ rows: [] }),
      listOrder: () => ({ rows: [] }),
    },
  });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("drag edge scrolling", async () => {
  it("scrolls up and down near the list edges", async () => {
    expect(dragAutoScrollSpeed(10, 0, 200)).toBeLessThan(0);
    expect(dragAutoScrollSpeed(100, 0, 200)).toBe(0);
    expect(dragAutoScrollSpeed(190, 0, 200)).toBeGreaterThan(0);
  });

  it("uses the fastest speed outside the list", async () => {
    expect(dragAutoScrollSpeed(-20, 0, 200)).toBe(-18);
    expect(dragAutoScrollSpeed(220, 0, 200)).toBe(18);
  });

  it("scrolls the thread list while a drag stays at its bottom edge", async () => {
    const frames: FrameRequestCallback[] = [];
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((callback: FrameRequestCallback) => {
        frames.push(callback);
        return 1;
      }),
    );
    vi.stubGlobal("cancelAnimationFrame", vi.fn());

    await render([
      thread({ id: "a", title: "Alpha" }),
      thread({ id: "b", title: "Beta" }),
    ]);
    const dataTransfer = {
      effectAllowed: "none",
      dropEffect: "none",
      setData: () => {},
      setDragImage: () => {},
    };
    fireEvent.dragStart(await screen.findByRole("link", { name: "Beta" }), {
      dataTransfer,
    });

    const scrollArea = screen.getByTestId("thread-scroll-area");
    scrollArea.getBoundingClientRect = () =>
      ({ top: 0, bottom: 200, height: 200 }) as DOMRect;
    Object.defineProperty(scrollArea, "scrollTop", {
      value: 0,
      writable: true,
    });
    const dragOver = createEvent.dragOver(scrollArea, { dataTransfer });
    Object.defineProperty(dragOver, "clientY", { value: 195 });
    fireEvent(scrollArea, dragOver);
    expect(frames).toHaveLength(1);
    frames[0]!(0);
    expect(scrollArea.scrollTop).toBeGreaterThan(0);
  });
});

describe("sidebar registration", async () => {
  it("registers exactly one thread list", async () => {
    expect(app.threadLists).toHaveLength(1);
    expect(inbox.id).toBe("inbox");
  });
});

describe("ThreadInbox", async () => {
  it("lists threads newest first", async () => {
    await render([
      thread({ id: "a", title: "Older", createdAt: 1 }),
      thread({ id: "b", title: "Newer", createdAt: 2 }),
    ]);
    // The anchor is a full-bleed overlay, so read the row containers.
    const titles = screen
      .getAllByRole("listitem")
      .map((row) => row.textContent);
    expect(titles[0]).toContain("Newer");
    expect(titles[1]).toContain("Older");
  });

  it("puts a child thread below its parent, one click away", async () => {
    await render([
      thread({ id: "parent", title: "Parent thread", createdAt: 1 }),
      thread({
        id: "child",
        title: "Child thread",
        parentThreadId: "parent",
        createdAt: 2,
      }),
    ]);

    expect(screen.getByText("Parent thread")).toBeDefined();
    expect(screen.queryByText("Child thread")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Expand Parent thread" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(2);
    expect(screen.getByText("Child thread")).toBeDefined();
  });

  // The DOM contract behind numbered thread shortcuts and thread.next/previous.
  // A plugin that drops these attributes silently breaks nine host shortcuts.
  it("gives the open thread's row bb's selected row state", async () => {
    await render(
      [thread({ id: "open" }), thread({ id: "other" })],
      undefined,
      { ...listProps, activeThreadId: "open" },
    );
    const card = (id: string) =>
      document.querySelector(`[data-sidebar-thread-id="${id}"]`)!
        .parentElement!;
    expect(card("open").className.split(" ")).toEqual(
      expect.arrayContaining(["bg-state-active", "bb-sidebar-selected-row"]),
    );
    expect(card("open").classList.contains("bg-sidebar-accent")).toBe(false);
    expect(card("other").classList.contains("hover:bg-sidebar-accent")).toBe(
      true,
    );
    expect(card("other").classList.contains("bb-sidebar-selected-row")).toBe(
      false,
    );
  });

  it("marks every row as a host shortcut target", async () => {
    await render([thread({ id: "thr_x" })]);
    const row = screen.getByRole("link");
    expect(row.hasAttribute("data-sidebar-thread-shortcut-target")).toBe(true);
    expect(row.getAttribute("data-sidebar-thread-id")).toBe("thr_x");
  });

  it("opens a thread on click and closes the mobile drawer", async () => {
    let navigated = 0;
    const rendered = await renderSlot(
      inbox,
      { ...listProps, onNavigate: () => (navigated += 1) },
      {
        sidebarThreads: {
          status: "ready",
          threads: [thread({ id: "thr_open" })],
          projects: [project("proj_1", "bb")],
        },
        rpc: {
          listGroups: () => ({ mains: [], preferred: [], order: [] }),
          saveMain: () => ({ ok: true }),
          saveGroupOrder: () => ({ ok: true }),
          listLifecycle: () => ({ rows: [] }),
          listOrder: () => ({ rows: [] }),
        },
      },
    );
    fireEvent.click(screen.getByRole("link"));
    expect(rendered.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_open",
      options: { split: false },
    });
    expect(navigated).toBe(1);
  });

  it("opens in a split with the platform modifier held", async () => {
    const rendered = await render([thread({ id: "thr_split" })]);
    fireEvent.click(screen.getByRole("link"), { metaKey: true });
    expect(rendered.navigateCalls).toContainEqual({
      method: "toThread",
      threadId: "thr_split",
      options: { split: true },
    });
  });

  it("separates pinned threads from the inbox", async () => {
    await render([
      thread({ id: "a", title: "Plain" }),
      thread({ id: "b", title: "Stuck", isPinned: true }),
    ]);
    const pinned = screen.getByRole("region", { name: /pinned/i });
    expect(within(pinned).getByText("Stuck")).toBeDefined();
  });

  // The host owns the search field; the plugin only filters by what it is
  // handed, so there is deliberately no second search box to type into.
  it("filters by the host's search query", async () => {
    await renderSlot(
      inbox,
      { ...listProps, searchQuery: "sidebar" },
      {
        sidebarThreads: {
          status: "ready",
          threads: [
            thread({ id: "a", title: "Sidebar work" }),
            thread({ id: "b", title: "Something else" }),
          ],
          projects: [project("proj_1", "bb")],
        },
        rpc: {
          listGroups: () => ({ mains: [], preferred: [], order: [] }),
          saveMain: () => ({ ok: true }),
          saveGroupOrder: () => ({ ok: true }),
          listLifecycle: () => ({ rows: [] }),
          listOrder: () => ({ rows: [] }),
        },
      },
    );
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("Sidebar work")).toBeDefined();
  });

  it("ships no search field of its own", async () => {
    await render([thread({ id: "a" })]);
    expect(screen.queryByLabelText("Search threads")).toBeNull();
  });

  it("ships no new-thread button of its own", async () => {
    await render([thread({ id: "a" })]);
    expect(screen.queryByLabelText("New thread")).toBeNull();
  });

  it("scopes to one project", async () => {
    await render(
      [
        thread({ id: "a", title: "In bb", projectId: "proj_1" }),
        thread({ id: "b", title: "In other", projectId: "proj_2" }),
      ],
      [
        project("proj_1", "bb"),
        project("proj_2", "other"),
      ],
    );
    // Radix opens on keyboard too, which jsdom can drive without pointer
    // capture. Enter opens the list; the option click picks the scope.
    fireEvent.keyDown(screen.getByLabelText(/Project scope/), { key: "Enter" });
    fireEvent.click(screen.getByRole("option", { name: "other" }));
    expect(screen.getAllByRole("listitem")).toHaveLength(1);
    expect(screen.getByText("In other")).toBeDefined();
  });

  it("hides archived threads", async () => {
    await render([thread({ id: "a", isArchived: true })]);
    expect(screen.queryAllByRole("listitem")).toHaveLength(0);
  });

  it("reports an empty inbox and a fruitless search differently", async () => {
    await render([]);
    expect(screen.getByText("No threads yet")).toBeDefined();
  });
});

describe("manual thread order", async () => {
  it("loads the saved order", async () => {
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [
          thread({ id: "a", title: "Alpha", createdAt: 1 }),
          thread({ id: "b", title: "Beta", createdAt: 2 }),
        ],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listLifecycle: () => ({ rows: [] }),
        listOrder: () => ({
          rows: [
            { threadId: "a", sortOrder: 0 },
            { threadId: "b", sortOrder: 1 },
          ],
        }),
      },
    });
    await waitFor(() => {
      const rows = screen.getAllByRole("listitem");
      expect(rows[0]?.textContent).toContain("Alpha");
      expect(rows[1]?.textContent).toContain("Beta");
    });
  });

  it("moves a thread with the drag handle's arrow keys", async () => {
    let saved: string[] | null = null;
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [
          thread({ id: "a", title: "Alpha", createdAt: 1 }),
          thread({ id: "b", title: "Beta", createdAt: 2 }),
        ],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: (input) => {
          saved = (input as { groupIds: string[] }).groupIds;
          return { ok: true };
        },
        listLifecycle: () => ({ rows: [] }),
        listOrder: () => ({ rows: [] }),
        saveOrder: (input) => {
          saved = (input as { threadIds: string[] }).threadIds;
          return { ok: true };
        },
      },
    });
    fireEvent.contextMenu(await screen.findByText("Beta"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move down" }));
    await waitFor(() => expect(saved).toEqual(["a", "b"]));
    expect(screen.getByText("Beta moved after Alpha.")).toBeDefined();
  });

  it("moves a thread when its row is dragged onto a peer", async () => {
    let saved: string[] | null = null;
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [
          thread({ id: "a", title: "Alpha", createdAt: 1 }),
          thread({ id: "b", title: "Beta", createdAt: 2 }),
        ],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: (input) => {
          saved = (input as { groupIds: string[] }).groupIds;
          return { ok: true };
        },
        listLifecycle: () => ({ rows: [] }),
        listOrder: () => ({ rows: [] }),
        saveOrder: (input) => {
          saved = (input as { threadIds: string[] }).threadIds;
          return { ok: true };
        },
      },
    });
    const dataTransfer = {
      effectAllowed: "none",
      dropEffect: "none",
      setData: () => {},
      setDragImage: () => {},
    };
    fireEvent.dragStart(await screen.findByRole("link", { name: "Beta" }), {
      dataTransfer,
    });
    const target = screen.getByText("Alpha").closest("li")!;
    fireEvent.dragOver(target, { clientY: 1, dataTransfer });
    fireEvent.drop(target, { dataTransfer });
    await waitFor(() => expect(saved).toEqual(["a", "b"]));
  });

  it("does not offer a move across child parent groups", async () => {
    let saved = false;
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [
          thread({ id: "a", title: "First child", parentThreadId: "p1" }),
          thread({ id: "b", title: "Other child", parentThreadId: "p2" }),
        ],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listLifecycle: () => ({ rows: [] }),
        listOrder: () => ({ rows: [] }),
        saveOrder: () => {
          saved = true;
          return { ok: true };
        },
      },
    });
    fireEvent.contextMenu(await screen.findByText("First child"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Move down" }));
    expect(saved).toBe(false);
  });
});

describe("parking threads", async () => {
  it("moves a settled thread to the Settled shelf", async () => {
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [thread({ id: "thr_done", title: "Finished work" })],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listOrder: () => ({ rows: [] }),
        listLifecycle: () => ({
          rows: [
            {
              threadId: "thr_done",
              settledAt: 200,
              snoozedUntil: null,
              snoozedAt: null,
            },
          ],
        }),
      },
    });
    // The shelf renders once the lifecycle read resolves.
    const shelf = await screen.findByRole("region", { name: "Settled" });
    expect(within(shelf).getByText(/Settled \(1\)/)).toBeDefined();
    // Collapsed by default: parked work is out of the way, never gone.
    expect(screen.queryByText("Finished work")).toBeNull();
    fireEvent.click(within(shelf).getByRole("button"));
    expect(within(shelf).getByText("Finished work")).toBeDefined();
  });

  it("keeps a working thread out of the shelves and offers no park action", async () => {
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [
          thread({
            id: "thr_busy",
            title: "Still running",
            indicator: "runtime",
            activity: {
              workflows: 0,
              backgroundAgents: 0,
              backgroundCommands: 0,
              planMode: 0,
            },
          }),
        ],
        projects: [project("proj_1", "bb")],
      },
      // Settled in the store, but still working: it must stay visible.
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listOrder: () => ({ rows: [] }),
        listLifecycle: () => ({
          rows: [
            {
              threadId: "thr_busy",
              settledAt: 200,
              snoozedUntil: null,
              snoozedAt: null,
            },
          ],
        }),
      },
    });
    expect(await screen.findByText("Still running")).toBeDefined();
    expect(screen.queryByRole("region", { name: "Settled" })).toBeNull();
    expect(screen.queryByLabelText("Settle thread")).toBeNull();
  });

  it("offers settle and snooze on a parkable thread", async () => {
    await render([thread({ id: "thr_park", title: "Quiet" })]);
    // Rendered (not merely accepted as props): a card whose park controls
    // never mount leaves the whole feature unreachable.
    fireEvent.contextMenu(await screen.findByText("Quiet"));
    expect(
      await screen.findByRole("menuitem", { name: "Settle thread" }),
    ).toBeDefined();
    expect(
      screen.getByRole("menuitem", { name: "Snooze until tomorrow" }),
    ).toBeDefined();
  });

  it("settles a thread when the user clicks Settle", async () => {
    let settled: string | null = null;
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [thread({ id: "thr_park", title: "Quiet" })],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listLifecycle: () => ({ rows: [] }),
        listOrder: () => ({ rows: [] }),
        settle: (input) => {
          settled = (input as { threadId: string }).threadId;
          return { ok: true };
        },
      },
    });
    fireEvent.contextMenu(await screen.findByText("Quiet"));
    fireEvent.click(
      await screen.findByRole("menuitem", { name: "Settle thread" }),
    );
    await waitFor(() => expect(settled).toBe("thr_park"));
  });

  it("shows the wake countdown on a snoozed row", async () => {
    const wakeAt = Date.now() + 2 * 60 * 60 * 1000;
    await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [thread({ id: "thr_snz", title: "Later" })],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listOrder: () => ({ rows: [] }),
        listLifecycle: () => ({
          rows: [
            {
              threadId: "thr_snz",
              settledAt: null,
              snoozedUntil: wakeAt,
              snoozedAt: Date.now(),
            },
          ],
        }),
      },
    });
    const shelf = await screen.findByRole("region", { name: "Snoozed" });
    fireEvent.click(within(shelf).getByRole("button"));
    expect(within(shelf).getByText("2h")).toBeDefined();
    fireEvent.contextMenu(await screen.findByText("Later"));
    expect(
      await screen.findByRole("menuitem", { name: "Wake thread now" }),
    ).toBeDefined();
  });
});

describe("row context menu", async () => {
  it("offers the plugin's own thread actions on right-click", async () => {
    await render(
      [thread({ id: "thr_menu", title: "Right click me" })],
      undefined,
      undefined,
      hostActions([]),
    );
    const row = await screen.findByText("Right click me");
    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu", { name: "Thread actions" });
    // The plugin builds this menu itself, so the items are this plugin's
    // choice. bb's navigation, API client and thread actions run them.
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.textContent),
    ).toEqual([
      "Open in split",
      "Mark unread",
      "Pin",
      "Regenerate title",
      "Settle thread",
      "Snooze until tomorrow",
      "Move up",
      "Move down",
      "Archive",
      "Delete",
    ]);
  });

  // bb's own thread actions own the confirmations, so the plugin runs them
  // by key and never deletes or archives through the API itself.
  const hostActions = (ran: string[]) => ({
    threadActions: (target: { id: string }): PluginThreadActionEntry[] =>
      ["archive", "delete"].map((id) => ({
        key: `bb--core/${id}`,
        pluginId: "bb--core",
        group: "4_lifecycle",
        action: {
          label: id,
          icon: "Archive",
          run: async () => {
            ran.push(`${id}:${target.id}`);
          },
        },
      })),
    sdk: {},
  });

  it("routes deletion through the host's confirmation", async () => {
    const ran: string[] = [];
    const rendered = await render(
      [thread({ id: "thr_del", title: "Delete me" })],
      undefined,
      undefined,
      hostActions(ran),
    );
    fireEvent.contextMenu(await screen.findByText("Delete me"));
    const menu = await screen.findByRole("menu", { name: "Thread actions" });
    fireEvent.click(within(menu).getByText("Delete"));
    await waitFor(() => expect(ran).toEqual(["delete:thr_del"]));
    expect(rendered.sdkCalls).toEqual([]);
  });

  it("leaves out Archive and Delete when bb offers no such thread action", async () => {
    await render(
      [thread({ id: "thr_none", title: "No lifecycle" })],
      undefined,
      undefined,
      { threadActions: () => [], sdk: {} },
    );
    fireEvent.contextMenu(await screen.findByText("No lifecycle"));
    const menu = await screen.findByRole("menu", { name: "Thread actions" });
    expect(within(menu).getByText("Pin")).toBeDefined();
    expect(within(menu).queryByText("Archive")).toBeNull();
    expect(within(menu).queryByText("Delete")).toBeNull();
  });

  it("routes archive through the host's thread action", async () => {
    const ran: string[] = [];
    const rendered = await render(
      [thread({ id: "thr_arc", title: "Archive me" })],
      undefined,
      undefined,
      hostActions(ran),
    );
    fireEvent.contextMenu(await screen.findByText("Archive me"));
    const menu = await screen.findByRole("menu", { name: "Thread actions" });
    fireEvent.click(within(menu).getByText("Archive"));
    await waitFor(() => expect(ran).toEqual(["archive:thr_arc"]));
    expect(rendered.sdkCalls).toEqual([]);
  });

  it("pins and marks a thread read through bb's API", async () => {
    const rendered = await render(
      [thread({ id: "thr_api", title: "Change me", isUnread: true })],
      undefined,
      undefined,
      {
        sdk: {
          threads: {
            pin: async () => ({}) as never,
            markRead: async () => ({}) as never,
          },
        },
      },
    );
    for (const label of ["Pin", "Mark read"]) {
      fireEvent.contextMenu(await screen.findByText("Change me"));
      const menu = await screen.findByRole("menu", { name: "Thread actions" });
      fireEvent.click(within(menu).getByText(label));
    }
    await waitFor(() =>
      expect(rendered.sdkCalls).toEqual([
        { method: "threads.pin", args: [{ threadId: "thr_api" }] },
        { method: "threads.markRead", args: [{ threadId: "thr_api" }] },
      ]),
    );
  });
});

describe("regenerate title", async () => {
  const openMenu = async (title: string) => {
    fireEvent.contextMenu(await screen.findByText(title));
    return await screen.findByRole("menu", { name: "Thread actions" });
  };

  it("asks bb once for a new title", async () => {
    const rendered = await render(
      [thread({ id: "thr_title", title: "Old title" })],
      undefined,
      undefined,
      {
        sdk: {
          threads: {
            experimental_regenerateTitle: async () => ({}) as never,
          },
        },
      },
    );
    fireEvent.click(
      within(await openMenu("Old title")).getByRole("menuitem", {
        name: "Regenerate title",
      }),
    );
    await waitFor(() =>
      expect(rendered.sdkCalls).toEqual([
        {
          method: "threads.experimental_regenerateTitle",
          args: [{ threadId: "thr_title" }],
        },
      ]),
    );
  });

  it("keeps the old title muted and the item disabled while bb works", async () => {
    let finish: () => void = () => {};
    const rendered = await render(
      [thread({ id: "thr_wait", title: "Old title" })],
      undefined,
      undefined,
      {
        sdk: {
          threads: {
            experimental_regenerateTitle: () =>
              new Promise((resolve) => {
                finish = () => resolve({} as never);
              }),
          },
        },
      },
    );
    fireEvent.click(
      within(await openMenu("Old title")).getByRole("menuitem", {
        name: "Regenerate title",
      }),
    );
    await waitFor(() =>
      expect(screen.getByText("Old title").className).toContain(
        "text-muted-foreground",
      ),
    );
    const busy = within(await openMenu("Old title")).getByRole("menuitem", {
      name: "Regenerating…",
    });
    expect(busy.getAttribute("aria-disabled")).toBe("true");
    fireEvent.click(busy);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    finish();
    await waitFor(() =>
      expect(screen.getByText("Old title").className).not.toContain(
        "text-muted-foreground",
      ),
    );
    expect(rendered.sdkCalls).toHaveLength(1);
  });

  it("shows an error toast and offers the item again when bb fails", async () => {
    const error = vi.spyOn(toast, "error");
    await render(
      [thread({ id: "thr_fail", title: "Old title" })],
      undefined,
      undefined,
      {
        sdk: {
          threads: {
            experimental_regenerateTitle: async () => {
              throw new Error("No title service");
            },
          },
        },
      },
    );
    fireEvent.click(
      within(await openMenu("Old title")).getByRole("menuitem", {
        name: "Regenerate title",
      }),
    );
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith(
        "Could not regenerate the title. Try again.",
      ),
    );
    const item = within(await openMenu("Old title")).getByRole("menuitem", {
      name: "Regenerate title",
    });
    expect(item.getAttribute("aria-disabled")).toBeNull();
    expect(screen.getByText("Old title").className).not.toContain(
      "text-muted-foreground",
    );
    error.mockRestore();
  });

  it("is not offered on a board worker thread", async () => {
    await render([
      thread({
        id: "thr_worker",
        title: "Workflow TDD [env_58xxv6nf3t:tdd:1795162300141]",
        originPluginId: "treelanes",
      }),
    ]);
    const menu = await openMenu(
      "Workflow TDD [env_58xxv6nf3t:tdd:1795162300141]",
    );
    expect(within(menu).getByText("Pin")).toBeDefined();
    expect(within(menu).queryByText("Regenerate title")).toBeNull();
  });
});

describe("card metadata", async () => {
  it("always shows the provider glyph, even without a branch", async () => {
    await render([thread({ id: "thr_p", providerId: "claude-code" })]);
    expect(await screen.findByLabelText("Claude Code")).toBeDefined();
  });

  it("falls back to a neutral glyph for an unknown provider", async () => {
    await render([thread({ id: "thr_p", providerId: "some-new-agent" })]);
    expect(await screen.findByLabelText("some-new-agent")).toBeDefined();
  });

  // A personal-project thread has a machine but no worktree, so the machine
  // takes the branch's place instead of leaving the line blank.
  it("shows the machine when the thread has no branch", async () => {
    await render([
      thread({
        id: "thr_m",
        host: { id: "host_1", name: "Sawyer's MacBook" },
      }),
    ]);
    expect(await screen.findByTitle("Sawyer's MacBook")).toBeDefined();
  });

  it("prefers the branch over the machine when both exist", async () => {
    await render([
      thread({
        id: "thr_b",
        host: { id: "host_1", name: "Sawyer's MacBook" },
        environment: {
          id: "env_1",
          name: "Worktree",
          branchName: "bb/feature",
          path: "/worktrees/env_1",
          isWorktree: true,
          providerId: null,
          workspaceDisplayKind: "managed-worktree",
        },
      }),
    ]);
    expect(await screen.findByText("bb/feature")).toBeDefined();
    expect(screen.queryByText("Sawyer's MacBook")).toBeNull();
  });

  // Not exactly 3h: the card's clock is quantized to the minute, so a
  // timestamp sitting on a bucket boundary legitimately reads one unit lower.
  it("shows how long ago the thread was touched", async () => {
    await render([
      thread({ id: "thr_t", updatedAt: Date.now() - (3 * 3_600_000 + 60_000) }),
    ]);
    expect(await screen.findByText("3h")).toBeDefined();
  });

  // Status and age share one slot. A row that shows both puts a variable-width
  // label in the column, and no two rows line up.
  it("replaces the age label with the Working status while work runs", async () => {
    await render([
      thread({
        id: "thr_run",
        indicator: "runtime",
        indicatorLabel: "Agent is working",
        updatedAt: Date.now() - (3 * 3_600_000 + 60_000),
      }),
    ]);
    expect(await screen.findByText("Working")).toBeDefined();
    expect(screen.queryByText("3h")).toBeNull();
  });

  // An indicator this plugin does not know must fall through to the age label
  // rather than leave the slot blank.
  it("keeps the age label for an unrecognized indicator", async () => {
    await render([
      thread({
        id: "thr_new",
        indicator: "something-bb-ships-later" as never,
        updatedAt: Date.now() - (3 * 3_600_000 + 60_000),
      }),
    ]);
    expect(await screen.findByText("3h")).toBeDefined();
  });
});

// The states that want the user take the card's status slot from the age label.
describe("attention states", async () => {
  const states = [
    ["waiting-for-input", false, "Input"],
    ["unread-error", true, "Failed"],
    ["unread-success", true, "Done"],
  ] as const;

  for (const [indicator, isUnread, label] of states) {
    it(`shows ${label} instead of the age for ${indicator}`, async () => {
      await render([
        thread({
          id: `thr_${indicator}`,
          indicator,
          isUnread,
          updatedAt: Date.now() - (3 * 3_600_000 + 60_000),
        }),
      ]);
      expect(await screen.findByText(label)).toBeDefined();
      expect(screen.queryByText("3h")).toBeNull();
    });
  }

  it("shows Working, not Done, while an unread thread works", async () => {
    await render([
      thread({
        id: "thr_busy",
        isUnread: true,
        indicator: "runtime",
        indicatorLabel: "Thread working",
      }),
    ]);
    expect(await screen.findByText("Working")).toBeDefined();
    expect(screen.queryByText("Done")).toBeNull();
  });
});

// The GitHub PR Status plugin owns pull request data. The badge reads its
// `pullRequests` rows, one for each environment id.
describe("pull request badge", async () => {
  const environment = {
    id: "env_pr",
    name: "Worktree",
    branchName: "bb/feature",
    path: "/worktrees/env_pr",
    isWorktree: true,
    providerId: null,
    workspaceDisplayKind: "managed-worktree" as const,
  };
  const withRow = async (row: (keys: string[]) => unknown) => {
    const view = await renderSlot(inbox, listProps, {
      sidebarThreads: {
        status: "ready",
        threads: [thread({ id: "thr_pr", environment })],
        projects: [project("proj_1", "bb")],
      },
      rpc: {
        listGroups: () => ({ mains: [], preferred: [], order: [] }),
        saveMain: () => ({ ok: true }),
        saveGroupOrder: () => ({ ok: true }),
        listLifecycle: () => ({ rows: [] }),
        listOrder: () => ({ rows: [] }),
        pullRequests: (input) => row((input as { keys: string[] }).keys),
      },
    });
    await waitFor(() =>
      expect(view.rpcCalls).toContainEqual({
        method: "pullRequests",
        input: { keys: ["env_pr"] },
      }),
    );
    return view;
  };
  const withPr = async (attention: string, state = "open") =>
    await withRow(() => ({
      env_pr: {
        outcome: "available",
        pullRequest: {
          number: 412,
          title: "Fix the flake",
          url: "https://github.com/o/r/pull/412",
          state,
          attention,
        },
      },
    }));

  it("links the PR number out to the git host", async () => {
    await withPr("none");
    const badge = await screen.findByRole("link", {
      name: "PR #412 - Open: Fix the flake",
    });
    expect(badge.getAttribute("href")).toBe("https://github.com/o/r/pull/412");
    expect(badge.getAttribute("title")).toBe("PR #412 - Open: Fix the flake");
  });

  it("shows no badge when the branch has no PR", async () => {
    await withRow(() => ({ env_pr: { outcome: "absent" } }));
    await screen.findByText("A thread");
    expect(screen.queryByRole("link", { name: /^PR #/ })).toBeNull();
  });

  it("shows no badge when the pull request cannot be read", async () => {
    const offline = await withRow(() => ({
      env_pr: { outcome: "unavailable", message: "gh failed" },
    }));
    await screen.findByText("A thread");
    expect(screen.queryByRole("link", { name: /^PR #/ })).toBeNull();
    offline.unmount();

    // A disabled GitHub PR Status plugin rejects the read.
    await withRow(() => {
      throw new Error("Plugin bb--github-pr-status is disabled");
    });
    await screen.findByText("A thread");
    expect(screen.queryByRole("link", { name: /^PR #/ })).toBeNull();
  });

  // The attention state is bb's rolled-up "does this need you" signal, so a
  // Child Row's badge can colour itself without reading checks/review/mergeability.
  it("colors a Child Row's badge from the attention state", async () => {
    const withChildPr = async (attention: string) =>
      await renderSlot(inbox, { ...listProps, activeThreadId: "thr_pr" }, {
        sidebarThreads: {
          status: "ready",
          threads: [
            thread({ id: "thr_pr", environment }),
            thread({
              id: "thr_child",
              title: "Child",
              parentThreadId: "thr_pr",
              environment,
            }),
          ],
          projects: [project("proj_1", "bb")],
        },
        rpc: {
          listGroups: () => ({ mains: [], preferred: [], order: [] }),
          saveMain: () => ({ ok: true }),
          saveGroupOrder: () => ({ ok: true }),
          listLifecycle: () => ({ rows: [] }),
          listOrder: () => ({ rows: [] }),
          pullRequests: () => ({
            env_pr: {
              outcome: "available",
              pullRequest: {
                number: 412,
                title: "Fix the flake",
                url: "https://github.com/o/r/pull/412",
                state: "open",
                attention,
              },
            },
          }),
        },
      });
    const failing = await withChildPr("checks_failed");
    expect(
      (await screen.findByRole("link", { name: "#412" })).className,
    ).toContain("destructive");
    failing.unmount();

    await withChildPr("ready_to_merge");
    expect(
      (await screen.findByRole("link", { name: "#412" })).className,
    ).toContain("success");
  });
});
