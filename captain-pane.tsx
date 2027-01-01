import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { experimental_useAppPanel as useAppPanel, experimental_useTabVisible as useTabVisible, useBbNavigate, useRpc, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import { captainRpc, RUNNING_STATES, type CaptainRequestView, type CaptainView, type CrewItemView, type CrewState, type PullRequestView } from "./captain-contract";
import { useCaptain } from "./captain-data";
import { openRequest } from "./captain-desk";
import { CaptainMark } from "./captain-mark";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { Select } from "./components/ui/select";
import { cn } from "./lib/utils";
import { ProviderGlyph } from "./sidebar/ProviderGlyph";
import { relativeTimeLabel } from "./sidebar/relative-time";
import { StateIcon, stateClass, type WorkState } from "./status-mark";
import { ConfirmButton, Failure, fieldClass, hintClass, Labeled, useAction } from "./team-tab";

type Rpc = ReturnType<typeof useRpc<typeof captainRpc>>;
/** A longer section shows this many rows and a button for the rest. */
const FIRST_ROWS = 8;

/** bb shows a fixed tab as an icon, so each tab says what it is, as Capy does: Captain › page. */
export const Crumb = ({ captain, page }: { captain: CaptainView; page: string }) => (
  <h2 className="flex min-w-0 items-center gap-1 text-sm">
    <span className="min-w-0 truncate text-muted-foreground" title={captain.purpose}>{captain.name}</span>
    <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /><span className="shrink-0 font-semibold">{page}</span>
  </h2>
);

/** One fixed tab of a Captain thread, once its Captain is loaded. A failed read keeps the last one on the screen. */
export function WithCaptain({ threadId, children }: { threadId: string; children(captain: CaptainView, refresh: () => Promise<void>): ReactNode }) {
  const { captain, error, refresh } = useCaptain(threadId);
  if (captain) return <div className="flex h-full min-h-0 flex-col bg-background text-foreground">
    {error ? <p role="alert" className="border-b border-destructive/30 px-3 py-2 text-xs text-destructive">This may be out of date: {error.message}</p> : null}
    {children(captain, refresh)}
  </div>;
  if (captain === null) return <p className={hintClass}>This thread is no Captain.</p>;
  return error
    ? <div className={hintClass}><p role="alert" className="text-destructive">{error.message}</p><Button variant="outline" size="sm" className="mt-3" onClick={() => void refresh()}>Try again</Button></div>
    : <p role="status" className={hintClass}>Loading the Captain…</p>;
}

// ---- Marks and words

const STATES: Record<CrewState, { label: string; mark: WorkState | string }> = {
  planned: { label: "Waiting", mark: "Clock" }, starting: { label: "Starting", mark: "starting" }, working: { label: "Working", mark: "working" }, asking: { label: "Waits for your answer", mark: "input" },
  ready: { label: "Ready to merge", mark: "GitPullRequestArrow" }, finished: { label: "Finished", mark: "done" }, merged: { label: "Merged", mark: "done" }, failed: { label: "Failed", mark: "failed" }, stopped: { label: "Stopped", mark: "CircleX" },
};
/** "finished", for a sentence about an item. */
export const crewWord = (state: CrewState) => STATES[state].label.toLowerCase();
export function CrewMark({ state }: { state: CrewState }) {
  const { label, mark } = STATES[state];
  return /^[A-Z]/.test(mark) ? <span role="img" aria-label={label} className={cn("inline-flex size-4 shrink-0", state === "ready" ? "text-success-foreground" : "text-muted-foreground")}><Icon name={mark} className="size-full" aria-hidden="true" /></span>
    : <StateIcon state={mark as WorkState} label={label} className={mark === "working" ? "motion-safe:animate-spin [animation-duration:4s]" : undefined} />;
}
const REQUESTS: Record<CaptainRequestView["kind"], { label: string; mark: ReactNode }> = {
  question: { label: "Question", mark: <StateIcon state="input" /> }, thread: { label: "Asks in its thread", mark: <StateIcon state="input" /> }, problem: { label: "Problem", mark: <StateIcon state="failed" /> },
  merge: { label: "Merge request", mark: <Icon name="GitMerge" className={cn("size-4 shrink-0", stateClass("input"))} aria-hidden="true" /> },
};

type Pull = Extract<PullRequestView, { outcome: "available" }>;
const CHECKS: Record<string, string> = { passing: "checks pass", failing: "checks fail", pending: "waiting on checks", no_checks: "no checks" };
const isOpen = (pull: PullRequestView | null): pull is Pull => pull?.outcome === "available" && (pull.state === "open" || pull.state === "draft");
const fails = (pull: PullRequestView | null) => isOpen(pull) && (pull.checks === "failing" || pull.mergeable === "conflicts");
/** What the user needs to know of a pull request, in a few words. */
export function pullText(pull: Pull): string {
  if (pull.state === "merged" || pull.state === "closed") return pull.state;
  const checks = pull.mergeable === "conflicts" ? "conflicts" : CHECKS[pull.checks] ?? "checks unknown";
  return pull.state === "draft" ? `draft, ${checks}` : checks;
}
const pullIcon = (pull: Pull) => pull.state === "merged" ? { name: "GitMerge", color: "text-violet-600 dark:text-violet-300" }
  : pull.state === "closed" ? { name: "GitPullRequestClosed", color: stateClass("failed") }
  : { name: pull.state === "draft" ? "GitPullRequestDraft" : "GitPullRequestArrow", color: fails(pull) ? stateClass("failed") : pull.checks === "pending" ? "text-amber-700 dark:text-amber-400" : pull.checks === "passing" && pull.state === "open" ? "text-success-foreground" : "text-muted-foreground" };
function PullMark({ pull, className }: { pull: Pull; className: string }) {
  const { name, color } = pullIcon(pull);
  return <Icon name={name} className={cn("shrink-0", color, className)} aria-hidden="true" />;
}
const PullLink = ({ pull, icon }: { pull: Pull; icon?: boolean }) => (
  <a href={pull.url} target="_blank" rel="noreferrer" title={pull.title} aria-label={`Pull request ${pull.number}, ${pullText(pull)}`}
    className="pointer-events-auto relative inline-flex shrink-0 items-center gap-1 rounded tabular-nums hover:text-foreground hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2 pointer-coarse:after:-inset-y-3 pointer-coarse:after:content-['']">
    {icon ? <PullMark pull={pull} className="size-3.5" /> : null}#{pull.number}
  </a>
);

// ---- Rows and sections

/** Shows a request in the Needs you card above the message box. On a phone the pane covers that card, so the pane closes. */
export function useOpenRequest(captainThreadId: string) {
  const panel = useAppPanel();
  return (requestId: number) => {
    openRequest(captainThreadId, requestId);
    if (window.matchMedia?.("(max-width: 767px)").matches) panel.close();
  };
}

/** Two lines: mark, title and time, then muted facts. The whole row is one button; links and More lie above it. */
function Row({ mark, title, strong, time, facts, note, failed, onOpen, more }: {
  mark: ReactNode; title: string; strong?: boolean; time: string; facts: ReactNode[]; note?: string | null; failed?: boolean;
  /** Without it a click shows More. */
  onOpen?: () => void; more?: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <li>
      <div className="group/row relative flex items-start gap-2.5 rounded-lg px-3 py-1.5 hover:bg-state-hover">
        <button type="button" aria-label={title} className="absolute inset-0 rounded-lg focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring" onClick={onOpen ?? (() => setOpen(!open))} />
        <span className="pointer-events-none mt-0.5 inline-flex">{mark}</span>
        <div className="pointer-events-none min-w-0 flex-1">
          <p className={cn("truncate text-sm text-foreground", strong && "font-medium")} title={title}>{title}</p>
          <p className="flex min-w-0 items-center gap-1.5 overflow-hidden whitespace-nowrap text-xs leading-5 text-muted-foreground">
            {facts.filter(Boolean).map((fact, index) => <Fragment key={index}>{index ? <span aria-hidden="true">·</span> : null}{fact}</Fragment>)}
          </p>
          {note ? <p className={cn("break-words text-xs leading-5", !open && "line-clamp-2", failed ? stateClass("failed") : "text-muted-foreground")}>{note}</p> : null}
        </div>
        <div className="pointer-events-none flex shrink-0 flex-col items-end text-xs leading-5 tabular-nums text-muted-foreground">
          <span>{time}</span>
          {more ? <button type="button" aria-label={`More about ${title}`} aria-expanded={open} onClick={() => setOpen(!open)}
            className={cn("pointer-events-auto relative inline-flex h-5 w-6 items-center justify-end rounded hover:text-foreground focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:opacity-100 pointer-coarse:after:absolute pointer-coarse:after:-inset-x-2.5 pointer-coarse:after:-bottom-2.5 pointer-coarse:after:-top-1.5 pointer-coarse:after:content-['']", !open && "opacity-0 group-hover/row:opacity-100")}>
            <Icon name="MoreHorizontal" className="size-4" aria-hidden="true" />
          </button> : null}
        </div>
      </div>
      {open && more ? <div className="space-y-2 pb-3 pl-[2.375rem] pr-3 pt-1 text-xs leading-5 text-muted-foreground">{more}</div> : null}
    </li>
  );
}

/** Folded sections by Captain thread and title. A closed tab keeps them. */
const folds = new Map<string, boolean>();

function Section({ id, title, count, always, searching, children }: { id: string; title: string; count: string; always?: boolean; searching: boolean; children: ReactNode[] }) {
  const key = `${id} ${title}`;
  const [folded, setFolded] = useState(() => folds.get(key) ?? false);
  const [all, setAll] = useState(false);
  if (!children.length && (searching || !always)) return null;
  // A search shows each match, also in a folded section.
  const open = searching || !folded;
  const hidden = searching || all ? 0 : Math.max(0, children.length - FIRST_ROWS);
  return (
    <section aria-label={title} className="space-y-0.5">
      <h3><button type="button" aria-expanded={open} disabled={searching} onClick={() => { folds.set(key, !folded); setFolded(!folded); }}
        className="flex min-h-8 w-full items-center gap-2 rounded-lg bg-muted/70 px-3 text-left text-sm font-medium text-foreground enabled:hover:bg-muted focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:min-h-11">
        {title}<span className="font-normal tabular-nums text-muted-foreground">{count}</span>
        {searching ? null : <Icon name="ChevronDown" className={cn("size-3.5 text-muted-foreground transition-transform motion-reduce:transition-none", folded && "-rotate-90")} aria-hidden="true" />}
      </button></h3>
      {open && children.length ? <ul>{hidden ? children.slice(0, FIRST_ROWS) : children}</ul> : null}
      {open && hidden ? <Button variant="ghost" size="sm" className="ml-7 px-2 text-muted-foreground max-md:pointer-coarse:h-10" onClick={() => setAll(true)}>{hidden} more</Button> : null}
    </section>
  );
}

/** Why it does not go on shows on the row. For other items the last words show with More. */
const hasNote = (item: CrewItemView) => home(item) === "waiting";
function CrewDetails({ item, rpc, captainId, refresh }: { item: CrewItemView; rpc: Rpc; captainId: number; refresh(): Promise<void> }) {
  const action = useAction();
  const change = (change: "release" | "retry") => void action.run(async () => { await rpc.call("changeCrewItem", { captainId, itemId: item.id, change }); await refresh(); });
  return <>
    {item.detail && !hasNote(item) ? <p className="whitespace-pre-wrap break-words text-foreground">{item.detail}</p> : null}
    {item.designAccepted ? <p className="break-words">The Captain accepted the design. Source: {item.designAccepted.source}</p> : null}
    <p>{item.kind === "card" ? "Worktree Card" : "Loose thread"} <span className="text-foreground">{item.name}</span> in {item.projectName}{item.needs.length ? `. Needs ${item.needs.join(", ")}` : ""}</p>
    <div className="flex flex-wrap items-center gap-2">
      {/* An item that has a thread goes on with a message in that thread. */}
      {item.state === "failed" && !item.threadId ? <Button variant="outline" size="sm" disabled={action.busy} onClick={() => change("retry")}>Start again</Button> : null}
      <ConfirmButton label="Remove from the Crew" question={`Remove ${item.title}?`} yes="Remove" busy={action.busy} onConfirm={() => change("release")}
        note={item.threadId ? "Its thread works on and belongs to you again." : "It has not started, so this cancels it."} />
    </div>
    <Failure error={action.error} />
  </>;
}

// ---- Header

function Settings({ captain, rpc, refresh, onLimit }: { captain: CaptainView; rpc: Rpc; refresh(): Promise<void>; onLimit: ((limit: number) => void) | null }) {
  // Null until the user edits the field. Only an edited field is saved, so an old page does not undo a change from elsewhere.
  const [name, setName] = useState<string | null>(null);
  const [purpose, setPurpose] = useState<string | null>(null);
  const save = useAction();
  const end = useAction();
  const edits = { ...(name !== null && name.trim() !== captain.name ? { name } : {}), ...(purpose !== null && purpose.trim() !== captain.purpose ? { purpose } : {}) };
  return (
    <form aria-label="Captain settings" className="space-y-3 border-b border-border bg-muted/20 p-3" onSubmit={(event: FormEvent) => {
      event.preventDefault();
      void save.run(async () => { await rpc.call("updateCaptain", { captainId: captain.id, ...edits }); await refresh(); setName(null); setPurpose(null); });
    }}>
      <Labeled label="Crew items that run at once"><Select className="w-24" disabled={!onLimit} value={captain.maxRunning} onChange={event => onLimit?.(Number(event.target.value))}>
        {Array.from({ length: 20 }, (_, index) => index + 1).map(limit => <option key={limit} value={limit}>{limit}</option>)}
      </Select></Labeled>
      <Labeled label="Name"><Input className="h-9" maxLength={60} value={name ?? captain.name} readOnly={save.busy} onChange={event => setName(event.target.value)} /></Labeled>
      <Labeled label="Purpose"><textarea rows={3} maxLength={4000} className={cn(fieldClass, "resize-y py-1.5")} value={purpose ?? captain.purpose} readOnly={save.busy} onChange={event => setPurpose(event.target.value)} /></Labeled>
      <Failure error={save.error} />
      <div className="flex flex-wrap items-start justify-between gap-2">
        <Button type="submit" size="sm" disabled={save.busy || !Object.keys(edits).length || name?.trim() === "" || purpose?.trim() === ""}>{save.busy ? "Saving…" : "Save"}</Button>
        <ConfirmButton label="Turn back into a thread" question={`Turn ${captain.name} back into a thread?`} yes="Turn back" busy={end.busy} note="The thread and its chat stay. Its Crew works on and belongs to you again."
          onConfirm={() => void end.run(async () => { await rpc.call("endCaptain", { captainId: captain.id }); await refresh(); })} />
      </div>
      <Failure error={end.error} />
    </form>
  );
}

const STATUS: Record<CaptainView["status"], { label: string; state: WorkState }> = {
  working: { label: "Working", state: "working" }, "waiting-for-input": { label: "Waits for your answer", state: "input" }, failed: { label: "Failed", state: "failed" }, idle: { label: "Idle", state: "idle" },
};

/** What a Captain does now, in words. */
export const captainWords = ({ paused, status }: Pick<CaptainView, "paused" | "status">, crewRuns: boolean) => paused ? "Paused" : status === "idle" && crewRuns ? "Waiting on its Crew" : STATUS[status].label;

function Header({ captain, rpc, refresh }: { captain: CaptainView; rpc: Rpc; refresh(): Promise<void> }) {
  const [open, setOpen] = useState(false);
  const action = useAction();
  const update = (change: { paused?: boolean; maxRunning?: number }) => void action.run(async () => { await rpc.call("updateCaptain", { captainId: captain.id, ...change }); await refresh(); });
  const { state } = STATUS[captain.status];
  return (
    <header>
      <div className="flex items-center gap-1.5 border-b border-border px-3 py-2">
        <CaptainMark name={captain.name} color={captain.color} className="size-7" />
        <div className="mr-auto min-w-0">
          <Crumb captain={captain} page="Overview" />
          <p className={cn("flex items-center gap-1 truncate text-xs", captain.paused ? "text-muted-foreground" : stateClass(state))}>
            {captain.paused || state === "idle" ? null : <StateIcon state={state} className={cn("size-3.5", state === "working" && "motion-safe:animate-spin [animation-duration:4s]")} />}{captainWords(captain, captain.running > 0)}
          </p>
        </div>
        <Button variant="outline" size="sm" className="shrink-0 max-md:pointer-coarse:h-10" disabled={action.busy} onClick={() => update({ paused: !captain.paused })}>{captain.paused ? "Resume" : "Pause"}</Button>
        <Button variant="ghost" className="size-8 shrink-0 p-0 text-muted-foreground hover:text-foreground max-md:pointer-coarse:size-10" aria-label="Captain settings" aria-expanded={open} onClick={() => setOpen(!open)}><Icon name="MoreHorizontal" aria-hidden="true" /></Button>
      </div>
      {action.error ? <div className="border-b border-border px-3 py-2"><Failure error={action.error} /></div> : null}
      {open ? <Settings captain={captain} rpc={rpc} refresh={refresh} onLimit={action.busy ? null : maxRunning => update({ maxRunning })} /> : null}
      {captain.paused ? <p role="status" className="border-b border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">Paused: the Captain starts nothing new and gets no news. Crew items that run now go on.</p> : null}
    </header>
  );
}

// ---- Overview

/** The section of an item. An open pull request also has its own row, so an item that only waits for its merge needs no other. */
function home(item: CrewItemView): "running" | "waiting" | "pull" | "threads" | "finished" {
  if (RUNNING_STATES.includes(item.state)) return "running";
  if (item.state === "planned" || item.state === "failed" || item.state === "stopped") return "waiting";
  if (item.state === "ready") return "pull";
  return item.kind === "thread" ? "threads" : "finished";
}
const matches = (words: string, ...texts: (string | null | undefined)[]) => !words || texts.join(" ").toLowerCase().includes(words);

function Overview({ captain, refresh }: { captain: CaptainView; refresh(): Promise<void> }) {
  const rpc = useRpc<typeof captainRpc>();
  const navigate = useBbNavigate();
  const showRequest = useOpenRequest(captain.threadId);
  const visible = useTabVisible();
  const input = useRef<HTMLInputElement>(null);
  const [search, setSearch] = useState("");
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => { const timer = setInterval(() => setNow(Date.now()), 30_000); return () => clearInterval(timer); }, []);
  useEffect(() => {
    if (!visible) return;
    const focus = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.metaKey || event.ctrlKey || event.altKey || event.defaultPrevented) return;
      if ((event.target as Element | null)?.closest?.("input, textarea, select, [contenteditable]")) return;
      event.preventDefault(); input.current?.focus();
    };
    window.addEventListener("keydown", focus);
    return () => window.removeEventListener("keydown", focus);
  }, [visible]);

  const words = search.trim().toLowerCase();
  const time = (at: number) => relativeTimeLabel(at, Math.max(now, at));
  const openThread = (threadId: string | null | undefined) => threadId ? () => navigate.toThread(threadId, { split: true }) : undefined;
  const requests = captain.requests.filter(request => matches(words, request.title, request.body, request.item?.title, REQUESTS[request.kind].label));
  const crew = captain.crew.filter(item => matches(words, item.title, item.name, item.stage, item.model, item.projectName, item.detail, STATES[item.state].label,
    item.pullRequest?.outcome === "available" ? `#${item.pullRequest.number} ${item.pullRequest.title}` : null));
  const newest = (a: CrewItemView, b: CrewItemView) => b.updatedAt - a.updatedAt;
  const at = (place: ReturnType<typeof home>) => crew.filter(item => home(item) === place);
  const pulls = crew.filter(item => isOpen(item.pullRequest) || home(item) === "pull").sort((a, b) => Number(fails(b.pullRequest)) - Number(fails(a.pullRequest)) || newest(a, b));
  const openPulls = pulls.filter(item => isOpen(item.pullRequest)).length;

  const draw = (item: CrewItemView) => {
    const pull = item.pullRequest;
    return <Row key={item.id} mark={<CrewMark state={item.state} />} title={item.title} strong={item.state === "asking" || item.state === "failed"} time={time(item.updatedAt)} onOpen={openThread(item.threadId)}
      note={hasNote(item) ? item.detail : null} failed={item.state === "failed"}
      facts={[
        item.providerId ? <span className="inline-flex min-w-0 items-center gap-1"><ProviderGlyph providerId={item.providerId} leading /><span className="truncate">{item.model ?? item.providerId}</span></span> : null,
        item.stage ?? (item.kind === "thread" ? "Thread" : null) ? <span>{item.stage ?? "Thread"}</span> : null,
        item.team ? <span>{item.team.working} of {item.team.members} working</span> : null,
        pull?.outcome === "available" ? <PullLink pull={pull} icon /> : pull ? <span>Pull request unknown</span> : null,
        item.projectId !== captain.projectId ? <span className="truncate">{item.projectName}</span> : null,
      ]}
      more={<CrewDetails item={item} rpc={rpc} captainId={captain.id} refresh={refresh} />} />;
  };
  const drawPull = (item: CrewItemView) => {
    const pull = item.pullRequest?.outcome === "available" ? item.pullRequest : null;
    return <Row key={item.id} mark={pull ? <PullMark pull={pull} className="size-4" /> : <Icon name="CircleQuestion" className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />} title={pull?.title ?? item.title} time={time(item.updatedAt)} onOpen={openThread(item.threadId)}
      facts={pull ? [<PullLink pull={pull} />, <span>{pullText(pull)}</span>, pull.title === item.title ? null : <span className="truncate">{item.title}</span>] : [<span>Pull request status unknown</span>]}
      more={<CrewDetails item={item} rpc={rpc} captainId={captain.id} refresh={refresh} />} />;
  };
  const section = { id: captain.threadId, searching: words !== "" };
  const empty = !captain.crew.length && !captain.requests.length;

  return <>
    <Header captain={captain} rpc={rpc} refresh={refresh} />
    <div className="min-h-0 flex-1 space-y-2 overflow-y-auto p-2">
      <div className="relative">
        <Icon name="Search" className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
        <Input ref={input} type="search" aria-label="Search the Crew" aria-keyshortcuts="/" placeholder="Search requests, work and PRs" value={search} onChange={event => setSearch(event.target.value)}
          onKeyDown={event => { if (event.key === "Escape" && search) { event.stopPropagation(); setSearch(""); } }} className="h-9 pl-9 pr-3 max-md:pointer-coarse:h-11 [&::-webkit-search-cancel-button]:grayscale" />
        {search ? null : <kbd aria-hidden="true" className="pointer-events-none absolute right-2 top-1/2 -translate-y-1/2 rounded bg-muted px-1.5 py-0.5 font-sans text-xs text-muted-foreground pointer-coarse:hidden">/</kbd>}
      </div>
      <Section {...section} title="Needs you" count={String(requests.length)}>
        {requests.map(request => <Row key={request.id} strong mark={REQUESTS[request.kind].mark} title={request.title} time={time(request.createdAt)}
          facts={request.kind === "thread" && request.body ? [<span className="truncate">{request.body}</span>] : [request.item ? <span className="truncate">{request.item.title}</span> : null, <span>{request.status === "merging" ? "Merging…" : REQUESTS[request.kind].label}</span>]}
          onOpen={request.kind === "thread" ? openThread(request.item?.threadId) : () => showRequest(request.id)} />)}
      </Section>
      <Section {...section} title="In progress" always={!empty} count={words ? String(at("running").length) : `${captain.running} / ${captain.maxRunning}`}>{at("running").map(draw)}</Section>
      <Section {...section} title="Waiting" count={String(at("waiting").length)}>{at("waiting").sort((a, b) => Number(a.state === "planned") - Number(b.state === "planned")).map(draw)}</Section>
      <Section {...section} title="Pull requests" count={[openPulls ? `${openPulls} open` : "", pulls.length > openPulls ? `${pulls.length - openPulls} unknown` : ""].filter(Boolean).join(", ")}>{pulls.map(drawPull)}</Section>
      <Section {...section} title="Threads" count={String(at("threads").length)}>{at("threads").sort(newest).map(draw)}</Section>
      <Section {...section} title="Finished" count={String(at("finished").length)}>{at("finished").sort(newest).map(draw)}</Section>
      {empty ? <p className={cn(hintClass, "text-balance")}>No Crew yet. Tell the Captain what to do. The cards and threads that it starts show here.</p>
        : words && !requests.length && !crew.length ? <p role="status" className={hintClass}>Nothing matches “{search.trim()}”.</p> : null}
    </div>
  </>;
}

/** The fixed tab "Overview": what needs the user and what the Crew does. */
export function CaptainOverview({ threadId }: ExperimentalThreadTabProps) {
  return <WithCaptain threadId={threadId}>{(captain, refresh) => <Overview key={captain.id} captain={captain} refresh={refresh} />}</WithCaptain>;
}
