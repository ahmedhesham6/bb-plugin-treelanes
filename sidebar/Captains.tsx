import { experimental_useSidebarThreadSplit as useSplit, type PluginSidebarThread } from "@get-bb/plugin-sdk/app";
import type { CaptainSummary } from "../captain-contract";
import { CaptainMark } from "../captain-mark";
import { captainWords } from "../captain-pane";
import { Icon } from "../components/ui/icon";
import { cn } from "../lib/utils";
import { CountBadge, StateIcon } from "../status-mark";
import { groupAttentionItems } from "./groups";
import { threadDisplayTitle } from "./inbox";
import { relativeTimeLabel } from "./relative-time";
import { RowContextMenu, RowMenuButton, useRegenerateTitle } from "./RowContextMenu";
import { hasStatusGlyph, StatusGlyph } from "./StatusGlyph";
import { RowLink, type ThreadCardProps } from "./ThreadCard";

/**
 * The threads as the list places them: a Captain stands on its own, also in a
 * worktree or below a parent, and no thread goes below it.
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

/** The Captain whose Crew has this thread: as a loose one, or in the worktree of a card. */
export const captainHolding = (
  { id, environment }: { id: string; environment: { id: string | null } | null },
  captains: readonly CaptainSummary[],
) =>
  captains.find((captain) =>
    captain.crew.some(
      (item) =>
        item.threadId === id ||
        (item.kind === "card" && environment?.id != null && item.environmentId === environment.id),
    ),
  );

/**
 * shown: the Captains of this project scope, by thread. held: the Crew threads
 * that the list leaves to one of them. A thread is held only while the sidebar
 * shows its Captain, so the user can always find it.
 */
export function placeCrew(
  threads: readonly PluginSidebarThread[],
  captains: readonly CaptainSummary[],
  scope: string,
  listed: (thread: PluginSidebarThread) => boolean,
) {
  const inScope = (captain: CaptainSummary) =>
    threads.some((thread) => thread.id === captain.threadId && !thread.isArchived &&
      (scope === "all" || thread.projectId === scope || captain.crew.some((item) => item.projectId === scope)));
  const shown = new Map(captains.filter(inScope).map((captain) => [captain.threadId, captain]));
  const holders = [...shown.values()];
  const held = new Set(
    threads
      .filter((thread) => !shown.has(thread.id) && !listed(thread) && captainHolding(thread, holders))
      .map((thread) => thread.id),
  );
  return { shown, held };
}

type Props = Pick<
  ThreadCardProps,
  | "thread" | "isActive" | "now" | "canRegenerateTitle" | "onNavigate" | "onMove"
  | "isDragging" | "dropPlacement" | "onDragStart" | "onDragOver" | "onDrop" | "onDragEnd"
> & { captain: CaptainSummary };

