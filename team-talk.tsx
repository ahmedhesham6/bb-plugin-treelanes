import { memo, useCallback, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Markdown } from "@get-bb/plugin-sdk/app";
import { ALL, BOARD, LEAD, ORCHESTRATOR, USER, type NewMessage, type TeamMemberView, type TeamMessageView } from "./team-contract";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { COARSE_POINTER_TEXT_BASE_CLASS } from "./components/ui/coarse-pointer-sizing";
import { cn } from "./lib/utils";

const LONG_TEXT = 1500;
const LONG_LINES = 24;
/** A reader this near the end follows new messages. */
const NEAR_END = 48;

export const errorText = (error: unknown) => error instanceof Error ? error.message : String(error);
const TITLES: Record<string, string> = { [USER]: "You", [LEAD]: "Lead", [ALL]: "All", [BOARD]: "Board", [ORCHESTRATOR]: "Orchestrator" };
export const personName = (name: string) => Object.hasOwn(TITLES, name) ? TITLES[name]! : name;
/** "ada, bo and 48 more": a list of names that stays on one line with tens of members. */
export function nameList(names: string[], shown = 3): string {
  const labels = names.map(personName);
  return labels.length <= shown + 1 ? labels.join(", ") : `${labels.slice(0, shown).join(", ")} and ${labels.length - shown} more`;
}
function clock(at: number): string {
  const date = new Date(at);
  const time = date.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return date.toDateString() === new Date().toDateString() ? time : `${date.toLocaleDateString([], { month: "short", day: "numeric" })}, ${time}`;
}

