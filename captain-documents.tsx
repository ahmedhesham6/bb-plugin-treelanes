import { useState } from "react";
import { Markdown, useRpc, type ExperimentalThreadTabProps } from "@get-bb/plugin-sdk/app";
import type { CaptainDocument, captainRpc, CaptainView, DocumentView } from "./captain-contract";
import { CaptainMark } from "./captain-mark";
import { Crumb, WithCaptain } from "./captain-pane";
import { Button } from "./components/ui/button";
import { cn } from "./lib/utils";
import { relativeTimeLabel } from "./sidebar/relative-time";
import { Failure, fieldClass, hintClass, useAction } from "./team-tab";

const PAGES: Record<CaptainDocument, { label: string; about: string; empty: string }> = {
  plan: { label: "Plan", about: "The Captain's own plan. It is here to read.", empty: "The Captain has written no plan yet." },
  rules: { label: "Captain rules", about: "Rules for the Captain, such as what needs your approval. Crew items do not read them.", empty: "No rules yet. Write them here, or tell the Captain." },
  crewRules: { label: "Crew rules", about: "Every Crew item reads these before it starts.", empty: "No rules yet. Write them here, or tell the Captain." },
};

type Draft = { text: string; revision: number };
/** Texts that the user has not saved, by Captain and page. A closed tab keeps them. A thread can become a new Captain, so its ID is no key. */
const drafts = new Map<string, Draft>();

function Text({ page, document, draft, setDraft, captainId, refresh }: {
  page: CaptainDocument; document: DocumentView; draft: Draft | null; setDraft(draft: Draft | null): void; captainId: number; refresh(): Promise<void>;
}) {
  const rpc = useRpc<typeof captainRpc>();
  const save = useAction();
  /** What the last save returned. It can be newer than the last read. */
  const [answer, setAnswer] = useState<DocumentView | null>(null);
  const latest = answer && answer.revision > document.revision ? answer : document;
  const { about, empty } = PAGES[page];
  const newer = draft !== null && latest.revision !== draft.revision;
  const write = (revision: number) => void save.run(async () => {
    if (!draft || page === "plan") return;
    const { saved, ...now } = await rpc.call("saveCaptainRules", { captainId, document: page, text: draft.text, revision });
    setAnswer(now);
    if (saved) setDraft(null);
    await refresh();
  });
  return (
    <div className="min-h-0 flex-1 overflow-y-auto p-4">
      <div className="mb-3 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
        <p className="min-w-48 flex-1">{about}{latest.updatedAt ? ` Changed ${relativeTimeLabel(latest.updatedAt, Math.max(Date.now(), latest.updatedAt))} ago.`.replace("now ago", "now") : ""}</p>
        {page !== "plan" && !draft ? <Button variant="outline" size="sm" className="max-md:pointer-coarse:h-10" onClick={() => setDraft({ text: latest.text, revision: latest.revision })}>Edit</Button> : null}
      </div>
      {draft ? <form className="space-y-2" onSubmit={event => { event.preventDefault(); write(draft.revision); }}>
        <textarea autoFocus aria-label={PAGES[page].label} maxLength={32_000} className={cn(fieldClass, "min-h-64 resize-y p-3 [field-sizing:content]")} value={draft.text} readOnly={save.busy} onChange={event => setDraft({ ...draft, text: event.target.value })} />
        <Failure error={save.error} />
        {newer ? <div role="status" className="space-y-2 rounded-lg border border-border bg-muted/30 p-3 text-xs">
          <p className="font-medium text-foreground">These rules changed while you wrote. Your text above is not saved. The newer text:</p>
          <div className="max-h-64 overflow-y-auto whitespace-pre-wrap break-words text-foreground">{latest.text || "(empty)"}</div>
          <div className="flex flex-wrap gap-2">
            <Button type="button" variant="outline" size="sm" disabled={save.busy} onClick={() => write(latest.revision)}>Save mine over it</Button>
            <Button type="button" variant="outline" size="sm" disabled={save.busy} onClick={() => setDraft({ text: latest.text, revision: latest.revision })}>Use the newer text</Button>
          </div>
        </div> : null}
        <div className="flex gap-2">
          <Button type="submit" size="sm" disabled={save.busy || newer || draft.text === latest.text}>{save.busy ? "Saving…" : "Save"}</Button>
          <Button type="button" variant="ghost" size="sm" disabled={save.busy} onClick={() => setDraft(null)}>Cancel</Button>
        </div>
      </form> : latest.text ? <div className="min-w-0 break-words text-sm [&>*>:last-child]:mb-0"><Markdown content={latest.text} /></div> : <p className={hintClass}>{empty}</p>}
    </div>
  );
}

function Documents({ captain, refresh }: { captain: CaptainView; refresh(): Promise<void> }) {
  const [page, setPage] = useState<CaptainDocument>("plan");
  const [, redraw] = useState(0);
  const key = (page: CaptainDocument) => `${captain.id} ${page}`;
  return <>
    <header className="border-b border-border px-3">
      <div className="flex min-h-11 items-center gap-2"><CaptainMark name={captain.name} color={captain.color} /><Crumb captain={captain} page="Plan and rules" /></div>
      <div role="group" aria-label="Pages" className="flex gap-4">{(Object.keys(PAGES) as CaptainDocument[]).map(name => (
        <button key={name} type="button" aria-pressed={page === name} aria-label={drafts.has(key(name)) ? `${PAGES[name].label}, not saved` : undefined} onClick={() => setPage(name)}
          className={cn("-mb-px flex min-h-9 items-center gap-1.5 border-b-2 text-sm transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:pointer-coarse:min-h-11",
            page === name ? "border-foreground font-medium text-foreground" : "border-transparent text-muted-foreground hover:text-foreground")}>
          {PAGES[name].label}{drafts.has(key(name)) ? <span aria-hidden="true" className="size-1.5 rounded-full bg-amber-600 dark:bg-amber-400" /> : null}
        </button>
      ))}</div>
    </header>
    <Text key={page} page={page} document={captain.documents[page]} draft={drafts.get(key(page)) ?? null} captainId={captain.id} refresh={refresh} setDraft={draft => {
      if (draft) drafts.set(key(page), draft); else drafts.delete(key(page));
      redraw(count => count + 1);
    }} />
  </>;
}

/** The fixed tab "Plan and rules". */
export function CaptainDocuments({ threadId }: ExperimentalThreadTabProps) {
  return <WithCaptain threadId={threadId}>{(captain, refresh) => <Documents key={captain.id} captain={captain} refresh={refresh} />}</WithCaptain>;
}