/** A Captain: a tile when the user pinned it, else a row of two lines. */
export function CaptainCard({ thread, captain, isActive, now, canRegenerateTitle, onNavigate, onMove, isDragging, dropPlacement, onDragStart, onDragOver, onDrop, onDragEnd }: Props) {
  const tile = thread.isPinned;
  const title = threadDisplayTitle(thread);
  const { splitProps, layout } = useSplit(thread.id);
  const regenerate = useRegenerateTitle(thread.id);
  const menu = { thread, onMove, onRegenerateTitle: canRegenerateTitle ? regenerate.run : undefined, regeneratingTitle: regenerate.pending };
  const crewWorks = captain.crew.some((item) => item.state === "working" || item.state === "starting");
  // What its own thread says comes first, except that it is unread.
  const mark = thread.indicator !== "unread-success" && hasStatusGlyph(thread.indicator)
    ? <StatusGlyph indicator={thread.indicator} label={thread.indicatorLabel} />
    : crewWorks
      ? <StateIcon state="working" label="Its Crew works" className="motion-safe:animate-spin [animation-duration:4s]" />
      : null;
  const needsUser = captain.needsYou > 0 || groupAttentionItems([thread]).some(({ kind }) => kind === "input" || kind === "failed");
  const needs = captain.needsYou > 0 && <span className="sr-only">{captain.needsYou} need you</span>;
  const name = (
    <span className={cn("truncate text-sm leading-5 text-muted-foreground pointer-coarse:text-base pointer-coarse:leading-6", tile ? "max-w-full" : "min-w-0 flex-1", (thread.isUnread || isActive) && "text-sidebar-foreground", thread.isUnread && "font-semibold")}>
      {title}
    </span>
  );
  return (
    <RowContextMenu {...menu}>
      <li onDragOver={onDragOver} onDrop={onDrop} className={cn("relative min-w-0 list-none", !tile && "mt-1")}>
        {dropPlacement && (
          <span
            aria-hidden="true"
            className={cn("pointer-events-none absolute z-20 bg-primary",
              tile ? "inset-y-1 w-0.5" : "inset-x-1 h-0.5",
              tile ? (dropPlacement === "before" ? "left-0" : "right-0") : dropPlacement === "before" ? "top-0" : "bottom-0")}
          />
        )}
        <div
          className={cn("group/card relative rounded-lg", tile ? "px-1 pb-1 pt-2.5" : "px-2 py-1.5", isDragging && "opacity-50",
            isActive ? "bg-state-active bb-sidebar-selected-row" : "hover:bg-sidebar-accent",
            !isActive && layout !== null && "bg-sidebar-accent/30")}
        >
          <RowLink thread={thread} title={title} isActive={isActive} splitProps={splitProps} onNavigate={onNavigate} onDragStart={onDragStart} onDragEnd={onDragEnd} />
          {tile ? (
            <>
              <div className="pointer-events-none relative flex flex-col items-center gap-1">
                <span className="relative">
                  <CaptainMark name={captain.name} color={captain.color} className="size-12 rounded-lg text-xl" />
                  {needsUser && <span aria-hidden="true" className="absolute -right-1 -top-1 size-2.5 rounded-full bg-indigo-600 dark:bg-indigo-400" />}
                  {(captain.paused || mark) && (
                    <span className="absolute -bottom-px -right-px grid size-5 place-items-center rounded-br-lg rounded-tl-md bg-sidebar text-muted-foreground">
                      {captain.paused ? <><Icon name="Pause" aria-hidden="true" className="size-3.5" /><span className="sr-only">Paused</span></> : mark}
                    </span>
                  )}
                </span>
                {name}
                {needs}
              </div>
              {/* Right of the mark, between the dot and the working mark. */}
              <span className="pointer-events-none absolute -right-1.5 top-3 opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
                <RowMenuButton {...menu} />
              </span>
            </>
          ) : (
            <div className="pointer-events-none relative flex items-center gap-2.5">
              <CaptainMark name={captain.name} color={captain.color} className="size-9 rounded-lg text-base" />
              <div className="min-w-0 flex-1">
                <div className="flex h-5 items-center gap-1.5 pointer-coarse:h-6">
                  {name}
                  {captain.paused && captain.oldestRequest && <span className="text-xs text-muted-foreground">Paused</span>}
                  {needs && <span className="inline-flex"><CountBadge count={captain.needsYou} />{needs}</span>}
                  <span className="grid shrink-0 items-center justify-items-end pointer-coarse:flex pointer-coarse:gap-1">
                    <span className="col-start-1 row-start-1 flex group-hover/card:opacity-0 group-focus-within/card:opacity-0 group-has-[[data-state=open]]/card:opacity-0 pointer-coarse:!opacity-100">
                      {mark ?? <span className="text-xs tabular-nums text-muted-foreground">{relativeTimeLabel(thread.updatedAt, now)}</span>}
                    </span>
                    <span className="col-start-1 row-start-1 -my-1 opacity-0 group-hover/card:opacity-100 group-focus-within/card:opacity-100 has-[[data-state=open]]:opacity-100 pointer-coarse:opacity-100">
                      <RowMenuButton {...menu} />
                    </span>
                  </span>
                </div>
                <p className={cn("truncate text-xs leading-4", captain.oldestRequest ? "text-blue-700 dark:text-blue-300" : "text-muted-foreground")} title={captain.oldestRequest ?? undefined}>
                  {captain.oldestRequest ?? captainWords(captain, crewWorks)}
                </p>
              </div>
            </div>
          )}
        </div>
      </li>
    </RowContextMenu>
  );
}
