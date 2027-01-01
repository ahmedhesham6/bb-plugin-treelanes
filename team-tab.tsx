import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker,
  useRealtime,
  useRealtimeConnectionState,
  useRpc,
  type ExperimentalProviderModelPickerValue,
  type ExperimentalThreadTabProps,
  useBbNavigate,
} from "@get-bb/plugin-sdk/app";
import type { rpcContract } from "./server";
import { BOARD, LEAD, newMemberSchema, USER, type TeamMemberView, type TeamMessageView, type TeamTaskAction, type TeamTaskView, type TeamView } from "./team-contract";
import { Composer, errorText, MemberOrder, MessageList, PersonMark, personName, recipientsOf, useDraft } from "./team-talk";
import { stageLabel, type StageId } from "./workflow";
import { Button } from "./components/ui/button";
import { COARSE_POINTER_TEXT_BASE_CLASS } from "./components/ui/coarse-pointer-sizing";
import { Icon } from "./components/ui/icon";
import { Input } from "./components/ui/input";
import { Select } from "./components/ui/select";
import { cn } from "./lib/utils";
import { PLUGIN_ID } from "./plugin-id";
import { ProviderGlyph } from "./sidebar/ProviderGlyph";
import { StateIcon, stateClass, type WorkState } from "./status-mark";

type Rpc = ReturnType<typeof useRpc<typeof rpcContract>>;
type Scope = { teamId?: number; with?: string };
type Section = "talk" | "members" | "tasks";

export const fieldClass = cn("w-full min-w-0 rounded-md border border-input bg-transparent px-2 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50", COARSE_POINTER_TEXT_BASE_CLASS);
const rowClass = "flex min-h-11 w-full min-w-0 flex-1 items-start gap-2.5 px-3 py-2 text-left hover:bg-state-hover focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-ring";
export const hintClass = "p-6 text-center text-sm text-muted-foreground";

/** Put a new read after the messages the reader already has. A different team replaces them. */
function join(old: TeamView | null, next: TeamView): TeamView {
  if (!old || old.team?.id !== next.team?.id) return next;
  const first = next.messages[0]?.id ?? Infinity;
  const kept = old.messages.filter(message => message.id < first);
  return kept.length ? { ...next, messages: [...kept, ...next.messages], hasOlder: old.hasOlder } : next;
}

/** Read the newest messages and go back until they meet the loaded ones and cover each message that still waits for a member. */
async function readNew(read: (page?: { teamId: number; beforeMessage: number }) => Promise<TeamView>, old: TeamView | null): Promise<TeamView> {
  let next = await read();
  if (!old || !next.team || old.team?.id !== next.team.id || !old.messages.length) return next;
  const meet = old.messages.find(message => message.waitingFor.length)?.id ?? old.messages.at(-1)!.id;
  while (next.hasOlder && next.messages.length && next.messages[0]!.id > meet) {
    const page = await read({ teamId: next.team!.id, beforeMessage: next.messages[0]!.id });
    if (!page.messages.length) break;
    next = { ...next, messages: [...page.messages, ...next.messages], hasOlder: page.hasOlder };
  }
  return next;
}

function useTeam(environmentId: string, scope: Scope) {
  const rpc = useRpc<typeof rpcContract>();
  const connection = useRealtimeConnectionState();
  const [loaded, setLoaded] = useState<{ scope: Scope; view: TeamView } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reader = useRef({ refresh: async () => {}, older: async () => {} });

  useEffect(() => {
    let stopped = false, busy = false, again = false;
    let current: TeamView | null = null;
    const read = (page?: { teamId: number; beforeMessage: number }) => rpc.call("getTeam", { environmentId, ...scope, ...page });
    const show = (view: TeamView) => { current = view; setLoaded({ scope, view }); };
    async function refresh() {
      // Many signals during one read need only one more read.
      if (busy) { again = true; return; }
      busy = true;
      try {
        do {
          again = false;
          const next = await readNew(read, current);
          if (stopped) return;
          show(join(current, next)); setError(null);
        } while (again);
      } catch (failure) { if (!stopped) setError(errorText(failure)); }
      finally { busy = false; }
    }
    async function older() {
      const from = current;
      if (!from?.team || !from.messages.length) return;
      const page = await read({ teamId: from.team.id, beforeMessage: from.messages[0]!.id });
      if (stopped || current?.team?.id !== from.team.id) return;
      const first = current.messages[0]?.id ?? Infinity;
      show({ ...current, messages: [...page.messages.filter(message => message.id < first), ...current.messages], hasOlder: page.hasOlder });
    }
    reader.current = { refresh, older };
    void refresh();
    return () => { stopped = true; };
  }, [environmentId, rpc, scope]);

  useRealtime("team-changed", payload => {
    if ((payload as { environmentId?: string } | null)?.environmentId === environmentId) void reader.current.refresh();
  });
  const connected = useRef(false);
  useEffect(() => {
    if (connection !== "connected") return;
    if (connected.current) void reader.current.refresh();
    connected.current = true;
  }, [connection]);

  return {
    rpc, error, view: loaded?.view ?? null, current: loaded?.scope === scope,
    refresh: useCallback(() => reader.current.refresh(), []), older: useCallback(() => reader.current.older(), []),
  };
}

