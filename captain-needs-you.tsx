import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { Markdown, useBbNavigate, useComposer, useRpc } from "@get-bb/plugin-sdk/app";
import { captainRpc, type CaptainRequestView, type CaptainView } from "./captain-contract";
import { useCaptain } from "./captain-data";
import { CrewLink, linkClass, WaitingLine } from "./captain-talk";
import { changeDesk, useDesk, type Draft } from "./captain-desk";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { cn } from "./lib/utils";
import { relativeTimeLabel } from "./sidebar/relative-time";
import { CountBadge, stateClass } from "./status-mark";
import { Failure, fieldClass, useAction } from "./team-tab";
import { errorText } from "./team-talk";

type Rpc = ReturnType<typeof useRpc<typeof captainRpc>>;
type Request = CaptainRequestView;
const CHECKS: Record<string, string> = { passing: "checks pass", failing: "checks fail", pending: "waiting on checks", no_checks: "no checks" };
const isReady = (draft: Draft | undefined): draft is Draft => draft !== undefined && (draft.option !== undefined || draft.text.trim() !== "");
const ago = (at: number) => { const label = relativeTimeLabel(at, Date.now()); return label === "now" ? label : `${label} ago`; };

/** What the user reads when something else ended the request first. */
function tooLate({ title, status, answer, note }: Request): string {
  if (status === "withdrawn" && note) return note;
  if (status === "answered") return `“${title}” already had an answer: ${answer}. That one counts.`;
  return status === "merging" ? `The merge for “${title}” already runs.` : `“${title}” was already ${status}.`;
}

/** The banner above the composer. It draws nothing on a thread that is no Captain. */
export function NeedsYouBanner() {
  const { scope } = useComposer();
  return scope.kind === "thread" ? <ForThread key={scope.threadId} threadId={scope.threadId} /> : null;
}
function ForThread({ threadId }: { threadId: string }) {
  const { captain, refresh } = useCaptain(threadId);
  return captain ? <>
    <WaitingLine captain={captain} className="pb-2 text-xs" />
    <NeedsYou captain={captain} threadId={threadId} refresh={refresh} />
  </> : null;
}

const iconButton = "inline-flex size-7 items-center justify-center rounded-md text-muted-foreground hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:size-10";

