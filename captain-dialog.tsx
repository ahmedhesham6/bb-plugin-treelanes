import { useEffect, useState, useSyncExternalStore, type FormEvent } from "react";
import {
  experimental_ProviderModelPicker as ProviderModelPicker, experimental_useSidebarThreads as useSidebarThreads, useBbNavigate, useRpc, useSdk,
  type ExperimentalProviderModelPickerValue, type PluginBrowserBbSdk,
} from "@get-bb/plugin-sdk/app";
import type { captainRpc } from "./captain-contract";
import { useCaptains } from "./captain-data";
import { Button } from "./components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "./components/ui/dialog";
import { Input } from "./components/ui/input";
import { Select } from "./components/ui/select";
import { cn } from "./lib/utils";
import type { REASONING_LEVELS } from "./step-execution";
import { Failure, fieldClass, Labeled, useAction } from "./team-tab";

type Ask = { kind: "new"; projectId: string | null } | { kind: "become"; threadId: string } | { kind: "end"; id: number; name: string };
let asked: Ask | null = null;
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
/** Thread menus, the board and bb's palette are in other React trees than the dialog. null closes it. */
export function openCaptainDialog(ask: Ask | null) { asked = ask; for (const listener of listeners) listener(); }

/** The project's own choice, else the first model that this bb can run. */
async function firstModel(sdk: PluginBrowserBbSdk, projectId: string): Promise<ExperimentalProviderModelPickerValue> {
  const last = await sdk.projects.defaultExecutionOptions({ projectId });
  if (last) return { providerId: last.providerId, model: last.model, reasoningLevel: last.reasoningLevel, serviceTier: last.serviceTier };
  // A harness is also "available" when its program is not on the machine. Then it has no models.
  for (const { id, available } of await sdk.providers.list()) {
    const models = available ? await sdk.providers.models({ providerId: id, projectId }).then(answer => answer.models, () => []) : [];
    const model = models.find(each => each.isDefault) ?? models[0];
    if (model) return { providerId: id, model: model.model, reasoningLevel: model.defaultReasoningEffort };
  }
  throw new Error("No harness can run now. Check the providers in bb's settings.");
}

/** One dialog for the whole app. It stays mounted, so a closed dialog keeps the text. */
export function CaptainDialog() {
  const ask = useSyncExternalStore(subscribe, () => asked);
  const rpc = useRpc<typeof captainRpc>();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const { refresh } = useCaptains();
  const { projects } = useSidebarThreads();
  const save = useAction();
  const load = useAction();
  const [name, setName] = useState("");
  const [purpose, setPurpose] = useState("");
  const [chosenProject, setProject] = useState<string | null>(null);
  const [choice, setChoice] = useState<{ projectId: string; model: ExperimentalProviderModelPickerValue } | null>(null);
  const asksProject = ask?.kind === "new" ? ask.projectId : null;
  useEffect(() => { setProject(asksProject); }, [asksProject]);
  const projectId = chosenProject ?? projects.find(each => !each.isPersonal)?.id ?? projects[0]?.id ?? "";
  // Another project can be on another machine, with other harnesses.
  const model = choice?.projectId === projectId ? choice.model : null;
  const close = () => openCaptainDialog(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!ask) return;
    const done = await save.run(async () => {
      if (ask.kind === "end") { await rpc.call("endCaptain", { captainId: ask.id }); return; }
      const named = { name: name.trim(), purpose: purpose.trim() };
      let threadId = ask.kind === "become" ? ask.threadId : "";
      if (ask.kind === "become") await rpc.call("turnIntoCaptain", { ...named, threadId });
      else ({ threadId } = await rpc.call("createCaptain", { ...named, projectId, ...(model ? { providerId: model.providerId, model: model.model, reasoningLevel: model.reasoningLevel as (typeof REASONING_LEVELS)[number], ...(model.serviceTier ? { serviceTier: model.serviceTier } : {}) } : {}) }));
      setName(""); setPurpose(""); setChoice(null);
      navigate.toThread(threadId);
    });
    if (done) { close(); void refresh(); }
  }

  const words = ask?.kind === "end"
    ? { title: `Turn ${ask.name} back into a thread?`, about: "The thread and its chat stay. Its Crew works on and returns to your list. Open requests close.", yes: "Turn back", busy: "Turning back…" }
    : ask?.kind === "become"
      ? { title: "Turn into a Captain", about: "The thread keeps its chat. From now on it starts and follows cards and threads for its purpose, and writes no code itself.", yes: "Turn into a Captain", busy: "Turning…" }
      : { title: "New Captain", about: "A long-lived thread with a purpose. It starts and follows cards and threads, and tells you only what needs you.", yes: "Create Captain", busy: "Creating…" };
  return (
    <Dialog open={ask !== null} onOpenChange={open => { if (!open) close(); }}>
      <DialogContent className="max-w-lg">
        <DialogHeader><DialogTitle>{words.title}</DialogTitle><DialogDescription>{words.about}</DialogDescription></DialogHeader>
        <form className="space-y-3" onSubmit={event => void submit(event)}>
          {ask?.kind === "end" ? null : <>
            <Labeled label="Name"><Input autoFocus value={name} maxLength={60} placeholder="For example, Platform" className="h-9" onChange={event => setName(event.target.value)} /></Labeled>
            <Labeled label="Purpose"><textarea rows={5} value={purpose} maxLength={4000} placeholder="The area it owns, what done means, and what it must ask you first" className={cn(fieldClass, "resize-y py-1.5")} onChange={event => setPurpose(event.target.value)} /></Labeled>
          </>}
          {ask?.kind === "new" ? <>
            <Labeled label="Project"><Select value={projectId} onChange={event => setProject(event.target.value)}>
              {projects.map(each => <option key={each.id} value={each.id}>{each.name}</option>)}
            </Select></Labeled>
            <div className="space-y-1">
              <span className="text-xs font-medium text-foreground">Harness and model</span>
              <div className="flex min-h-9 flex-wrap items-center gap-2 text-sm text-muted-foreground">
                {model ? <>
                  <ProviderModelPicker value={model} onChange={value => setChoice({ projectId, model: value })} />
                  <Button type="button" variant="ghost" size="sm" onClick={() => setChoice(null)}>Use the project's</Button>
                </> : <>
                  Same as the project
                  <Button type="button" variant="outline" size="sm" disabled={load.busy || !projectId} onClick={() => void load.run(async () => setChoice({ projectId, model: await firstModel(sdk, projectId) }))}>Choose</Button>
                </>}
              </div>
              <Failure error={load.error} />
            </div>
          </> : null}
          <Failure error={save.error} />
          <div className="flex justify-end gap-2">
            <Button type="button" variant="outline" onClick={close}>Cancel</Button>
            <Button type="submit" disabled={save.busy || load.busy || ask?.kind !== "end" && (!name.trim() || !purpose.trim() || ask?.kind === "new" && !projectId)}>{save.busy ? words.busy : words.yes}</Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