/** One user action at a time, with its error. It returns true when the action was accepted. */
export function useAction() {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const running = useRef(false);
  async function run(action: () => Promise<unknown>) {
    if (running.current) return false;
    running.current = true; setBusy(true); setError(null);
    try { await action(); return true; }
    catch (failure) { setError(errorText(failure)); return false; }
    finally { running.current = false; setBusy(false); }
  }
  return { busy, error, run };
}
export const Failure = ({ error }: { error: string | null }) => error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null;

export function ConfirmButton({ label, question, note, yes, busy, onConfirm }: { label: string; question: string; note?: string; yes: string; busy: boolean; onConfirm(): void }) {
  const [asked, setAsked] = useState(false);
  if (!asked) return <Button variant="outline" size="sm" disabled={busy} onClick={() => setAsked(true)}>{label}</Button>;
  return <span className="inline-flex flex-wrap items-center gap-2 text-xs">{question}
    <Button autoFocus variant="destructive" size="sm" disabled={busy} onClick={() => { setAsked(false); onConfirm(); }}>{yes}</Button>
    <Button variant="ghost" size="sm" onClick={() => setAsked(false)}>Keep</Button>
    {note ? <span className="basis-full text-muted-foreground">{note}</span> : null}
  </span>;
}

function FoldButton({ open, onToggle, children }: { open: boolean; onToggle(): void; children: ReactNode }) {
  return <Button variant="ghost" size="sm" className="m-1 gap-1.5 px-2 text-muted-foreground max-md:pointer-coarse:h-10" aria-expanded={open} onClick={onToggle}>
    <Icon name={open ? "ChevronDown" : "ChevronRight"} aria-hidden="true" />{children}
  </Button>;
}

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return <label className="block space-y-1"><span className="text-xs font-medium text-foreground">{label}</span>{children}</label>;
}

const STATUS: Record<TeamMemberView["status"], { rank: number; label: string; state: WorkState }> = {
  "waiting-for-input": { rank: 0, label: "Waiting for you", state: "input" },
  working: { rank: 1, label: "Working", state: "working" },
  starting: { rank: 2, label: "Starting", state: "starting" },
  failed: { rank: 3, label: "Failed", state: "failed" },
  idle: { rank: 4, label: "Idle", state: "idle" },
  left: { rank: 5, label: "Left", state: "idle" },
};
const isWorking = (member: TeamMemberView) => ["working", "starting", "waiting-for-input"].includes(member.status);

