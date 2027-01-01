import { useEffect, useState, type ReactNode } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import type { rpcContract, TaskMapResult } from "./server";
import { nextSwarmSlot, swarmList } from "./swarm-lists";
import type { Choice, Choices } from "./task-map";
import { stageLabel, type StageId } from "./workflow";
import { Button } from "./components/ui/button";
import { Icon } from "./components/ui/icon";
import { Select } from "./components/ui/select";
import { ProviderGlyph } from "./sidebar/ProviderGlyph";

const CHOOSES = "Orchestrator chooses";
const groupClass = "divide-y divide-border rounded-lg border border-border";

function ChoiceRow({ map, slot, title, detail, more, choice, open = CHOOSES, openHarness = open, effort = true, onChange, onRemove }: {
  map: TaskMapResult; slot: string; title: string; detail?: string;
  /** What the step checks and uses, for the user who asks. */
  more?: ReactNode;
  choice: Choice; open?: string; openHarness?: string; effort?: boolean;
  onChange(choice: Choice): void; onRemove?(): void;
}) {
  const models = choice.providerId ? map.models[choice.providerId] ?? [] : [];
  const model = models.find(candidate => candidate.model === choice.model);
  const problem = map.problems.find(item => item.slot === slot)?.message;
  // A saved value missing from the live catalog stays visible so the user sees what is wrong.
  const providers = map.providers.filter(provider => provider.available || provider.id === choice.providerId);
  const missingProvider = choice.providerId && !providers.some(provider => provider.id === choice.providerId);
  const missingModel = choice.model && !model;
  const efforts = model?.efforts ?? [];
  const missingEffort = choice.reasoningLevel && !efforts.includes(choice.reasoningLevel);
  return (
    <div className="px-3 py-2.5">
      <div className="grid gap-x-4 gap-y-2 md:grid-cols-[minmax(0,1fr)_minmax(0,1.6fr)] md:items-center">
        <div className="min-w-0">
          <div className="flex min-w-0 items-center gap-1.5 text-sm font-medium text-foreground">
            {choice.providerId ? <ProviderGlyph providerId={choice.providerId} leading /> : null}<span className="min-w-0">{title}</span>
          </div>
          {detail ? <div className="text-xs leading-5 text-muted-foreground">{detail}</div> : null}
        </div>
        {/* A select that cannot be used yet is not shown: the model needs a harness, the effort needs a model. */}
        <div className="flex min-w-0 flex-wrap items-center gap-2 sm:flex-nowrap">
          <Select aria-label={`${title} harness`} className="min-w-0 flex-[1_1_8rem]" selectClassName={choice.providerId ? undefined : "text-muted-foreground"} value={choice.providerId ?? ""}
            onChange={event => onChange(event.target.value ? { providerId: event.target.value } : {})}>
            <option value="">{openHarness}</option>
            {missingProvider ? <option value={choice.providerId}>{choice.providerId} (unavailable)</option> : null}
            {providers.map(provider => <option key={provider.id} value={provider.id}>{provider.name}{provider.available ? "" : " (unavailable)"}</option>)}
          </Select>
          {choice.providerId ? <Select aria-label={`${title} model`} className="min-w-0 flex-[1_1_8rem]" selectClassName={choice.model ? undefined : "text-muted-foreground"} value={choice.model ?? ""}
            onChange={event => onChange(event.target.value ? { providerId: choice.providerId, model: event.target.value } : { providerId: choice.providerId })}>
            <option value="">{open}</option>
            {missingModel ? <option value={choice.model}>{choice.model} (unavailable)</option> : null}
            {models.map(candidate => <option key={candidate.model} value={candidate.model}>{candidate.name}</option>)}
          </Select> : null}
          {effort && choice.model ? <Select aria-label={`${title} effort`} className="min-w-0 flex-[1_1_6rem]" selectClassName={choice.reasoningLevel ? undefined : "text-muted-foreground"} value={choice.reasoningLevel ?? ""}
            onChange={event => onChange(event.target.value ? { ...choice, reasoningLevel: event.target.value } : { providerId: choice.providerId, model: choice.model })}>
            <option value="">{open}</option>
            {missingEffort ? <option value={choice.reasoningLevel}>{choice.reasoningLevel} (unavailable)</option> : null}
            {efforts.map(level => <option key={level} value={level}>{level}</option>)}
          </Select> : null}
          {onRemove ? <Button variant="ghost" aria-label={`Remove ${title}`} className="size-8 shrink-0 p-0 text-muted-foreground hover:text-foreground max-md:pointer-coarse:size-10" onClick={onRemove}>
            <Icon name="X" aria-hidden="true" />
          </Button> : null}
        </div>
      </div>
      {problem ? <div role="alert" className="mt-1.5 text-xs font-medium text-destructive">Unavailable: {problem}</div> : null}
      {more}
    </div>
  );
}

