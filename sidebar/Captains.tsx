import type { PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { CaptainSummary } from "../captain-contract";
import { CrewMark } from "../captain-pane";
import type { ThreadGroup } from "./groups";
import { rowIndent } from "./ThreadCard";

/**
 * The threads as the list places them. A Captain stands on its own, also in a
 * worktree or below a parent, and only its Crew goes below it.
 */
export function placeCaptains(
  threads: readonly PluginSidebarThread[],
  captains: readonly CaptainSummary[],
): readonly PluginSidebarThread[] {
  if (!captains.length) return threads;
  const ids = new Set(captains.map((captain) => captain.threadId));
  return threads.map((thread) =>
    ids.has(thread.id)
      ? { ...thread, environment: null, parentThreadId: null }
      : thread.parentThreadId && ids.has(thread.parentThreadId)
        ? { ...thread, parentThreadId: null }
        : thread,
  );
}

/** The Crew item that a group is: a card with its worktree, or a loose thread. */
export const crewItemOf = (
  captain: CaptainSummary | undefined,
  group: ThreadGroup,
) =>
  captain?.crew.find(
    (item) =>
      item.threadId === group.main.id ||
      (group.worktree &&
        item.kind === "card" &&
        item.environmentId === group.main.environment!.id),
  );

/** The thread of the Captain that each group belongs to. */
export function crewGroups(
  groups: readonly ThreadGroup[],
  captains: readonly CaptainSummary[],
): ReadonlyMap<string, string> {
  return new Map(
    groups.flatMap((group) => {
      const owner = captains.find((captain) => crewItemOf(captain, group));
      return owner ? [[group.id, owner.threadId] as const] : [];
    }),
  );
}

/** A Crew item that has no thread yet. */
export function CrewWithoutThread({ item }: { item: CaptainSummary["crew"][number] }) {
  return (
    <li
      className="list-none border-l border-sidebar-border pl-2"
      style={{ marginLeft: rowIndent(1) }}
    >
      <div className="flex min-h-10 items-center gap-2 px-2.5 text-muted-foreground">
        <span className="min-w-0 flex-1 truncate text-sm pointer-coarse:text-base" title={item.title}>
          {item.title}
        </span>
        <CrewMark state={item.state} />
      </div>
    </li>
  );
}