function MemberRow({ member, status, editable, rpc, environmentId, refresh, onWrite, onRead, onOpenThread }: {
  member: TeamMemberView; status: string; editable: boolean; rpc: Rpc; environmentId: string; refresh(): Promise<void>;
  onWrite(name: string): void; onRead(name: string): void; onOpenThread(threadId: string): void;
}) {
  const [open, setOpen] = useState(false);
  const remove = useAction();
  return (
    <li className="border-b border-border/60">
      <div className="flex items-start">
        <button type="button" aria-expanded={open} className={rowClass} onClick={() => setOpen(!open)}>
          <PersonMark name={member.isLead ? LEAD : member.name} className="mt-0.5" />
          <span className="min-w-0 flex-1">
            <span className="flex items-center gap-2">
              <span className="truncate text-sm font-medium text-foreground">{personName(member.name)}</span>
              {status ? <span className={cn("ml-auto inline-flex shrink-0 items-center gap-1 text-xs", stateClass(STATUS[member.status].state), STATUS[member.status].state !== "idle" && "font-medium")}>
                {STATUS[member.status].state === "idle" ? null : <StateIcon state={STATUS[member.status].state} className="size-3.5" />}{status}
              </span> : null}
            </span>
            <span className="flex min-w-0 items-center gap-1 text-xs leading-5 text-muted-foreground">
              {member.providerId ? <ProviderGlyph providerId={member.providerId} leading /> : null}
              {member.model ?? member.providerId ? <span className="max-w-[45%] shrink-0 truncate">{member.model ?? member.providerId}</span> : null}
              {open ? null : <span className="min-w-0 truncate">{member.model ?? member.providerId ? "· " : ""}{member.responsibility}</span>}
            </span>
          </span>
        </button>
        {member.threadId ? <Button variant="ghost" className="size-11 shrink-0 p-0 text-muted-foreground hover:text-foreground" aria-label={`Open the thread of ${personName(member.name)}`} onClick={() => onOpenThread(member.threadId!)}>
          <Icon name="ArrowUpRight" aria-hidden="true" />
        </Button> : null}
      </div>
      {open ? <div className="space-y-2 pb-3 pl-[3.125rem] pr-3 text-xs leading-5 text-muted-foreground">
        <p className="whitespace-pre-wrap break-words text-foreground">{member.responsibility}</p>
        {member.groups.length ? <p>Groups: {member.groups.join(", ")}</p> : null}
        {member.error ? <p className={cn("break-words", stateClass("failed"))}>{member.error}</p> : null}
        <div className="flex flex-wrap items-center gap-2">
          {editable && member.status !== "left" ? <Button variant="outline" size="sm" onClick={() => onWrite(member.name)}>Write</Button> : null}
          <Button variant="outline" size="sm" onClick={() => onRead(member.name)}>Show messages</Button>
          {editable && !member.isLead && member.status !== "left" ? <ConfirmButton label="Remove" question={`Remove ${member.name}?`} note="The thread finishes its present turn and stays in the worktree. Its open tasks go back to the list." yes="Remove" busy={remove.busy}
            onConfirm={() => void remove.run(async () => { await rpc.call("removeTeamMember", { environmentId, name: member.name }); await refresh(); })} /> : null}
        </div>
        <Failure error={remove.error} />
      </div> : null}
    </li>
  );
}

function AddMember({ rpc, environmentId, leadThreadId, refresh, onClose }: {
  rpc: Rpc; environmentId: string; leadThreadId: string | null; refresh(): Promise<void>; onClose: (() => void) | null;
}) {
  const [name, setName] = useState("");
  const [responsibility, setResponsibility] = useState("");
  const [groups, setGroups] = useState("");
  const [model, setModel] = useState<ExperimentalProviderModelPickerValue | null>(null);
  const [added, setAdded] = useState<string | null>(null);
  const first = useRef<HTMLInputElement>(null);
  const add = useAction();
  const defaults = useAction();

  async function submit(event: FormEvent) {
    event.preventDefault(); setAdded(null);
    const accepted = await add.run(async () => {
      const groupNames = groups.split(/[\s,]+/).filter(Boolean);
      const member = newMemberSchema.safeParse({ name, responsibility, ...(groupNames.length ? { groups: groupNames } : {}),
        ...(model ? { providerId: model.providerId, model: model.model, reasoningLevel: model.reasoningLevel } : {}) });
      if (!member.success) throw new Error(member.error.issues[0]!.message);
      await rpc.call("addTeamMembers", { environmentId, members: [member.data] });
    });
    if (!accepted) return;
    setAdded(name); setName(""); setResponsibility(""); first.current?.focus();
    await refresh();
  }
  return (
    <form className="space-y-3 border-b border-border bg-muted/20 p-3" aria-label="Add a member" onSubmit={event => void submit(event)}>
      <Labeled label="Name"><Input ref={first} autoFocus value={name} autoCapitalize="none" spellCheck={false} placeholder="api-tests" className="h-9"
        onChange={event => setName(event.target.value.toLowerCase().replace(/\s/g, "-"))} /></Labeled>
      <Labeled label="Responsibility"><textarea rows={3} className={cn(fieldClass, "resize-y py-1.5")} value={responsibility} placeholder="What this member alone does"
        onChange={event => setResponsibility(event.target.value)} /></Labeled>
      <Labeled label="Groups (optional)"><Input value={groups} autoCapitalize="none" spellCheck={false} placeholder="review, tests" className="h-9" onChange={event => setGroups(event.target.value.toLowerCase())} /></Labeled>
      <div className="space-y-1">
        <span className="text-xs font-medium text-foreground">Model</span>
        <div className="flex min-h-9 flex-wrap items-center gap-2 text-sm text-muted-foreground">
          {model ? <>
            <ProviderModelPicker value={model} onChange={setModel} routing={{ kind: "environment", environmentId }} />
            <Button type="button" variant="ghost" size="sm" onClick={() => setModel(null)}>Use the lead's</Button>
          </> : <>
            Same as the lead
            {leadThreadId ? <Button type="button" variant="outline" size="sm" disabled={defaults.busy} onClick={() => void defaults.run(async () => {
              const { providerId, model, reasoningLevel } = await rpc.call("getComposerDefaults", { threadId: leadThreadId });
              if (!model || !reasoningLevel) throw new Error("The lead's model could not load.");
              setModel({ providerId, model, reasoningLevel });
            })}>Choose</Button> : null}
          </>}
        </div>
        <Failure error={defaults.error} />
      </div>
      <Failure error={add.error} />
      <div className="flex items-center gap-2">
        <Button type="submit" size="sm" disabled={add.busy || !name || !responsibility.trim()}>{add.busy ? "Adding…" : "Add member"}</Button>
        {onClose ? <Button type="button" variant="ghost" size="sm" onClick={onClose}>Close</Button> : null}
        {added ? <span role="status" className="text-xs text-muted-foreground">Added {added}.</span> : null}
      </div>
    </form>
  );
}

