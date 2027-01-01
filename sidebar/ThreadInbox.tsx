import { useTitledThreads as useThreads } from "./useTitledThreads";
import { cn } from "../lib/utils";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  type PluginSidebarThread,
  type PluginThreadListProps,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { CaptainSummary } from "../captain-contract";
import { useCaptains } from "../captain-data";
import { openCaptainDialog } from "../captain-dialog";
import { Icon } from "../components/ui/icon";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./components/Select";
import { useSelectionAnchor } from "./useSelectionAnchor";
import { CrewWithoutThread, crewGroups, crewItemOf, placeCaptains } from "./Captains";
import { ThreadCard, rowIndent } from "./ThreadCard";
import { useLifecycle } from "./useLifecycle";
import { useThreadOrder } from "./useThreadOrder";
import { useGroups } from "./useGroups";
import { useDragAutoScroll } from "./useDragAutoScroll";
import {
  buildGroups,
  buildTrees,
  groupAttentionItems,
  moveRelative,
  subtree,
  type ThreadNode,
  type ThreadTree,
} from "./groups";
import {
  sortByManualOrder,
  threadDisplayTitle,
  type DropPlacement,
} from "./inbox";
import type { ThreadShelf } from "./lifecycle";

const NO_CAPTAINS: CaptainSummary[] = [];

