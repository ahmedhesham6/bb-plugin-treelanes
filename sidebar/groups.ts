import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { sortByManualOrder } from "./inbox";
import type { ThreadShelf } from "./lifecycle";

export function worktreeKey(thread: PluginSidebarThread): string | null {
  const env = thread.environment;
  return env?.id &&
    (env.workspaceDisplayKind === "managed-worktree" ||
      env.workspaceDisplayKind === "unmanaged-worktree")
    ? JSON.stringify([thread.projectId, env.id])
    : null;
}

export interface ThreadGroup {
  id: string;
  worktree: boolean;
  main: PluginSidebarThread;
  members: PluginSidebarThread[];
  shelf: ThreadShelf;
  pinned: boolean;
  createdAt: number;
}

export function buildGroups(
  threads: readonly PluginSidebarThread[],
  mains: ReadonlyMap<string, string>,
  preferred: ReadonlyMap<string, string>,
  order: ReadonlyMap<string, number>,
  shelfFor: (thread: PluginSidebarThread) => ThreadShelf,
): ThreadGroup[] {
  const buckets = new Map<string, PluginSidebarThread[]>();
  for (const thread of threads) {
    if (thread.isArchived) continue;
    const id = worktreeKey(thread) ?? thread.id;
    const members = buckets.get(id) ?? [];
    members.push(thread);
    buckets.set(id, members);
  }
  return [...buckets].map(([id, members]) => {
    const byAge = [...members].sort(
      (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
    );
    const byId = new Map(members.map((t) => [t.id, t]));
    const candidate =
      members.find((t) => t.id === mains.get(id)) ??
      members.find((t) => t.id === preferred.get(id)) ??
      byAge.find((t) => !t.parentThreadId || !byId.has(t.parentThreadId)) ??
      byAge[0]!;
    // The Main Thread is a root of the group; a parent cycle keeps the candidate.
    let main = candidate;
    const seen = new Set([main.id]);
    while (main.parentThreadId && byId.has(main.parentThreadId)) {
      main = byId.get(main.parentThreadId)!;
      if (seen.has(main.id)) {
        main = candidate;
        break;
      }
      seen.add(main.id);
    }
    const shelves = members.map(shelfFor);
    return {
      id,
      worktree: worktreeKey(main) !== null,
      main,
      members: sortByManualOrder(members, order).sort(
        (a, b) => Number(b.isPinned) - Number(a.isPinned),
      ),
      shelf: shelves.includes("active")
        ? "active"
        : shelves.includes("snoozed")
          ? "snoozed"
          : "settled",
      pinned: members.some((t) => t.isPinned),
      createdAt: Math.min(...members.map((t) => t.createdAt)),
    };
  });
}

/** One thread in the tree under a Main Thread, with the threads it started. */
export interface ThreadNode {
  thread: PluginSidebarThread;
  /** The group of the thread's own worktree. */
  group: ThreadGroup;
  children: ThreadNode[];
}

export interface ThreadTree extends ThreadNode {
  /** Each thread below the Main Thread, also those of other worktrees. */
  threads: PluginSidebarThread[];
  shelf: ThreadShelf;
}

/**
 * One tree for each group that no other group started. A thread goes below its
 * parent, else below the Main Thread of its worktree. A worktree that a thread
 * started goes below that thread, unless the user pinned it. A group in `crew`
 * goes below the thread of its Captain in each case.
 */
export function buildTrees(
  groups: readonly ThreadGroup[],
  crew: ReadonlyMap<string, string> = new Map(),
): ThreadTree[] {
  const groupOf = new Map(
    groups.flatMap((group) => group.members.map((t) => [t.id, group] as const)),
  );
  const starter = (group: ThreadGroup) => {
    const captain = groupOf.get(crew.get(group.id) ?? "");
    if (captain) return captain;
    const parent = group.main.parentThreadId;
    const from = parent && !group.pinned ? groupOf.get(parent) : undefined;
    return from && from !== group && from.main.projectId === group.main.projectId
      ? from
      : undefined;
  };
  // Groups that started each other in a ring have no first group: each stays on its own.
  const nested = (group: ThreadGroup) => {
    let at = starter(group);
    for (const seen = new Set<ThreadGroup>(); at && !seen.has(at); at = starter(at)) {
      if (at === group) return false;
      seen.add(at);
    }
    return starter(group) !== undefined;
  };
  const children = new Map<string, ThreadNode[]>();
  const nodes = new Map<string, ThreadNode>();
  for (const group of groups)
    for (const thread of group.members) {
      const list: ThreadNode[] = [];
      children.set(thread.id, list);
      nodes.set(thread.id, { thread, group, children: list });
    }
  const roots: ThreadGroup[] = [];
  for (const group of groups) {
    const main = group.main.id;
    const inGroup = new Map(group.members.map((t) => [t.id, t]));
    for (const thread of group.members) {
      if (thread.id === main) continue;
      // Threads that are each other's parent would lose their rows.
      const parent = leadsOut(thread, inGroup) ? thread.parentThreadId : null;
      children
        .get(parent && inGroup.has(parent) ? parent : main)!
        .push(nodes.get(thread.id)!);
    }
    if (!nested(group)) roots.push(group);
  }
  for (const group of groups)
    if (nested(group)) {
      const captain = children.get(crew.get(group.id) ?? "");
      (captain ?? children.get(group.main.parentThreadId!))!.push(nodes.get(group.main.id)!);
    }
  return roots.map((group) => {
    const root = nodes.get(group.main.id)!;
    const all = subtree(root);
    const shelves = new Set(all.map((node) => node.group.shelf));
    return {
      ...root,
      threads: all.slice(1).map((node) => node.thread),
      shelf: (["active", "snoozed", "settled"] as const).find((s) => shelves.has(s))!,
    };
  });
}

/** Whether the parents of a thread end, so its row has a place in the tree. */
function leadsOut(
  thread: PluginSidebarThread,
  inGroup: ReadonlyMap<string, PluginSidebarThread>,
) {
  const seen = new Set<string>();
  for (let at: PluginSidebarThread | undefined = thread; at; ) {
    if (seen.has(at.id)) return false;
    seen.add(at.id);
    at = at.parentThreadId ? inGroup.get(at.parentThreadId) : undefined;
  }
  return true;
}

/** A node and each node below it, in the order of the rows. */
export function subtree(node: ThreadNode): ThreadNode[] {
  return [node, ...node.children.flatMap(subtree)];
}

export function groupAttentionItems(threads: readonly PluginSidebarThread[]) {
  let input = 0,
    failed = 0,
    running = 0,
    unread = 0;
  for (const t of threads) {
    if (t.hasPendingInteraction || t.indicator === "waiting-for-input") input++;
    if (t.indicator === "unread-error") failed++;
    if (
      t.indicator === "runtime" ||
      t.indicator === "working-draft" ||
      Object.values(t.activity).some((n) => n > 0)
    )
      running++;
    if (t.isUnread) unread++;
  }
  return [
    { kind: "input" as const, count: input, label: `${input} needs input` },
    { kind: "failed" as const, count: failed, label: `${failed} failed` },
    { kind: "running" as const, count: running, label: `${running} running` },
    { kind: "unread" as const, count: unread, label: `${unread} unread` },
  ].filter((item) => item.count > 0);
}

export function groupAttention(threads: readonly PluginSidebarThread[]) {
  return groupAttentionItems(threads)
    .map((item) => item.label)
    .join(" · ");
}

export function moveRelative(
  ids: readonly string[],
  source: string,
  target: string,
  after: boolean,
): string[] | null {
  if (source === target || !ids.includes(source) || !ids.includes(target))
    return null;
  const next = ids.filter((id) => id !== source);
  next.splice(next.indexOf(target) + Number(after), 0, source);
  return next;
}