/** A shorter list needs no search. */
const SEARCH_FROM = 6;

function Members({ view, leadStatus, adding, setAdding, canAdd, row }: {
  view: TeamView; leadStatus: string | null; adding: ReactNode; setAdding(open: boolean): void; canAdd: boolean; row: (member: TeamMemberView, status: string) => ReactNode;
}) {
  const [search, setSearch] = useState("");
  const [showLeft, setShowLeft] = useState(false);
  const words = search.trim().toLowerCase();
  const found = view.members.filter(member => !words || [member.name, member.responsibility, member.model ?? "", ...member.groups].some(text => text.toLowerCase().includes(words)))
    .sort((a, b) => STATUS[a.status].rank - STATUS[b.status].rank || Number(b.isLead) - Number(a.isLead) || a.name.localeCompare(b.name));
  const here = found.filter(member => member.status !== "left");
  const left = found.filter(member => member.status === "left");
  const canSearch = view.members.length > SEARCH_FROM;
  const draw = (member: TeamMemberView) => row(member, member.isLead && leadStatus !== null ? leadStatus : STATUS[member.status].label);
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {canSearch || canAdd && !adding ? <div className="flex items-center justify-end gap-2 border-b border-border px-3 py-2">
        {canSearch ? <span className="relative min-w-0 flex-1">
          <Icon name="Search" className="pointer-events-none absolute left-2.5 top-1/2 size-3.5 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
          <Input aria-label="Search members" placeholder="Name, group or responsibility" value={search} onChange={event => setSearch(event.target.value)} className="h-8 pl-8 max-md:pointer-coarse:h-10" />
        </span> : null}
        {canAdd && !adding ? <Button variant="outline" size="sm" className="max-md:pointer-coarse:h-10" onClick={() => setAdding(true)}><Icon name="Plus" aria-hidden="true" />Add</Button> : null}
      </div> : null}
      <div className="min-h-0 flex-1 overflow-y-auto">
        {adding}
        <ul aria-label="Members">{here.map(draw)}</ul>
        {found.length ? null : <p className={hintClass}>No member matches.</p>}
        {left.length ? <FoldButton open={showLeft} onToggle={() => setShowLeft(!showLeft)}>{left.length} left the team</FoldButton> : null}
        {showLeft && left.length ? <ul aria-label="Members who left">{left.map(draw)}</ul> : null}
      </div>
    </div>
  );
}