const Message = memo(function Message({ message, quote, onReply }: {
  message: TeamMessageView; quote: string | null; onReply: ((message: TeamMessageView) => void) | null;
}) {
  const [open, setOpen] = useState(false);
  const long = message.text.length > LONG_TEXT || message.text.split("\n").length > LONG_LINES;
  return (
    <li data-message={message.id} className={cn("border-b border-border/60 px-3 py-2.5", message.from === USER && "bg-muted/30")}>
      <div className="flex min-w-0 items-baseline gap-1.5 text-xs text-muted-foreground">
        <span className="max-w-[45%] shrink-0 truncate font-semibold text-foreground">{personName(message.from)}</span>
        <span className="min-w-0 flex-1 truncate" title={message.to.map(personName).join(", ")}>to {nameList(message.to)}</span>
        <time dateTime={new Date(message.at).toISOString()} className="shrink-0 tabular-nums">{clock(message.at)}</time>
      </div>
      {message.replyTo ? <p className="mt-1 truncate border-l-2 border-border pl-2 text-xs text-muted-foreground">{quote ?? `Reply to message ${message.replyTo}`}</p> : null}
      <div className={cn("mt-1 min-w-0 break-words text-sm", long && !open && "max-h-64 overflow-hidden")}>
        <Markdown content={message.text} />
      </div>
      <div className="flex min-h-7 flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
        {onReply ? <button type="button" className="-ml-1 min-h-7 rounded px-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          aria-label={`Reply to ${personName(message.from)}, message ${message.id}`} onClick={() => onReply(message)}>Reply</button> : null}
        {long ? <button type="button" aria-expanded={open} className="min-h-7 rounded px-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          onClick={() => setOpen(!open)}>{open ? "Show less" : "Show all"}</button> : null}
        {message.waitingFor.length ? <span title={message.waitingFor.join(", ")}>waiting for {nameList(message.waitingFor)}</span> : null}
        {message.failedFor.length ? <span title={message.failedFor.join(", ")} className="text-destructive">failed for {nameList(message.failedFor)}</span> : null}
      </div>
    </li>
  );
}, (before, after) => before.message.id === after.message.id && before.quote === after.quote && before.onReply === after.onReply
  && before.message.waitingFor.join() === after.message.waitingFor.join() && before.message.failedFor.join() === after.message.failedFor.join());

/** The messages. It follows the end only while the reader is there; otherwise the text the reader sees stays in place. */
export function MessageList({ messages, hasOlder, shown, jump, onOlder, onReply, empty }: {
  messages: TeamMessageView[]; hasOlder: boolean; shown: boolean;
  /** A new value moves the reader to the end. */
  jump: number;
  onOlder(): Promise<void>; onReply: ((message: TeamMessageView) => void) | null; empty: string;
}) {
  const box = useRef<HTMLDivElement>(null);
  const place = useRef<{ atEnd: boolean; id: string | null; offset: number }>({ atEnd: true, id: null, offset: 0 });
  const [older, setOlder] = useState<"idle" | "loading" | string>("idle");
  const last = messages.at(-1)?.id ?? 0;
  const [seen, setSeen] = useState(last);
  const jumped = useRef(jump);

  function remember() {
    const element = box.current;
    if (!element || !shown) return;
    const top = element.getBoundingClientRect().top;
    const first = Array.from(element.querySelectorAll<HTMLElement>("[data-message]")).find(row => row.getBoundingClientRect().bottom > top);
    place.current = {
      atEnd: element.scrollHeight - element.scrollTop - element.clientHeight < NEAR_END,
      id: first?.dataset.message ?? null, offset: first ? first.getBoundingClientRect().top - top : 0,
    };
    if (place.current.atEnd) setSeen(last);
  }
  const restore = useCallback(() => {
    const element = box.current;
    if (!element) return;
    if (place.current.atEnd) { element.scrollTop = element.scrollHeight; return; }
    const row = element.querySelector<HTMLElement>(`[data-message="${place.current.id}"]`);
    if (row) element.scrollTop += row.getBoundingClientRect().top - element.getBoundingClientRect().top - place.current.offset;
  }, []);

  useLayoutEffect(() => {
    if (jumped.current !== jump) { jumped.current = jump; place.current.atEnd = true; }
    if (!shown) return;
    restore();
    if (place.current.atEnd) setSeen(last);
  }, [messages, last, shown, jump, restore]);
  // The phone keyboard and the growing composer make this box smaller.
  useLayoutEffect(() => {
    if (!box.current || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(restore);
    observer.observe(box.current);
    return () => observer.disconnect();
  }, [restore]);

  const quotes = useMemo(() => new Map(messages.map(message => [message.id, `${personName(message.from)}: ${message.text.slice(0, 160).replace(/\s+/g, " ")}`])), [messages]);
  const unseen = messages.filter(message => message.id > seen && message.from !== USER).length;

  async function loadOlder() {
    remember();
    place.current.atEnd = false;
    setOlder("loading");
    try { await onOlder(); setOlder("idle"); }
    catch (error) { setOlder(`Could not load older messages: ${errorText(error)}`); }
  }

  return (
    <div className="relative min-h-0 flex-1">
      <div ref={box} onScroll={remember} data-testid="team-messages" tabIndex={0} role="log" aria-label="Team messages"
        className="h-full overflow-y-auto overscroll-contain [overflow-anchor:none] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring">
        {hasOlder ? <div className="p-2 text-center">
          <Button variant="ghost" size="sm" disabled={older === "loading"} onClick={() => void loadOlder()}>{older === "loading" ? "Loading…" : "Load older messages"}</Button>
          {older !== "idle" && older !== "loading" ? <p role="alert" className="text-xs text-destructive">{older}</p> : null}
        </div> : null}
        {messages.length ? <ol>{messages.map(message => <Message key={message.id} message={message} onReply={onReply}
          quote={message.replyTo ? quotes.get(message.replyTo) ?? null : null} />)}</ol>
          : <p className="p-6 text-center text-sm text-muted-foreground">{empty}</p>}
      </div>
      {unseen ? <Button size="sm" className="absolute bottom-2 left-1/2 -translate-x-1/2 rounded-full shadow-md" onClick={() => { place.current.atEnd = true; restore(); setSeen(last); }}>
        {unseen} new {unseen === 1 ? "message" : "messages"}<Icon name="ChevronDown" aria-hidden="true" />
      </Button> : null}
    </div>
  );
}

type Recipient = { name: string; detail: string };
export function recipientsOf(members: TeamMemberView[]): Recipient[] {
  const active = members.filter(member => member.status !== "left");
  const groups = new Map<string, number>();
  for (const group of active.flatMap(member => member.groups)) groups.set(group, (groups.get(group) ?? 0) + 1);
  return [
    { name: LEAD, detail: "Leads this step" },
    { name: ALL, detail: `Everyone, ${active.length}` },
    ...[...groups].sort(([a], [b]) => a.localeCompare(b)).map(([name, size]) => ({ name, detail: `Group of ${size}` })),
    ...active.filter(member => !member.isLead).map(member => ({ name: member.name, detail: member.responsibility })),
  ];
}

function RecipientPicker({ options, to, disabled, onChange }: { options: Recipient[]; to: string[]; disabled: boolean; onChange(to: string[]): void }) {
  const id = useId();
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const words = query.trim().toLowerCase();
  const found = options.filter(option => !to.includes(option.name) && (!words || option.name.includes(words) || option.detail.toLowerCase().includes(words)))
    .sort((a, b) => Number(b.name.startsWith(words)) - Number(a.name.startsWith(words)));
  const index = Math.min(active, found.length - 1);
  function add(name: string) {
    // "All" already reaches everyone, so it stands alone.
    onChange(name === ALL ? [ALL] : [...to.filter(item => item !== ALL), name]);
    setQuery(""); setActive(0); setOpen(false);
  }
  return (
    <div className="relative" onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) { setOpen(false); setQuery(""); } }}>
      <div className="flex max-h-24 flex-wrap items-center gap-1 overflow-y-auto">
        <span className="text-xs text-muted-foreground">To</span>
        {to.map(name => (
          <button key={name} type="button" disabled={disabled} aria-label={`Do not send to ${personName(name)}`} onClick={() => onChange(to.filter(item => item !== name))}
            className="inline-flex min-h-7 max-w-full items-center gap-1 rounded-md bg-secondary px-2 text-xs text-secondary-foreground hover:bg-secondary/80 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring">
            <span className="truncate">{personName(name)}</span><Icon name="X" className="size-3 shrink-0 text-muted-foreground" aria-hidden="true" />
          </button>
        ))}
        <input role="combobox" aria-label="Add a recipient" aria-expanded={open} aria-controls={id} aria-autocomplete="list" autoComplete="off" disabled={disabled}
          aria-activedescendant={open && found[index] ? `${id}-${found[index].name}` : undefined}
          placeholder={to.length ? "Add…" : "Member, group or all"} value={query}
          className={cn("h-7 min-w-16 flex-1 bg-transparent px-1 placeholder:text-muted-foreground focus:outline-none", COARSE_POINTER_TEXT_BASE_CLASS)}
          onFocus={() => setOpen(true)} onClick={() => setOpen(true)}
          onChange={event => { setQuery(event.target.value); setActive(0); setOpen(true); }}
          onKeyDown={event => {
            if (event.nativeEvent.isComposing) return;
            if (event.key === "ArrowDown" || event.key === "ArrowUp") {
              event.preventDefault(); setOpen(true);
              setActive(Math.max(0, Math.min(found.length - 1, index + (event.key === "ArrowDown" ? 1 : -1))));
            } else if (event.key === "Enter") {
              event.preventDefault();
              if (open && found[index]) add(found[index].name);
            } else if (event.key === "Escape" && open) { event.stopPropagation(); setOpen(false); }
            else if (event.key === "Backspace" && !query && to.length) onChange(to.slice(0, -1));
          }} />
      </div>
      {open ? <ul id={id} role="listbox" aria-label="Recipients" className="absolute inset-x-0 bottom-full z-10 mb-1 max-h-56 overflow-y-auto rounded-md border border-border bg-popover p-1 shadow-lg">
        {found.map((option, position) => (
          <li key={option.name} id={`${id}-${option.name}`} role="option" aria-selected={position === index}
            ref={position === index ? element => element?.scrollIntoView?.({ block: "nearest" }) : undefined}
            onMouseDown={event => event.preventDefault()} onClick={() => add(option.name)}
            className={cn("flex min-h-9 cursor-pointer items-center gap-2 rounded px-2 text-sm hover:bg-state-hover", position === index && "bg-state-active")}>
            <span className="shrink-0">{personName(option.name)}</span><span className="min-w-0 truncate text-xs text-muted-foreground">{option.detail}</span>
          </li>
        ))}
        {found.length ? null : <li className="px-2 py-1.5 text-xs text-muted-foreground">No member or group has this name.</li>}
      </ul> : null}
    </div>
  );
}