const foldClass = "flex cursor-pointer list-none items-center gap-1.5 rounded-md outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden";

/** What one template step checks and which skills it uses. */
function StepMore({ checks, skills }: { checks: string[]; skills: string[] }) {
  return (
    <details className="group/more mt-1 text-xs leading-5 text-muted-foreground">
      <summary className={`${foldClass} min-h-6 w-fit hover:text-foreground max-md:pointer-coarse:min-h-10`}>
        <Icon name="ChevronRight" className="size-3.5 transition-transform group-open/more:rotate-90" aria-hidden="true" />
        {checks.length ? "Checks and skills" : "Skills"}
      </summary>
      <div className="max-w-[70ch] space-y-1.5 pb-1 pl-5 pt-1">
        {checks.length ? <ul className="list-disc space-y-1 pl-4">{checks.map(check => <li key={check}>{check}</li>)}</ul> : null}
        <p>Skills: {skills.join(", ")}</p>
      </div>
    </details>
  );
}

/** Settings section: harness, model and effort for each task kind step. */
export function TaskMapSettings() {
  const rpc = useRpc<typeof rpcContract>();
  const [map, setMap] = useState<TaskMapResult | null>(null);
  const [draft, setDraft] = useState<Choices>({});
  const [status, setStatus] = useState<string | null>(null);
  useEffect(() => {
    rpc.call("getTaskMap", {}).then(result => { setMap(result); setDraft(result.choices); })
      .catch(error => setStatus(`Could not load the task map: ${error instanceof Error ? error.message : String(error)}`));
  }, [rpc]);
  if (!map) return <p className="text-sm text-muted-foreground">{status ?? "Loading the task map…"}</p>;
  const changed = JSON.stringify(draft) !== JSON.stringify(map.choices);
  const row = (slot: string, title: string, detail?: string, effort = true, more?: ReactNode) => (
    <ChoiceRow key={slot} map={map} slot={slot} title={title} detail={detail} more={more} effort={effort} choice={draft[slot] ?? {}}
      onChange={choice => { setStatus(null); setDraft(current => ({ ...current, [slot]: choice })); }} />
  );
  async function save() {
    setStatus("Saving…");
    try {
      const result = await rpc.call("saveTaskMap", { choices: draft });
      setMap(result); setDraft(result.choices); setStatus("Saved.");
    } catch (error) {
      setStatus(`Could not save: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return (
    <div className="flex flex-col gap-6">
      <p className="max-w-[75ch] text-sm leading-5 text-muted-foreground">
        Choose the harness, model and effort for each step. The board uses a saved choice in setup planning and rejects a plan that changes it. {CHOOSES} lets the orchestrator decide. For another choice in one task, ask for it in that task's thread.
      </p>
      <section className="space-y-2">
        <h3 className="text-sm font-semibold text-foreground">Shared</h3>
        <div className={groupClass}>{map.shared.map(item => row(item.slot, item.title, item.detail, item.slot !== "titles"))}</div>
      </section>
      <section className="space-y-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Swarm</h3>
          <p className="text-xs leading-5 text-muted-foreground">Used when a task runs as a swarm.</p>
        </div>
        <div className={groupClass}>{map.swarm.map(item => row(item.slot, item.title, item.detail))}</div>
        {map.swarmLists.map(({ list, title, detail }) => {
          const noun = title.slice(0, -1);
          const slots = Object.keys(swarmList(draft, list));
          return (
            <div key={list} role="group" aria-label={title} className={groupClass}>
              <div className="px-3 py-2.5">
                <div className="flex items-center justify-between gap-3">
                  <div className="text-sm font-medium text-foreground">{title}{slots.length ? <span className="ml-1.5 font-normal tabular-nums text-muted-foreground">{slots.length}</span> : null}</div>
                  <Button size="sm" variant="outline" className="shrink-0 max-md:pointer-coarse:h-10" onClick={() => { setStatus(null); setDraft(current => ({ ...current, [nextSwarmSlot({ ...map.choices, ...current }, list)]: {} })); }}>
                  <Icon name="Plus" aria-hidden="true" />Add {noun.toLowerCase()}
                </Button>
                </div>
                <div className="text-xs leading-5 text-muted-foreground">{detail}</div>
              </div>
              {slots.map((slot, index) => (
                <ChoiceRow key={slot} map={map} slot={slot} title={`${noun} ${index + 1}`} open="Lead decides" openHarness="Choose a harness" choice={draft[slot] ?? {}}
                  onChange={choice => { setStatus(null); setDraft(current => ({ ...current, [slot]: choice })); }}
                  onRemove={() => { setStatus(null); setDraft(({ [slot]: _removed, ...rest }) => rest); }} />
              ))}
            </div>
          );
        })}
      </section>
      <section className="space-y-2">
        <div>
          <h3 className="text-sm font-semibold text-foreground">Workflow</h3>
          <p className="text-xs leading-5 text-muted-foreground">Used when a task runs as a workflow. Each kind of task has its own steps.</p>
        </div>
        <div className={groupClass}>
          {map.kinds.map(kind => {
            const set = kind.steps.filter(step => draft[step.slot]?.providerId).length;
            const problems = kind.steps.filter(step => map.problems.some(problem => problem.slot === step.slot)).length;
            return (
              // A saved choice that cannot run must not hide in a closed kind.
              <details key={kind.kind} open={problems > 0 || undefined} className="group/kind">
                <summary className={`${foldClass} min-h-11 px-3 py-2 text-sm hover:bg-state-hover`}>
                  <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground transition-transform group-open/kind:rotate-90" aria-hidden="true" />
                  <span className="min-w-0 flex-1 truncate font-medium capitalize text-foreground">{kind.kind.replace("-", " ")}</span>
                  <span className={`shrink-0 text-xs tabular-nums ${problems ? "font-medium text-destructive" : "text-muted-foreground"}`}>
                    {problems ? `${problems} unavailable` : set ? `${set} of ${kind.steps.length} steps set` : `${kind.steps.length} ${kind.steps.length === 1 ? "step" : "steps"}, ${CHOOSES.toLowerCase()}`}
                  </span>
                </summary>
                <div className="divide-y divide-border border-t border-border bg-muted/20 pl-4">
                  {kind.steps.map(step => row(step.slot, step.title === stageLabel(step.stage as StageId) ? step.title : `${stageLabel(step.stage as StageId)}: ${step.title}`,
                    step.prOnly ? "Only when the target is a pull request." : undefined, true, <StepMore checks={step.checks} skills={step.skills} />))}
                </div>
              </details>
            );
          })}
        </div>
      </section>
      {/* The page is long, so a change keeps the button in view. */}
      <div className={`flex items-center gap-3 bg-background py-3 ${changed ? "sticky bottom-0 z-10 border-t border-border" : ""}`}>
        <Button size="sm" onClick={() => void save()} disabled={!changed}>Save task map</Button>
        {status || changed ? <span role="status" className="text-xs text-muted-foreground">{status ?? "You have changes that are not saved."}</span> : null}
      </div>
    </div>
  );
}