const TASK_STATUS: Record<TeamTaskView["status"], { rank: number; label: string; icon: ReactNode }> = {
  claimed: { rank: 0, label: "In progress", icon: <StateIcon state="working" /> },
  open: { rank: 1, label: "Ready", icon: <Icon name={`${PLUGIN_ID}/circle-dashed`} className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> },
  waiting: { rank: 2, label: "Waiting", icon: <Icon name="Clock" className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> },
  done: { rank: 3, label: "Done", icon: <StateIcon state="done" /> },
  cancelled: { rank: 3, label: "Cancelled", icon: <Icon name="CircleX" className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" /> },
};
const hasEnded = (task: TeamTaskView) => task.status === "done" || task.status === "cancelled";

function AssigneeOptions({ members }: { members: TeamMemberView[] }) {
  return [USER, ...members.filter(member => member.status !== "left").map(member => member.name)].map(name => <option key={name} value={name}>{personName(name)}</option>);
}

function TaskRow({ task, tasks, members, editable, change }: {
  task: TeamTaskView; tasks: TeamTaskView[]; members: TeamMemberView[]; editable: boolean; change(change: TeamTaskAction): Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [ending, setEnding] = useState(false);
  const [result, setResult] = useState("");
  const action = useAction();
  const blockers = task.needs.filter(id => { const needed = tasks.find(item => item.id === id); return !needed || !hasEnded(needed); });
  return (
    <li className="border-b border-border/60">
      <button type="button" aria-expanded={open} className={rowClass} onClick={() => setOpen(!open)}>
        <span className="mt-0.5 inline-flex">{TASK_STATUS[task.status].icon}</span>
        <span className="min-w-0 flex-1">
          <span className={cn("block text-sm text-foreground", !open && "line-clamp-2", hasEnded(task) && "text-muted-foreground")}><span className="tabular-nums text-muted-foreground">#{task.id}</span> {task.title}</span>
          <span className="block truncate text-xs leading-5 text-muted-foreground">
            {[TASK_STATUS[task.status].label, task.assignee ? personName(task.assignee) : hasEnded(task) ? "" : "No one yet",
              task.status === "waiting" && blockers.length ? `waits for ${blockers.map(id => `#${id}`).join(", ")}` : ""].filter(Boolean).join(" · ")}
          </span>
        </span>
      </button>
      {open ? <div className="space-y-2 pb-3 pl-[2.375rem] pr-3 text-xs leading-5 text-muted-foreground">
        {task.detail ? <p className="whitespace-pre-wrap break-words text-foreground">{task.detail}</p> : null}
        {task.result ? <p className="whitespace-pre-wrap break-words text-foreground">Result: {task.result}</p> : null}
        <p>Made by {personName(task.createdBy)}{task.needs.length ? `. Needs ${task.needs.map(id => `#${id}`).join(", ")}` : ""}</p>
        {editable && !hasEnded(task) && ending ? <form className="space-y-2" onSubmit={event => {
          event.preventDefault();
          void action.run(() => change({ action: "done", id: task.id, ...(result.trim() ? { result } : {}) }));
        }}>
          <Labeled label="Result (optional)"><textarea autoFocus rows={2} maxLength={8000} className={cn(fieldClass, "resize-y py-1.5")} value={result} placeholder="Tasks that wait for this one get it" onChange={event => setResult(event.target.value)} /></Labeled>
          <div className="flex gap-2"><Button type="submit" size="sm" disabled={action.busy}>{action.busy ? "Saving…" : "Mark as done"}</Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => setEnding(false)}>Back</Button></div>
        </form> : null}
        {editable && !hasEnded(task) && !ending ? <div className="flex flex-wrap items-center gap-2">
          <Select aria-label={`Give task ${task.id} to`} className="max-w-48" disabled={action.busy} value={task.assignee ?? ""}
            onChange={event => { const to = event.target.value; if (to) void action.run(() => change({ action: "give", id: task.id, to })); }}>
            <option value="" disabled>Give to…</option>
            {task.assignee && task.assignee !== USER && !members.some(member => member.name === task.assignee && member.status !== "left") ? <option value={task.assignee}>{personName(task.assignee)}</option> : null}
            <AssigneeOptions members={members} />
          </Select>
          <Button variant="outline" size="sm" disabled={action.busy} onClick={() => setEnding(true)}>Done</Button>
          {task.assignee ? <Button variant="outline" size="sm" disabled={action.busy} onClick={() => void action.run(() => change({ action: "release", id: task.id }))}>Release</Button> : null}
          <ConfirmButton label="Cancel task" question={`Cancel task ${task.id}?`} yes="Cancel task" busy={action.busy} onConfirm={() => void action.run(() => change({ action: "cancel", id: task.id }))} />
        </div> : null}
        <Failure error={action.error} />
      </div> : null}
    </li>
  );
}

function Tasks({ view, editable, change }: { view: TeamView; editable: boolean; change: (change: TeamTaskAction) => Promise<void> }) {
  const [creating, setCreating] = useState(false);
  const [endedFold, setEndedFold] = useState<boolean | null>(null);
  const [title, setTitle] = useState("");
  const [detail, setDetail] = useState("");
  const [assignee, setAssignee] = useState("");
  const [needs, setNeeds] = useState<number[]>([]);
  const create = useAction();
  const open = view.tasks.filter(task => !hasEnded(task)).sort((a, b) => TASK_STATUS[a.status].rank - TASK_STATUS[b.status].rank || a.id - b.id);
  const ended = view.tasks.filter(hasEnded).sort((a, b) => b.updatedAt - a.updatedAt);
  const done = ended.filter(task => task.status === "done").length;
  const wanted = view.tasks.filter(task => task.status !== "cancelled").length;
  // With no open task, the ended ones are what there is to read.
  const showEnded = endedFold ?? !open.length;
  const draw = (task: TeamTaskView) => <TaskRow key={task.id} task={task} tasks={view.tasks} members={view.members} editable={editable} change={change} />;
  async function submit(event: FormEvent) {
    event.preventDefault();
    if (await create.run(() => change({ action: "create", title, ...(detail.trim() ? { detail } : {}), ...(assignee ? { for: assignee } : {}), ...(needs.length ? { needs } : {}) }))) {
      setTitle(""); setDetail(""); setAssignee(""); setNeeds([]); setCreating(false);
    }
  }
  return (
    <div className="min-h-0 flex-1 overflow-y-auto">
      {editable && creating ? <form aria-label="New task" className="space-y-3 border-b border-border bg-muted/20 p-3" onSubmit={event => void submit(event)}>
        <Labeled label="Task"><Input autoFocus className="h-9" maxLength={300} value={title} onChange={event => setTitle(event.target.value)} /></Labeled>
        <Labeled label="Detail (optional)"><textarea rows={3} className={cn(fieldClass, "resize-y py-1.5")} value={detail} onChange={event => setDetail(event.target.value)} /></Labeled>
        <Labeled label="For"><Select className="h-9" value={assignee} onChange={event => setAssignee(event.target.value)}><option value="">Any member</option><AssigneeOptions members={view.members} /></Select></Labeled>
        {open.length ? <details><summary className="cursor-pointer text-xs font-medium text-foreground">Waits for{needs.length ? ` ${needs.map(id => `#${id}`).join(", ")}` : " no task"}</summary>
          <div className="mt-1 max-h-40 overflow-y-auto">{open.map(task => <label key={task.id} className="flex min-h-8 items-center gap-2 text-xs text-foreground">
            <input type="checkbox" checked={needs.includes(task.id)} onChange={() => setNeeds(needs.includes(task.id) ? needs.filter(id => id !== task.id) : [...needs, task.id])} /><span className="truncate">#{task.id} {task.title}</span>
          </label>)}</div></details> : null}
        <Failure error={create.error} />
        <div className="flex gap-2"><Button type="submit" size="sm" disabled={create.busy || !title.trim()}>{create.busy ? "Creating…" : "Create task"}</Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => setCreating(false)}>Close</Button></div>
      </form> : wanted || editable ? <div className="flex items-center gap-3 border-b border-border px-3 py-2">
        {wanted ? <span className="text-xs tabular-nums text-muted-foreground">{done} of {wanted} done</span> : null}
        {editable ? <Button variant="outline" size="sm" className="ml-auto max-md:pointer-coarse:h-10" onClick={() => setCreating(true)}><Icon name="Plus" aria-hidden="true" />New task</Button> : null}
      </div> : null}
      <ul aria-label="Shared tasks">{open.map(draw)}</ul>
      {view.tasks.length ? null : <p className={hintClass}>{editable ? "No shared tasks yet. Each member, the lead and you can add one." : "This team had no shared tasks."}</p>}
      {ended.length ? <FoldButton open={showEnded} onToggle={() => setEndedFold(!showEnded)}>{ended.length} ended</FoldButton> : null}
      {showEnded ? <ul aria-label="Ended tasks">{ended.map(draw)}</ul> : null}
    </div>
  );
}

/** The Team tab of one Worktree Card. threadId is a thread of the card; its model is the first choice for a new member when no lead is known. */
export function TeamTab({ environmentId, threadId, onOpenThread }: { environmentId: string; threadId: string | null; onOpenThread(threadId: string): void }) {
  const [scope, setScope] = useState<Scope>({});
  const { rpc, view, current, error, refresh, older } = useTeam(environmentId, scope);
  const [section, setSection] = useState<Section>("talk");
  const [adding, setAdding] = useState(false);
  const [jump, setJump] = useState(0);
  const [draft, change] = useDraft(environmentId);
  const input = useRef<HTMLTextAreaElement>(null);
  const order = view?.members.map(member => member.name).join(" ") ?? "";
  const memberOrder = useMemo(() => order.split(" ").filter(name => name !== LEAD), [order]);
  const options = useMemo(() => recipientsOf(view?.members ?? []), [view?.members]);

  const write = useCallback((part: Parameters<typeof change>[0]) => {
    change(part); setSection("talk");
    requestAnimationFrame(() => input.current?.focus());
  }, [change]);
  const reply = useCallback((message: TeamMessageView) => {
    const from = message.from === USER ? message.to : [message.from === BOARD ? LEAD : message.from];
    write({ to: from, replyTo: { id: message.id, from: message.from } });
  }, [write]);

  if (!view) return error
    ? <div className={hintClass}><p role="alert" className="text-destructive">{error}</p><Button variant="outline" size="sm" className="mt-3" onClick={() => void refresh()}>Try again</Button></div>
    : <p role="status" className={hintClass}>Loading the team…</p>;

  const lead = view.members.find(member => member.isLead);
  // The card counts the members without the lead, so this tab does too.
  const members = view.members.filter(member => !member.isLead && member.status !== "left");
  const working = members.filter(isWorking).length;
  const waitingForTeam = lead?.status === "idle" && working > 0;
  const editable = view.team?.current === true;
  const canAdd = view.canStart && scope.teamId === undefined;
  const openTasks = view.tasks.filter(task => !hasEnded(task)).length;
  const addMember = (onClose: (() => void) | null) => <AddMember rpc={rpc} environmentId={environmentId} leadThreadId={lead?.threadId ?? threadId} refresh={refresh} onClose={onClose} />;
  const { earlier } = view;
  // A member who left is no longer in the list, but the reader may want their messages.
  const names = [...new Set([...view.members.map(member => member.name), ...view.messages.map(message => message.from), ...(scope.with ? [scope.with] : [])])]
    .filter(name => ![LEAD, USER, BOARD].includes(name)).sort();

  return (
    <MemberOrder.Provider value={memberOrder}>
    <section aria-label="Team" className="flex h-full min-h-0 flex-col bg-background text-foreground">
      {error ? <p role="alert" className="border-b border-destructive/30 px-3 py-2 text-xs text-destructive">{error}</p> : null}
      {view.team || earlier.length ? <header className="border-b border-border">
        <div className="flex min-h-11 min-w-0 flex-wrap items-center justify-between gap-x-3 gap-y-1 px-3 py-1.5">
          {earlier.length ? <Select aria-label="Team to show" className="-ml-2 min-w-0" selectClassName="border-transparent pl-2 font-medium [field-sizing:content]" value={view.team && !editable ? view.team.id : ""}
            onChange={event => { setScope(event.target.value ? { teamId: Number(event.target.value) } : {}); setAdding(false); }}>
            {editable || view.canStart ? <option value="">{editable ? `${view.team!.title} (this step)` : "This step"}</option> : null}
            {earlier.map(team => <option key={team.id} value={team.id}>{team.title} ({stageLabel(team.stage as StageId)})</option>)}
          </Select> : <p className="min-w-0 truncate text-sm font-medium">{view.team?.title}</p>}
          {view.team ? <p className="flex items-center gap-1.5 text-xs tabular-nums text-muted-foreground">
            {editable && working ? <StateIcon state="working" className="size-3.5" /> : null}
            {[editable ? `${working} of ${members.length} working` : "Ended, read only", editable && waitingForTeam ? "Waiting for team" : ""].filter(Boolean).join(" · ")}
          </p> : null}
        </div>
        {view.team ? <div className="flex items-end justify-between gap-2 px-3">
          <div role="group" aria-label="Team sections" className="flex gap-4">
            {([["talk", "Talk", null], ["members", "Members", members.length], ["tasks", "Tasks", openTasks]] as const).map(([id, label, count]) => (
              <button key={id} type="button" aria-pressed={section === id} onClick={() => setSection(id)}
                className={cn("-mb-px flex min-h-9 items-center gap-1 border-b-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:min-h-11",
                  section === id ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
                {label}{count ? <span className="text-xs tabular-nums text-muted-foreground">{count}</span> : null}
              </button>
            ))}
          </div>
          {section === "talk" ? <Select aria-label="Show" className="mb-0.5 -mr-2 min-w-0 max-md:pointer-coarse:mb-0" selectClassName="border-transparent text-muted-foreground [field-sizing:content]" value={scope.with ?? ""}
            onChange={event => setScope({ ...(scope.teamId === undefined ? {} : { teamId: scope.teamId }), ...(event.target.value ? { with: event.target.value } : {}) })}>
            <option value="">All messages</option>
            <option value={USER}>From or to you</option>
            <option value={LEAD}>From or to the lead</option>
            {names.map(name => <option key={name} value={name}>From or to {name}</option>)}
          </Select> : null}
        </div> : null}
      </header> : null}
      {editable && view.paused ? <p role="status" className="border-b border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground">This card is paused. Members get messages after you resume it.</p> : null}

      {!view.team ? <div className="min-h-0 flex-1 overflow-y-auto">
        <p className={hintClass}>{canAdd ? "This step has one worker. Add a member to start a team: its members work at the same time and write to each other." : "This card has no step that can take a team now."}</p>
        {canAdd ? addMember(null) : null}
      </div> : null}

      {view.team ? <div className={cn("min-h-0 flex-1 flex-col", section === "talk" ? "flex" : "hidden")}>
        {current ? <MessageList key={`${view.team.id}:${scope.with ?? ""}`} messages={view.messages} hasOlder={view.hasOlder} shown={section === "talk"} jump={jump} onOlder={older}
          onReply={editable ? reply : null} empty={scope.with ? "No messages from or to this member." : "No messages yet."} />
          : <p role="status" className={cn(hintClass, "flex-1")}>Loading messages…</p>}
        {editable ? <Composer draft={draft} change={change} options={options} inputRef={input} onSend={async message => {
          await rpc.call("sendTeamMessage", { environmentId, ...message });
          setJump(value => value + 1);
          // The user must see the message they sent.
          if (scope.with && scope.with !== USER && !message.to.includes(scope.with)) setScope({}); else void refresh();
        }} /> : null}
      </div> : null}
      {view.team && section === "members" ? <Members view={view} leadStatus={!editable ? "" : waitingForTeam ? "Waiting for team" : null} canAdd={canAdd} setAdding={setAdding} adding={adding && canAdd ? addMember(() => setAdding(false)) : null}
        row={(member, status) => <MemberRow key={member.name} member={member} status={status} editable={editable} rpc={rpc} environmentId={environmentId} refresh={refresh} onOpenThread={onOpenThread}
          onWrite={name => write({ to: [name], replyTo: null })} onRead={name => { setScope({ ...(scope.teamId === undefined ? {} : { teamId: scope.teamId }), with: name }); setSection("talk"); }} />} /> : null}
      {view.team && section === "tasks" ? <Tasks view={view} editable={editable} change={async item => { await rpc.call("changeTeamTask", { environmentId, change: item }); await refresh(); }} /> : null}
    </section>
    </MemberOrder.Provider>
  );
}

/** The same Team tab in the side panel of a thread. */
export function ThreadTeamTab({ threadId, environment }: ExperimentalThreadTabProps) {
  const navigate = useBbNavigate();
  return environment ? <TeamTab environmentId={environment.id} threadId={threadId} onOpenThread={id => navigate.toThread(id)} /> : <p className={hintClass}>This thread has no Git Worktree.</p>;
}