export type Draft = { text: string; to: string[]; replyTo: { id: number; from: string } | null };
const newDraft: Draft = { text: "", to: [LEAD], replyTo: null };
// A closed tab keeps the text the user has not sent.
const drafts = new Map<string, Draft>();

export function useDraft(environmentId: string) {
  const [draft, setState] = useState(() => drafts.get(environmentId) ?? newDraft);
  const change = useCallback((part: Partial<Draft>) => {
    const next = { ...(drafts.get(environmentId) ?? newDraft), ...part };
    drafts.set(environmentId, next);
    setState(next);
  }, [environmentId]);
  return [draft, change] as const;
}

export function Composer({ draft, change, options, inputRef, onSend }: {
  draft: Draft; change(part: Partial<Draft>): void; options: Recipient[]; inputRef: React.RefObject<HTMLTextAreaElement | null>; onSend(message: NewMessage): Promise<void>;
}) {
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const busy = useRef(false);
  const ready = draft.text.trim() !== "" && draft.to.length > 0;
  async function send() {
    if (busy.current || !ready) return;
    busy.current = true; setSending(true); setError(null);
    try {
      await onSend({ to: draft.to, text: draft.text, ...(draft.replyTo ? { replyTo: draft.replyTo.id } : {}) });
      change({ text: "", replyTo: null });
    } catch (failure) { setError(`Not sent: ${errorText(failure)}`); }
    finally { busy.current = false; setSending(false); }
  }
  return (
    <form className="space-y-1.5 border-t border-border p-2.5" onSubmit={event => { event.preventDefault(); void send(); }}>
      {draft.replyTo ? <div className="flex items-center gap-2 text-xs text-muted-foreground">
        <span className="min-w-0 flex-1 truncate">Reply to {personName(draft.replyTo.from)}, message {draft.replyTo.id}</span>
        <button type="button" className="min-h-7 rounded px-1 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring" disabled={sending} onClick={() => change({ replyTo: null })}>Cancel reply</button>
      </div> : null}
      <RecipientPicker options={options} to={draft.to} disabled={sending} onChange={to => change({ to })} />
      <div className="flex items-end gap-2">
        <textarea ref={inputRef} aria-label="Message to the team" rows={2} value={draft.text} readOnly={sending} placeholder="Write to the team"
          className={cn("max-h-40 min-h-16 min-w-0 flex-1 resize-none rounded-md border border-input bg-transparent px-3 py-2 [field-sizing:content] placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", COARSE_POINTER_TEXT_BASE_CLASS)}
          onChange={event => change({ text: event.target.value })}
          onKeyDown={event => {
            // A phone keyboard has no Shift+Enter, so Enter makes a new line there.
            const phone = window.matchMedia?.("(pointer: coarse)").matches;
            if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && (!phone || event.metaKey || event.ctrlKey)) { event.preventDefault(); void send(); }
          }} />
        <Button type="submit" disabled={!ready || sending}>{sending ? "Sending…" : "Send"}</Button>
      </div>
      {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
    </form>
  );
}