export function ThreadInbox({
  activeThreadId,
  activeProjectId,
  onNavigate,
  searchQuery,
}: PluginThreadListProps) {
  const { status, threads: listed, projects, boardWorkers } = useThreads();
  const { captains = NO_CAPTAINS } = useCaptains();
  const threads = useMemo(() => placeCaptains(listed, captains), [listed, captains]);
  const captainOf = new Map(captains.map((c) => [c.threadId, c]));
  const lifecycle = useLifecycle(threads);
  const order = useThreadOrder();
  const saved = useGroups();
  const scroll = useDragAutoScroll();
  const [scope, setScope] = useState("all");
  const [expansion, setExpansion] = useState<{
    selection: string | null;
    group: string | null;
  }>({ selection: null, group: null });
  const [openShelves, setOpenShelves] = useState<Record<string, boolean>>({});
  const [openBranches, setOpenBranches] = useState<Record<string, boolean>>({});
  const [dragged, setDragged] = useState<string | null>(null);
  const [drop, setDrop] = useState<{
    id: string;
    placement: DropPlacement;
  } | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 60000);
    return () => clearInterval(timer);
  }, []);
  const groups = useMemo(
    () =>
      buildGroups(
        threads,
        saved.mains,
        saved.preferred,
        order.order,
        lifecycle.shelfFor,
      ),
    [threads, saved.mains, saved.preferred, order.order, lifecycle],
  );
  const saving = useRef(new Set<string>());
  useEffect(() => {
    if (saved.status !== "ready") return;
    for (const group of groups) {
      if (!group.worktree || saved.mains.get(group.id) === group.main.id)
        continue;
      const key = group.id + group.main.id;
      if (saving.current.has(key)) continue;
      saving.current.add(key);
      if (saved.mains.has(group.id))
        toast.info(`Main thread changed to ${threadDisplayTitle(group.main)}.`);
      void saved.saveMain(group, group.main.id);
    }
  }, [groups, saved]);
  const sorted = useMemo(() => {
    // Before a group has its own rank, use the first saved member rank.
    const ranks = new Map(saved.order);
    for (const g of groups)
      if (!ranks.has(g.id)) {
        const legacy = g.members.flatMap((t) =>
          order.order.has(t.id) ? [order.order.get(t.id)!] : [],
        );
        if (legacy.length) ranks.set(g.id, Math.min(...legacy));
      }
    return sortByManualOrder(groups, ranks).sort(
      (a, b) => Number(b.pinned) - Number(a.pinned),
    );
  }, [groups, saved.order, order.order]);
  const trees = useMemo(
    () => buildTrees(sorted, crewGroups(sorted, captains)),
    [sorted, captains],
  );
  const active = threads.find((t) => t.id === activeThreadId);
  // The tree that a selected thread opens. A thread with nothing below it opens none.
  const selectedGroup =
    (active &&
      trees.find(
        (tree) =>
          (tree.group.worktree || tree.threads.length > 0) &&
          subtree(tree).some((node) => node.thread.id === active.id),
      )?.group.id) ??
    null;
  // Selection always wins over an older manual expansion, including external navigation.
  const expanded =
    expansion.selection === activeThreadId ? expansion.group : selectedGroup;
  const anchorSelection = useSelectionAnchor(scroll.containerRef, expanded);
  useEffect(() => {
    setExpansion({ selection: activeThreadId, group: selectedGroup });
    // A closed branch must not hide a new selection.
    setOpenBranches((s) => Object.fromEntries(Object.entries(s).filter(([, open]) => open)));
  }, [activeThreadId, selectedGroup]);
  const previousSelection = useRef(activeThreadId);
  useEffect(() => {
    if (previousSelection.current !== activeThreadId) {
      if (active && scope !== "all" && scope !== active.projectId)
        setScope(active.projectId);
      previousSelection.current = activeThreadId;
    }
  }, [activeThreadId, active, scope]);
  const query = searchQuery.trim().toLowerCase();
  const matches = (thread: PluginSidebarThread) =>
    threadDisplayTitle(thread).toLowerCase().includes(query);
  /** A search opens each branch and shelf above a row it found. */
  const found = (nodes: readonly ThreadNode[]) =>
    query !== "" &&
    nodes.flatMap(subtree).some((node) => matches(node.thread));
  const visible = trees.filter(
    (tree) =>
      (scope === "all" ||
        tree.thread.projectId === scope ||
        (captainOf.has(tree.thread.id) &&
          tree.threads.some((t) => t.projectId === scope))) &&
      (!query || [tree.thread, ...tree.threads].some(matches)),
  );
  const projectNames = new Map(projects.map((p) => [p.id, p.name]));
  const toggle = (key: string) =>
    setOpenShelves((s) => ({ ...s, [key]: !s[key] }));
  const nodes = new Map<string, ThreadNode>();
  const parents = new Map<string, ThreadNode>();
  for (const node of trees.flatMap(subtree)) {
    nodes.set(node.thread.id, node);
    for (const child of node.children) parents.set(child.thread.id, node);
  }
  const treeOf = new Map(trees.map((tree) => [tree.thread.id, tree]));
  /** The row stands for its group, so its place is the group's place. */
  const leadsGroup = (node: ThreadNode) =>
    node.group.main.id === node.thread.id;
  const rowKey = (node: ThreadNode) =>
    leadsGroup(node) ? node.group.id : node.thread.id;
  /** The rows that a row can change places with. */
  const peers = (node: ThreadNode) => {
    const tree = treeOf.get(node.thread.id);
    if (tree)
      return trees
        .filter(
          (other) =>
            captainOf.has(other.thread.id) === captainOf.has(tree.thread.id) &&
            other.group.pinned === tree.group.pinned &&
            other.shelf === tree.shelf &&
            (tree.group.worktree ||
              (!other.group.worktree &&
                other.thread.parentThreadId === tree.thread.parentThreadId)),
        )
        .map(rowKey);
    return parents
      .get(node.thread.id)!
      .children.filter(
        (other) =>
          leadsGroup(other) === leadsGroup(node) &&
          other.thread.isPinned === node.thread.isPinned,
      )
      .map(rowKey);
  };
  const move = (node: ThreadNode, target: string, after: boolean) => {
    const next = moveRelative(peers(node), rowKey(node), target, after);
    if (!next) return;
    if (leadsGroup(node)) void saved.saveOrder(next);
    else order.save(next);
    const beside = [...nodes.values()].find((other) => rowKey(other) === target)!;
    setAnnouncement(
      `${threadDisplayTitle(node.thread)} moved ${after ? "after" : "before"} ${threadDisplayTitle(beside.thread)}.`,
    );
  };
  const holdsSelection = (node: ThreadNode) =>
    subtree(node).some((n) => n.thread.id === activeThreadId);
  /** The user reads the Crew of a Captain at once. Other trees open with the selection. */
  const isOpen = (node: ThreadNode, depth: number) =>
    found(node.children) ||
    (captainOf.has(node.thread.id)
      ? (openShelves[node.thread.id] ?? true)
      : depth === 0
        ? expanded === node.group.id
        : (openBranches[node.thread.id] ?? holdsSelection(node)));
  const row = (node: ThreadNode, tree: ThreadTree, depth: number) => {
    const { thread, group } = node;
    const captain = captainOf.get(thread.id);
    // A Captain stays in its section, so the shelves do not apply to it.
    const shelf = captain ? "active" : lifecycle.shelfFor(thread);
    const key = rowKey(node);
    const ownsWorktree = group.worktree && group.main.id === thread.id;
    const open = isOpen(node, depth);
    const below = subtree(node).slice(1);
    const count = captain
      ? node.children.length + withoutThread(captain).length
      : below.length;
    return (
      <ThreadCard
        key={thread.id}
        thread={thread}
        projectName={projectNames.get(thread.projectId) ?? null}
        isActive={activeThreadId === thread.id}
        depth={depth}
        canRegenerateTitle={!boardWorkers.has(thread.id)}
        now={now}
        captain={captain}
        crewItem={depth === 1 ? crewItemOf(captainOf.get(tree.thread.id), group) : undefined}
        canPark={!captain && lifecycle.canPark(thread)}
        shelf={shelf}
        wakeAt={lifecycle.wakeAtFor(thread)}
        onRestore={() =>
          shelf === "snoozed"
            ? lifecycle.unsnooze(thread.id)
            : lifecycle.unsettle(thread.id)
        }
        onNavigate={onNavigate}
        onSelect={() => {
          const id =
            tree.group.worktree || tree.threads.length > 0
              ? tree.group.id
              : null;
          anchorSelection(thread.id, id);
          setExpansion({ selection: thread.id, group: id });
        }}
        onSettle={() => lifecycle.settle(thread.id, ownsWorktree)}
        onSnooze={(until) => lifecycle.snooze(thread.id, until)}
        onMakeMain={
          group.worktree &&
          !ownsWorktree &&
          !group.members.some((t) => t.id === thread.parentThreadId)
            ? () => void saved.saveMain(group, thread.id)
            : undefined
        }
        group={
          ownsWorktree || count > 0
            ? {
                count: count + 1,
                settlesAll: ownsWorktree && group.members.length > 1,
                canSettle: ownsWorktree
                  ? group.shelf !== "settled" &&
                    group.members.every(lifecycle.canPark)
                  : !captain && shelf === "active" && lifecycle.canPark(thread),
                expanded: open,
                toggle: () => {
                  if (captain) {
                    setOpenShelves((s) => ({ ...s, [thread.id]: !open }));
                    return;
                  }
                  if (depth > 0) {
                    setOpenBranches((s) => ({ ...s, [thread.id]: !open }));
                    return;
                  }
                  anchorSelection(thread.id, open ? null : group.id);
                  setExpansion({
                    selection: activeThreadId,
                    group: open ? null : group.id,
                  });
                },
                summary: groupAttentionItems([
                  thread,
                  ...below.map((n) => n.thread),
                ]),
                selectedChild:
                  active && below.some((n) => n.thread.id === active.id)
                    ? threadDisplayTitle(active)
                    : null,
              }
            : undefined
        }
        isDragging={dragged === thread.id}
        dropPlacement={drop?.id === key ? drop.placement : null}
        onDragStart={(event) => {
          scroll.start();
          setDragged(thread.id);
          event.dataTransfer.effectAllowed = "move";
          event.dataTransfer.setData("text/plain", thread.id);
        }}
        onDragOver={(event) => {
          const source = dragged ? nodes.get(dragged) : undefined;
          if (!source || !peers(source).includes(key)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          const rect = event.currentTarget.getBoundingClientRect();
          setDrop({
            id: key,
            placement:
              event.clientY < rect.top + rect.height / 2 ? "before" : "after",
          });
        }}
        onDrop={(event) => {
          event.preventDefault();
          scroll.stop();
          const source = dragged ? nodes.get(dragged) : undefined;
          if (source && drop?.id === key)
            move(source, key, drop.placement === "after");
          setDragged(null);
          setDrop(null);
        }}
        onDragEnd={() => {
          scroll.stop();
          setDragged(null);
          setDrop(null);
        }}
        onMove={(direction) => {
          const ids = peers(node);
          const target = ids[ids.indexOf(key) + direction];
          if (target) move(node, target, direction > 0);
        }}
      />
    );
  };
  const nodeShelf = (node: ThreadNode): ThreadShelf => {
    const shelves = new Set(
      subtree(node).map(({ thread }) =>
        thread.id === activeThreadId ? "active" : lifecycle.shelfFor(thread),
      ),
    );
    return (["active", "snoozed", "settled"] as const).find((shelf) =>
      shelves.has(shelf),
    )!;
  };
  const treeRows = (node: ThreadNode, tree: ThreadTree, depth = 0) => {
    const open = isOpen(node, depth);
    const captain = captainOf.get(node.thread.id);
    const onShelf = (shelf: ThreadShelf) =>
      node.children.filter((child) => nodeShelf(child) === shelf);
    return (
      <Fragment key={node.thread.id}>
        {row(node, tree, depth)}
        {open && (
          <>
            {onShelf("active").map((child) => treeRows(child, tree, depth + 1))}
            {captain &&
              withoutThread(captain).map((item) => (
                <CrewWithoutThread key={item.id} item={item} />
              ))}
            {(["snoozed", "settled"] as const).map((shelf) => {
              const parked = onShelf(shelf);
              const key = node.thread.id + shelf;
              const shelfOpen = !!openShelves[key] || found(parked);
              return (
                parked.length > 0 && (
                  <li
                    key={key}
                    className="list-none"
                    style={{ marginLeft: rowIndent(depth + 1) }}
                  >
                    <ShelfButton
                      label={shelf === "snoozed" ? "Snoozed" : "Settled"}
                      count={parked.length}
                      open={shelfOpen}
                      toggle={() => toggle(key)}
                    />
                    {shelfOpen && (
                      <ul style={{ marginLeft: `-${rowIndent(depth + 1)}` }}>
                        {parked.map((child) => treeRows(child, tree, depth + 1))}
                      </ul>
                    )}
                  </li>
                )
              );
            })}
          </>
        )}
      </Fragment>
    );
  };
  if (
    status === "error" ||
    saved.status === "error" ||
    lifecycle.status === "error" ||
    order.status === "error"
  )
    return (
      <p role="alert" className="px-3 py-2 text-xs">
        Could not load Treelanes.
      </p>
    );
  const ready =
    status === "ready" &&
    saved.status === "ready" &&
    lifecycle.status === "ready" &&
    order.status === "ready";
  const captainTrees = visible.filter((g) => captainOf.has(g.thread.id));
  const captainsOpen = openShelves.captains ?? true;
  const shelfGroups = (shelf: ThreadShelf) =>
    visible.filter((g) => g.shelf === shelf && !captainOf.has(g.thread.id));
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className="sr-only" aria-live="polite">
        {announcement}
      </p>
      <div className="flex shrink-0 items-center gap-1 px-2 pb-1">
        <Select value={scope} onValueChange={setScope}>
          <SelectTrigger
            className="h-7 min-w-0 flex-1 border-0 px-1.5 py-1 text-xs font-medium text-muted-foreground shadow-none hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-11"
            aria-label={`Project scope: ${scope === "all" ? "All projects" : projectNames.get(scope)}`}
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All projects</SelectItem>
            {projects.map((p) => (
              <SelectItem key={p.id} value={p.id}>
                {p.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </div>
      <div
        ref={scroll.containerRef}
        data-testid="thread-scroll-area"
        onDragOver={scroll.onDragOver}
        className="min-h-0 flex-1 overflow-y-auto [overflow-anchor:none] px-2 pb-4"
      >
        {!ready ? (
          <div role="status" className="space-y-3 px-2 py-3">
            <span className="sr-only">Loading threads…</span>
            {[0, 1, 2, 3].map((key) => (
              <div
                key={key}
                aria-hidden="true"
                className="space-y-2 rounded-lg py-2"
              >
                <div className="h-4 w-4/5 rounded bg-sidebar-accent" />
                <div className="h-3 w-3/5 rounded bg-sidebar-accent" />
              </div>
            ))}
          </div>
        ) : visible.length === 0 ? (
          <div className="px-3 py-8 text-sm">
            <p className="font-medium">
              {searchQuery ? "No threads found" : "No threads yet"}
            </p>
            <p className="mt-2 text-pretty text-muted-foreground">
              {searchQuery
                ? "Try a shorter search or select All projects."
                : "Select New thread to start."}
            </p>
          </div>
        ) : (
          <>
            {captainTrees.length > 0 && (
              <section aria-label="Captains">
                <div className="flex items-end gap-1">
                  <ShelfButton
                    label="Captains"
                    count={captainTrees.length}
                    open={captainsOpen || query !== ""}
                    toggle={() => setOpenShelves((s) => ({ ...s, captains: !captainsOpen }))}
                  />
                  <button
                    type="button"
                    aria-label="New Captain"
                    title="New Captain"
                    onClick={() => openCaptainDialog({ kind: "new", projectId: scope === "all" ? activeProjectId : scope })}
                    className="grid size-9 shrink-0 cursor-pointer place-items-center rounded-md text-muted-foreground hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:size-11"
                  >
                    <Icon name="Plus" aria-hidden="true" className="size-4" />
                  </button>
                </div>
                {(captainsOpen || query !== "") && (
                  <ul>{captainTrees.map((tree) => treeRows(tree, tree))}</ul>
                )}
              </section>
            )}
            {[true, false].map((pinned) => {
              const gs = shelfGroups("active").filter(
                (tree) => tree.group.pinned === pinned,
              );
              return (
                gs.length > 0 && (
                  <section
                    key={String(pinned)}
                    aria-label={pinned ? "Pinned" : "Inbox"}
                  >
                    {pinned && (
                      <p className="px-2 pt-3 pb-1 text-xs font-medium text-muted-foreground">
                        Pinned
                      </p>
                    )}
                    <ul>{gs.map((tree) => treeRows(tree, tree))}</ul>
                  </section>
                )
              );
            })}
            {(["snoozed", "settled"] as const).map((shelf) => {
              const gs = shelfGroups(shelf);
              const selected = gs.some((g) =>
                holdsSelection(g),
              );
              const open = !!openShelves[shelf] || selected || found(gs);
              return (
                gs.length > 0 && (
                  <section
                    key={shelf}
                    aria-label={shelf === "snoozed" ? "Snoozed" : "Settled"}
                  >
                    <ShelfButton
                      label={shelf === "snoozed" ? "Snoozed" : "Settled"}
                      count={gs.length}
                      open={open}
                      toggle={() => toggle(shelf)}
                    />
                    {open && <ul>{gs.map((tree) => treeRows(tree, tree))}</ul>}
                  </section>
                )
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
const withoutThread = (captain: CaptainSummary) =>
  captain.crew.filter((item) => item.threadId === null);
function ShelfButton({
  label,
  count,
  open,
  toggle,
}: {
  label: string;
  count: number;
  open: boolean;
  toggle: () => void;
}) {
  return (
    <button
      type="button"
      onClick={toggle}
      aria-expanded={open}
      className="mt-2 flex min-h-9 w-full cursor-pointer items-center gap-2 rounded-md px-2 text-left text-xs font-medium pointer-coarse:min-h-11 text-muted-foreground hover:bg-sidebar-accent focus-visible:ring-2 focus-visible:ring-ring"
    >
      <Icon
        name="ChevronDown"
        aria-hidden="true"
        className={cn("size-4", !open && "-rotate-90")}
      />
      {label} ({count})
    </button>
  );
}