function NeedsYou({ captain, threadId, refresh }: { captain: CaptainView; threadId: string; refresh(): Promise<void> }) {
  const rpc: Rpc = useRpc<typeof captainRpc>();
  const navigate = useBbNavigate();
  const desk = useDesk(threadId);
  const action = useAction();
  const [notice, setNotice] = useState<string | null>(null);
  const card = useRef<HTMLElement>(null);
  const moveFocus = useRef(false);
  /** The requests whose answer is on its way, so that their end is no surprise. */
  const sending = useRef(new Set<number>());
  const { requests } = captain;
  const index = Math.max(0, requests.findIndex(request => request.id === desk.open));
  const request = requests[index];

  const write = (target: Request, part: Partial<Draft>) => changeDesk(threadId, ({ drafts }) => {
    const old: Draft = drafts[target.id] ?? { title: target.title, text: "", saved: false };
    const draft: Draft = { ...old, saved: false, ...part };
    const { [target.id]: _old, ...others } = drafts;
    return { open: target.id, drafts: draft.option !== undefined || draft.text ? { ...others, [target.id]: draft } : others };
  });
  const forget = (id: number) => changeDesk(threadId, ({ drafts }) => { const { [id]: _sent, ...others } = drafts; return { drafts: others }; });
  /** Opens the next request, around the end, that is not one of these. */
  const showNext = (done: (request: Request) => boolean) => {
    const next = [...requests.slice(index + 1), ...requests.slice(0, index)].find(each => !done(each));
    if (!next) return false;
    moveFocus.current = true;
    changeDesk(threadId, () => ({ open: next.id }));
    return true;
  };

  useEffect(() => {
    if (!moveFocus.current) return;
    moveFocus.current = false;
    // The card takes the focus and not Merge, so that Enter cannot merge by accident.
    (card.current?.querySelector<HTMLElement>("[data-option]") ?? card.current)?.focus();
  }, [request?.id]);
  useEffect(() => {
    const gone = Object.entries(desk.drafts).filter(([id]) => !sending.current.has(Number(id)) && !requests.some(each => each.id === Number(id)));
    for (const [id, draft] of gone) { setNotice(`“${draft.title}” is closed. Talk shows what counts.`); forget(Number(id)); }
    // The next request shows itself, also when the user folded an earlier one.
    if (!requests.length && desk.collapsed) changeDesk(threadId, () => ({ collapsed: false }));
  }, [requests, desk]);

  if (!request) return notice ? <Notice text={notice} onClose={() => setNotice(null)} /> : null;
  const { item, pullRequest: pull } = request;
  const draft = desk.drafts[request.id];
  const ready = isReady(draft);
  const isQuestion = request.kind === "question";
  const several = requests.filter(each => each.kind === "question").length > 1;
  const merging = request.status === "merging";
  const blocked = action.busy || merging;
  const saved = requests.filter(each => desk.drafts[each.id]?.saved);
  const waiting = requests.filter(each => saved.includes(each) || each === request && ready);
  const canRetry = request.kind === "problem" && item !== null && captain.crew.some(each => each.id === item.id && each.state === "failed" && !each.threadId);

  /** One call that ends a request. The first answer, dismissal or merge counts, here or on another screen. */
  async function settle(target: Request, verb: string, call: () => Promise<{ accepted: boolean; request: Request }>) {
    sending.current.add(target.id);
    try {
      const { accepted, request: now } = await call();
      if (now.status === "open") return false;
      if (!accepted) setNotice(tooLate(now));
      else if (now.status === "merged") setNotice(`Merged #${now.pullRequest?.number}: ${now.pullRequest?.title}.`);
      if (now.status !== "merging") forget(target.id);
      return now.status !== "merging";
    } catch (failure) { throw new Error(`“${target.title}” was not ${verb}: ${errorText(failure)}`); }
    finally { sending.current.delete(target.id); }
  }
  const send = (targets: Request[]) => void action.run(async () => {
    setNotice(null);
    const done: Request[] = [];
    try {
      for (const target of targets) {
        const { option, text } = desk.drafts[target.id]!;
        if (await settle(target, "sent", () => rpc.call("answerCaptainRequest", { requestId: target.id, ...(option === undefined ? {} : { option }), ...(text.trim() ? { text } : {}) }))) done.push(target);
      }
    } finally { if (done.includes(request)) showNext(each => done.includes(each)); await refresh(); }
  });
  const end = (verb: string, call: () => Promise<{ accepted: boolean; request: Request }>) => void action.run(async () => {
    setNotice(null);
    try { if (await settle(request, verb, call)) showNext(() => false); } finally { await refresh(); }
  });
  function saveAndNext() {
    write(request!, { saved: true });
    if (!showNext(each => desk.drafts[each.id]?.saved === true || each.kind === "thread")) card.current?.querySelector<HTMLElement>("[data-send-all]")?.focus();
  }
  const pick = (place: number) => write(request, { option: draft?.option === place ? undefined : place });

  function onKeyDown(event: KeyboardEvent<HTMLElement>) {
    if (event.nativeEvent.isComposing || event.altKey || blocked) return;
    const target = event.target as HTMLElement;
    const typing = target instanceof HTMLTextAreaElement;
    const options = Array.from(card.current!.querySelectorAll<HTMLElement>("[data-option]"));
    const at = options.indexOf(target);
    const command = event.metaKey || event.ctrlKey;
    if (event.key === "Enter" && command) { event.preventDefault(); if (waiting.length) send(waiting); return; }
    if (command) return;
    if (event.key === "Enter" && !event.shiftKey && (typing || at >= 0 || target === card.current)) {
      // A phone keyboard has no Shift+Enter, so Enter makes a new line there.
      if (typing && window.matchMedia?.("(pointer: coarse)").matches) return;
      event.preventDefault();
      if (!ready) { if (at >= 0) pick(at); }
      else if (isQuestion && several) saveAndNext();
      else send([request!]);
    } else if (typing && draft?.text) return;
    else if ((event.key === "ArrowDown" || event.key === "ArrowUp") && options.length) {
      event.preventDefault();
      const down = event.key === "ArrowDown";
      options[at < 0 ? (down ? 0 : options.length - 1) : (at + (down ? 1 : -1) + options.length) % options.length]!.focus();
    } else if (!typing && /^[1-9]$/.test(event.key) && Number(event.key) <= options.length) {
      event.preventDefault();
      if (draft?.option !== Number(event.key) - 1) pick(Number(event.key) - 1);
      options[Number(event.key) - 1]!.focus();
    }
  }

  const message = notice ? <Notice text={notice} onClose={() => setNotice(null)} /> : null;
  if (desk.collapsed) return (
    <div className="space-y-2">
      {message}
      <div className="flex justify-center">
        <button type="button" aria-label={`${requests.length} need you: ${request.title}`} onClick={() => changeDesk(threadId, () => ({ collapsed: false }))}
          className={cn("flex min-h-8 max-w-full items-center gap-2 rounded-lg border border-border bg-background px-3 text-xs shadow-sm hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:min-h-10", stateClass("input"))}>
          <CountBadge count={requests.length} /><span className="truncate">{request.title}</span>
        </button>
      </div>
    </div>
  );
  return (
    <div className="space-y-2">
      {message}
      <section ref={card} tabIndex={-1} aria-label="Needs you" onKeyDown={onKeyDown} className="rounded-xl border border-border bg-background p-3 text-sm text-foreground shadow-sm focus:outline-none">
        <div className="-mt-1 flex min-h-7 items-center gap-1.5 text-xs text-muted-foreground">
          <span className="font-medium">Needs you</span><span className="tabular-nums">{index + 1} of {requests.length}</span>
          {saved.length ? <span className="tabular-nums">· {saved.length} saved</span> : null}
          <span className="-mr-1.5 ml-auto flex">
            {requests.length > 1 ? <>
              <button type="button" aria-label="Previous request" className={iconButton} onClick={() => changeDesk(threadId, () => ({ open: requests.at(index - 1)!.id }))}><Icon name="ChevronLeft" className="size-4" aria-hidden="true" /></button>
              <button type="button" aria-label="Next request" className={iconButton} onClick={() => changeDesk(threadId, () => ({ open: requests[(index + 1) % requests.length]!.id }))}><Icon name="ChevronRight" className="size-4" aria-hidden="true" /></button>
            </> : null}
            <button type="button" aria-label="Fold" className={iconButton} onClick={() => changeDesk(threadId, () => ({ collapsed: true }))}><Icon name="X" className="size-4" aria-hidden="true" /></button>
          </span>
        </div>
        <div className="max-h-[28dvh] overflow-y-auto sm:max-h-[40dvh]">
          <h3 className="break-words font-semibold">{request.title}</h3>
          <p className="flex flex-wrap gap-x-1 text-xs text-muted-foreground">
            <span>{ago(request.createdAt)}</span>
            {item ? <>{" · "}<CrewLink item={item} /></> : null}
          </p>
          {pull ? <p className="mt-2 text-xs text-muted-foreground">
            <a href={pull.url} target="_blank" rel="noreferrer" className={linkClass}>Open pull request #{pull.number}</a>
            {" · "}{CHECKS[pull.checks] ?? "checks unknown"} · commit <code>{pull.headSha.slice(0, 7)}</code>
          </p> : null}
          {request.body ? <div className="mt-2"><Markdown content={request.body} /></div> : null}
          {request.note ? <p role="status" className="mt-2 rounded-md bg-muted/60 px-2 py-1.5 text-xs">{request.note}</p> : null}
        </div>
        {request.options.length ? <div role="group" aria-label="Options" className="-mx-1.5 mt-2 space-y-0.5">
          {request.options.map((option, place) => {
            const picked = draft?.option === place;
            return (
              <button key={place} type="button" data-option aria-pressed={picked} disabled={blocked} onClick={() => pick(place)}
                className={cn("flex w-full items-start gap-2.5 rounded-md p-1.5 text-left hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring disabled:opacity-60", picked && "bg-state-active")}>
                <span className={cn("inline-flex size-5 shrink-0 items-center justify-center rounded text-xs tabular-nums", picked ? "bg-foreground text-background" : "bg-muted text-muted-foreground")}>{place + 1}</span>
                <span className="min-w-0 break-words"><span className="font-medium">{option.label}</span>{option.recommended ? <span className="ml-2 text-muted-foreground">Recommended</span> : null}
                  {option.detail ? <span className="block text-xs text-muted-foreground">{option.detail}</span> : null}</span>
              </button>
            );
          })}
        </div> : null}
        {request.kind === "thread" ? null : (
          <textarea aria-label="Your own answer" rows={1} value={draft?.text ?? ""} readOnly={blocked} placeholder={isQuestion && !request.options.length ? "Type your answer" : "Or type your own answer"}
            onChange={event => write(request, { text: event.target.value })} className={cn(fieldClass, "mt-2 max-h-40 min-h-9 resize-none py-2 [field-sizing:content]")} />
        )}
        {captain.paused ? <p className="mt-1.5 text-xs text-muted-foreground">{captain.name} is paused. It reads your answer when you resume it.</p> : null}
        <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
          {request.kind === "thread" ? null : <Button type="button" variant="outline" size="sm" className="mr-auto" disabled={blocked} onClick={() => end("dismissed", () => rpc.call("dismissCaptainRequest", { requestId: request.id }))}>Dismiss</Button>}
          {actions()}
        </div>
        <Failure error={action.error} />
      </section>
    </div>
  );

  function actions(): ReactNode {
    const enter = <kbd className="rounded bg-muted px-1 text-muted-foreground pointer-coarse:hidden" aria-hidden="true">↵</kbd>;
    return <>
      {request!.kind === "thread" && item?.threadId ? <Button type="button" size="sm" onClick={() => navigate.toThread(item.threadId!, { split: true })}>Open thread</Button> : null}
      {isQuestion && !several || !isQuestion && ready ? <Button type="button" size="sm" variant={isQuestion ? "default" : "outline"} disabled={!ready || blocked} onClick={() => send([request!])}>Send</Button> : null}
      {isQuestion && several ? <>
        <Button type="button" size="sm" variant="outline" disabled={!ready || blocked} onClick={() => send([request!])}>Send this one now</Button>
        <Button type="button" size="sm" variant="outline" disabled={!ready || blocked} onClick={saveAndNext}>Save & next {enter}</Button>
      </> : null}
      {isQuestion && several || saved.length ? <Button type="button" size="sm" data-send-all disabled={!waiting.length || blocked} onClick={() => send(waiting)}>Send answers</Button> : null}
      {canRetry ? <Button type="button" size="sm" disabled={blocked} onClick={() => void action.run(async () => { await rpc.call("changeCrewItem", { captainId: captain.id, itemId: item!.id, change: "retry" }); await refresh(); })}>Try again</Button> : null}
      {pull ? <Button type="button" size="sm" disabled={blocked} onClick={() => end("merged", () => rpc.call("mergeCaptainRequest", { requestId: request!.id, number: pull.number, headSha: pull.headSha }))}>
        <Icon name="GitMerge" aria-hidden="true" />{merging ? "Merging…" : `Merge #${pull.number}`}</Button> : null}
    </>;
  }
}

function Notice({ text, onClose }: { text: string; onClose(): void }) {
  return (
    <div role="status" className="flex items-start gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-xs text-foreground">
      <span className="min-w-0 flex-1 break-words">{text}</span>
      <button type="button" aria-label="Close this message" onClick={onClose} className="shrink-0 rounded text-muted-foreground hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"><Icon name="X" className="size-3.5" aria-hidden="true" /></button>
    </div>
  );
}
