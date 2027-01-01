import { Fragment, memo, useMemo, useState, type ReactNode } from "react";
import { experimental_useTabVisible as useTabVisible, Markdown, useBbNavigate, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { CaptainRequestView, CaptainTalkEntry, CaptainView, CrewRef } from "./captain-contract";
import { useCaptainTalk } from "./captain-data";
import { CaptainMark } from "./captain-mark";
import { Crumb, CrewMark, crewWord, useOpenRequest, WithCaptain } from "./captain-pane";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { cn } from "./lib/utils";
import { StateIcon, stateClass } from "./status-mark";
import { hintClass } from "./team-tab";
import { CAPTAIN, LEAD, ORCHESTRATOR, USER } from "./team-contract";
import { isLong, MemberOrder, PersonMark, personName, quietButton, SAME_TALK_MS, ScrollLog } from "./team-talk";

type Entry<Type extends CaptainTalkEntry["type"]> = Extract<CaptainTalkEntry, { type: Type }>;
type Captain = Pick<CaptainView, "name" | "color" | "threadId">;
export const linkClass = "rounded font-medium text-blue-700 hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring dark:text-blue-300";

/** The title of a Crew item. It opens the item's thread beside the Captain, when there is one. */
export function CrewLink({ item, className }: { item: Pick<CrewRef, "title" | "threadId">; className?: string }) {
  const navigate = useBbNavigate();
  return item.threadId ? <button type="button" className={cn(linkClass, "text-left", className)} onClick={() => navigate.toThread(item.threadId!, { split: true })}>{item.title}</button> : <span className={cn("font-medium text-foreground", className)}>{item.title}</span>;
}

/** "Waiting on A and B": the Crew items that work now. Empty when none works. */
export function WaitingLine({ captain, className }: { captain: Pick<CaptainView, "crew">; className?: string }) {
  const working = captain.crew.filter(item => item.state === "working" || item.state === "starting");
  if (!working.length) return null;
  const shown = working.length > 4 ? working.slice(0, 3) : working;
  const rest = working.length - shown.length;
  return (
    <p data-testid="waiting-line" className={cn("text-center text-sm leading-6 text-muted-foreground", className)}>
      <StateIcon state="working" className="mr-1.5 align-[-0.15em] motion-safe:animate-spin [animation-duration:4s]" />Waiting on {shown.map((item, index) => (
        <Fragment key={item.id}>{index === 0 ? null : !rest && index === shown.length - 1 ? " and " : ", "}<CrewLink item={item} /></Fragment>
      ))}{rest ? ` and ${rest} more` : null}
    </p>
  );
}

const time = (at: number) => <time dateTime={new Date(at).toISOString()} className="shrink-0 tabular-nums">{new Date(at).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</time>;
const day = (at: number) => {
  const date = new Date(at).toDateString();
  return date === new Date().toDateString() ? "Today" : date === new Date(Date.now() - 86_400_000).toDateString() ? "Yesterday" : new Date(at).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
};
const bubbleClass = "w-fit max-w-full min-w-0 break-words rounded-xl bg-muted/70 px-3 py-1.5 text-sm text-foreground [&>*>:last-child]:mb-0";

/** One bubble with its writer, as in a group chat. A joined one continues the bubble above. */
function Said({ mark, name, to, at, joined, children }: { mark: ReactNode; name: ReactNode; to?: ReactNode; at: number; joined?: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex gap-2.5 px-3", joined ? "pt-1" : "pt-3")}>
      <span className="w-7 shrink-0" aria-hidden="true">{joined ? null : mark}</span>
      <div className="min-w-0 flex-1 space-y-1">
        <div className={cn("flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground", joined && "sr-only")}>
          <span className="min-w-0 flex-1 break-words">{name}{to ? <> to {to}</> : null}</span>{time(at)}
        </div>
        {children}
      </div>
    </div>
  );
}

function MessageEntry({ entry, captain, joined }: { entry: Entry<"message">; captain: Captain; joined: boolean }) {
  const [open, setOpen] = useState(false);
  const { item, from } = entry;
  const long = isLong(entry.text);
  // The lead and the orchestrator of a card speak for the card, so they show as the card.
  const person = (name: string): ReactNode => name === CAPTAIN ? captain.name : item && [LEAD, ORCHESTRATOR, item.name].includes(name)
    ? <><CrewLink item={item} />{name === item.name ? "" : ` (${personName(name).toLowerCase()})`}</> : personName(name);
  const names = (list: string[]) => list.map((name, index) => <Fragment key={name}>{index ? ", " : null}{person(name)}</Fragment>);
  return (
    <Said at={entry.at} joined={joined} name={<span className="font-medium text-foreground">{person(from)}</span>} to={names(entry.to)}
      mark={from === CAPTAIN ? <CaptainMark name={captain.name} color={captain.color} className="size-7" /> : <PersonMark name={from === USER ? USER : item?.name ?? from} />}>
      <div className={cn(bubbleClass, long && !open && "max-h-64 overflow-hidden [mask-image:linear-gradient(to_bottom,black_80%,transparent)]")}><Markdown content={entry.text} /></div>
      {long || entry.waitingFor.length || entry.failedFor.length ? <div className="flex flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
        {long ? <button type="button" aria-expanded={open} className={cn(quietButton, "-ml-1 font-medium")} onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button> : null}
        {entry.waitingFor.length ? <span className="inline-flex items-center gap-1"><Icon name="Clock" className="size-3.5 shrink-0" aria-hidden="true" />Not read yet</span> : null}
        {entry.failedFor.length ? <span className={cn("inline-flex items-center gap-1", stateClass("failed"))}><Icon name="AlertCircle" className="size-3.5 shrink-0" aria-hidden="true" />Not delivered</span> : null}
      </div> : null}
    </Said>
  );
}

function UpdateEntry({ entry }: { entry: Entry<"update"> }) {
  const line = ({ item, state }: Entry<"update">["items"][number]) => <span className="min-w-0"><CrewLink item={item} /> {crewWord(state)}</span>;
  const [only] = entry.items;
  if (entry.items.length === 1 && only) return <p className="flex items-center justify-center gap-1.5 px-3 pt-4 text-sm text-muted-foreground"><CrewMark state={only.state} />{line(only)}</p>;
  return (
    <div className="space-y-1.5 px-3 pt-4 text-sm text-muted-foreground">
      <p className="flex items-center gap-3 before:h-px before:flex-1 before:bg-border after:h-px after:flex-1 after:bg-border">{entry.text}</p>
      <ul className="space-y-1.5">{entry.items.map(row => <li key={row.item.id} className="flex items-start gap-2"><span className="mt-0.5 inline-flex"><CrewMark state={row.state} /></span>{line(row)}</li>)}</ul>
    </div>
  );
}

const ENDED: Record<Exclude<CaptainRequestView["status"], "open" | "merging">, string> = { answered: "answered", merged: "merged", dismissed: "dismissed", withdrawn: "withdrawn" };
/** A request is a pill below the Captain's words. An open one goes to the Needs you card; an ended one opens its text. */
function RequestEntry({ entry: { request, at }, captain, joined }: { entry: Entry<"request">; captain: Captain; joined: boolean }) {
  const [open, setOpen] = useState(false);
  const showRequest = useOpenRequest(captain.threadId);
  const { status } = request;
  const live = status === "open" || status === "merging";
  const crossed = status === "dismissed" || status === "withdrawn";
  const pill = "inline-flex max-w-full items-center gap-1.5 rounded-xl px-3 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:min-h-10";
  return (
    <Said at={at} joined={joined} name={<span className="font-medium text-foreground">{captain.name}</span>} to="you" mark={<CaptainMark name={captain.name} color={captain.color} className="size-7" />}>
      {live ? <button type="button" aria-label={`${request.title}, ${status === "merging" ? "merging" : "needs you"}`} className={cn(pill, "bg-blue-600/10 font-medium text-blue-700 hover:bg-blue-600/15 dark:bg-blue-400/15 dark:text-blue-300 dark:hover:bg-blue-400/20")} onClick={() => showRequest(request.id)}>
        <span className="min-w-0 break-words">{request.title}</span>{status === "merging" ? <span className="shrink-0 font-normal">Merging…</span> : null}<Icon name="ChevronRight" className="size-3.5 shrink-0" aria-hidden="true" />
      </button> : <button type="button" aria-label={`${request.title}, ${ENDED[status]}`} aria-expanded={open} className={cn(pill, "bg-muted/70 text-muted-foreground hover:bg-muted")} onClick={() => setOpen(!open)}>
        {crossed ? null : <Icon name="Check" className="size-3.5 shrink-0 text-success-foreground" aria-hidden="true" />}<span className={cn("min-w-0 break-words", crossed && "line-through")}>{request.title}</span>
        <Icon name="ChevronDown" className={cn("size-3.5 shrink-0", !open && "-rotate-90")} aria-hidden="true" />
      </button>}
      {!live && open ? <div className="space-y-1.5 border-l-2 border-border pl-3 text-sm text-muted-foreground">
        {request.item ? <p className="text-xs">About <CrewLink item={request.item} /></p> : null}
        {request.body ? <div className="min-w-0 break-words [&>*>:last-child]:mb-0"><Markdown content={request.body} /></div> : null}
        {request.options.length ? <ol className="list-decimal pl-5">{request.options.map(option => <li key={option.label}>{option.label}{option.recommended ? " (recommended)" : ""}</li>)}</ol> : null}
        {request.note ? <p>{request.note}</p> : null}
        <p className="text-xs">{ENDED[status][0]!.toUpperCase() + ENDED[status].slice(1)}{request.endedAt ? <> at {time(request.endedAt)}</> : null}</p>
      </div> : null}
      {request.answer ? <div className={cn(bubbleClass, "bg-foreground/10")}><span className="text-muted-foreground">You: </span><span className="whitespace-pre-wrap">{request.answer}</span></div> : null}
    </Said>
  );
}

/** Who writes to whom. A question is the Captain's word to the user. An update has no writer. */
const speaker = (entry: CaptainTalkEntry) => entry.type === "update" ? null
  : entry.type === "request" || entry.from === CAPTAIN && entry.to.join() === USER ? "captain to user" : `${entry.from} ${entry.item?.id} ${entry.to.join()}`;
const TalkEntry = memo(function TalkEntry({ entry, captain, before }: { entry: CaptainTalkEntry; captain: Captain; before: CaptainTalkEntry | null }) {
  const newDay = !before || day(before.at) !== day(entry.at);
  const joined = !newDay && entry.at - before.at < SAME_TALK_MS && speaker(entry) !== null && speaker(before) === speaker(entry);
  return (
    <li data-message={entry.id}>
      {newDay ? <p className="pt-4 text-center text-xs text-muted-foreground">{day(entry.at)}</p> : null}
      {entry.type === "message" ? <MessageEntry entry={entry} captain={captain} joined={joined} /> : entry.type === "update" ? <UpdateEntry entry={entry} /> : <RequestEntry entry={entry} captain={captain} joined={joined} />}
    </li>
  );
});

const notOwn = () => false;
function Talk({ captain: { id, threadId, name, color, crew } }: { captain: CaptainView }) {
  const visible = useTabVisible();
  const { talk, error, refresh, older } = useCaptainTalk(id, threadId);
  // Rows draw again only when one of these changes, not at each change of the Crew.
  const captain = useMemo(() => ({ name, color, threadId }), [name, color, threadId]);
  const names = crew.map(item => item.name).join(" ");
  const order = useMemo(() => names.split(" "), [names]);
  return (
    <MemberOrder.Provider value={order}>
      {error ? <p role="alert" className="flex items-center gap-2 border-b border-destructive/30 px-3 py-2 text-xs text-destructive"><span className="min-w-0 flex-1">{error}</span><Button variant="outline" size="sm" onClick={() => void refresh()}>Try again</Button></p> : null}
      {talk ? <ScrollLog items={talk.entries} isOwn={notOwn} label="Captain talk" hasOlder={talk.cursor !== null} shown={visible} jump={0} onOlder={older} empty="No messages yet. What the Captain and its Crew write to each other shows here.">
        {talk.entries.map((entry, index) => <TalkEntry key={entry.id} entry={entry} captain={captain} before={talk.entries[index - 1] ?? null} />)}
      </ScrollLog> : error ? <div className="flex-1" /> : <p role="status" className={cn(hintClass, "flex-1")}>Loading messages…</p>}
      <WaitingLine captain={{ crew }} className="border-t border-border px-3 py-2" />
    </MemberOrder.Provider>
  );
}

/** The fixed tab "Talk": one chat of the Captain, its Crew and its requests. */
export function CaptainTalk({ threadId }: ExperimentalThreadTabProps) {
  return <WithCaptain threadId={threadId}>{captain => <>
    <header className="flex min-h-11 items-center gap-2 border-b border-border px-3"><CaptainMark name={captain.name} color={captain.color} /><Crumb captain={captain} page="Talk" /></header>
    <Talk key={captain.id} captain={captain} />
  </>}</WithCaptain>;
}
