import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { SetupStep } from "./setup-plan";
import { REASONING_LEVELS } from "./step-execution";
import { SWARM_STEP, TASK_KINDS, templateSteps, type KindTask } from "./task-kinds";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Sdk = BbPluginApi["sdk"];

/**
 * A saved Execution Choice for one task map slot. Each level needs the one
 * before it: an effort belongs to a model, a model to a harness. A missing
 * field means the orchestrator chooses.
 */
const name = z.string().min(1).max(128);
export const choiceSchema = z.object({ providerId: name.optional(), model: name.optional(), reasoningLevel: name.optional() }).strict()
  .refine(choice => (!choice.model || choice.providerId) && (!choice.reasoningLevel || choice.model), "An effort needs a model, and a model needs a harness.");
export type Choice = z.infer<typeof choiceSchema>;

/**
 * A Saved Task's choices for template steps of its kind, by step ID. Each
 * replaces the Settings choice for that step in that task and needs a harness.
 */
export const taskStepChoicesSchema = z.record(z.string().min(1).max(64),
  z.object({ providerId: name, model: name.optional(), reasoningLevel: z.enum(REASONING_LEVELS).optional() }).strict()
    .refine(choice => !choice.reasoningLevel || choice.model, "An effort needs a model."));
type ChoiceTask = KindTask & { stepChoices?: Choices };

/** Slots are "orchestrator", "titles", "<kind>/<step id>", "swarm/<step id>" and the MEMBER_SLOTS. */
export const choicesSchema = z.record(z.string().min(1).max(128), choiceSchema);
export type Choices = Record<string, Choice>;

export const taskMapMigration = `CREATE TABLE task_map_choices (
  slot TEXT PRIMARY KEY, provider_id TEXT NOT NULL, model TEXT, reasoning_level TEXT
)`;

/** Team Members that every swarm has, when the user picks a harness for them. */
const MEMBER_SLOTS = ["swarm/member-2", "swarm/member-3"];

/** The rows Settings shows, built from the task kind templates. */
export function taskMapLayout() {
  return {
    shared: [
      { slot: "orchestrator", title: "Orchestrator", detail: "Plans the task setup." },
      { slot: "titles", title: "Automatic titles", detail: "Writes short sidebar titles when automatic titles are on." },
    ],
    swarm: [
      { slot: `swarm/${SWARM_STEP}`, title: "Lead", detail: "The main model. It decides how many agents to start, and on which harness and model.", byLead: false },
      ...MEMBER_SLOTS.map((slot, index) => ({ slot, title: `Always in the team: agent ${index + 2}`, detail: "Each swarm starts with an agent on this harness. Leave it open to let the lead decide.", byLead: true })),
      { slot: "swarm/pr", title: "PR Watch", detail: "Only when the target is a pull request.", byLead: false },
    ],
    kinds: TASK_KINDS.map(kind => ({
      kind,
      steps: templateSteps({ kind, deliveryTarget: "pr" }).map(step => ({
        slot: `${kind}/${step.id}`, id: step.id, stage: step.stage, title: step.title,
        checks: step.checks, skills: step.skills, prOnly: step.stage === "pr",
      })),
    })),
  };
}

export function taskMapStore(db: Db) {
  function read(): Choices {
    const rows = db.prepare("SELECT slot, provider_id, model, reasoning_level FROM task_map_choices").all() as
      { slot: string; provider_id: string; model: string | null; reasoning_level: string | null }[];
    return Object.fromEntries(rows.map(row => [row.slot, {
      providerId: row.provider_id, ...(row.model ? { model: row.model } : {}),
      ...(row.model && row.reasoning_level ? { reasoningLevel: row.reasoning_level } : {}),
    }]));
  }
  const save = db.transaction((choices: Choices) => {
    db.prepare("DELETE FROM task_map_choices").run();
    const put = db.prepare("INSERT INTO task_map_choices VALUES (?, ?, ?, ?)");
    for (const [slot, choice] of Object.entries(choices)) {
      if (choice.providerId) put.run(slot, choice.providerId, choice.model ?? null, choice.reasoningLevel ?? null);
    }
  });
  return { read, save: (choices: Choices) => save(choicesSchema.parse(choices)) };
}

/** Binding choices for the template steps of a task's kind, by step ID. A Saved Task choice replaces the Settings choice. */
export function stepChoices(task: ChoiceTask | null | undefined, choices: Choices): Choices {
  const prefix = task?.mode === "swarm" ? "swarm/" : task?.kind ? `${task.kind}/` : null;
  if (!task || !prefix) return {};
  return { ...Object.fromEntries(Object.entries(choices).flatMap(([slot, choice]) =>
    slot.startsWith(prefix) && !MEMBER_SLOTS.includes(slot) ? [[slot.slice(prefix.length), choice]] : [])), ...task.stepChoices };
}

/** Reject a template step that differs from its Saved Task choice or, without one, its Settings choice. */
export function requireStepChoices(task: ChoiceTask | null | undefined, steps: SetupStep[], choices: Choices): void {
  for (const [stepId, choice] of Object.entries(stepChoices(task, choices))) {
    const step = steps.find(candidate => candidate.id === stepId);
    if (!step) continue;
    const source = task?.stepChoices?.[stepId] ? "the Saved Task" : "the Settings task map";
    for (const field of ["providerId", "model", "reasoningLevel"] as const) {
      if (choice[field] && step.execution[field] !== choice[field]) {
        throw new Error(`Template step ${JSON.stringify(stepId)} must use ${field} ${JSON.stringify(choice[field])} from ${source}.`);
      }
    }
  }
}

/** The Settings choices for agents that every swarm has; none for a workflow task. */
export function swarmMembers(task: ChoiceTask | null | undefined, choices: Choices): Choices {
  return task?.mode === "swarm" ? Object.fromEntries(MEMBER_SLOTS.flatMap(slot => choices[slot]?.providerId ? [[slot, choices[slot]]] : [])) : {};
}

/** Reject a swarm step whose team leaves out an agent that Settings puts in every swarm. */
export function requireSwarmMembers(steps: SetupStep[], members: Choices): void {
  if (!Object.keys(members).length) return;
  const free = [...steps.find(step => step.id === SWARM_STEP)?.team ?? []];
  // The choice with the most values looks first, so an open choice does not take its only match.
  for (const choice of Object.values(members).sort((a, b) => Object.keys(b).length - Object.keys(a).length)) {
    const index = free.findIndex(member => (["providerId", "model", "reasoningLevel"] as const).every(field => !choice[field] || member[field] === choice[field]));
    if (index < 0) throw new Error(`Add a Team Member with ${JSON.stringify(choice)} to step "${SWARM_STEP}". Settings puts it in every swarm.`);
    free.splice(index, 1);
  }
}

/** Reject a Saved Task choice for a step that its kind's template does not have. */
export function requireTemplateStepChoices(task: ChoiceTask): void {
  const ids = Object.keys(task.stepChoices ?? {});
  if (!ids.length) return;
  const template = templateSteps(task).map(step => step.id);
  if (!template.length) throw new Error("A step choice needs a task kind. Save kind with stepChoices.");
  const unknown = ids.find(id => !template.includes(id));
  if (unknown) throw new Error(`Step choice ${JSON.stringify(unknown)} is not a ${task.mode === "swarm" ? "swarm" : task.kind} template step. Use one of: ${template.join(", ")}.`);
}

/** Live harnesses, their models and efforts, and every saved choice they cannot run. An environment routes the read to its host. */
export async function liveCatalog(sdk: Sdk, choices: Choices, environmentId?: string) {
  const providers = await sdk.providers.list(environmentId ? { environmentId } : undefined);
  const models = Object.fromEntries(await Promise.all(providers.filter(provider => provider.available).map(async provider => {
    const result = await sdk.providers.models(environmentId ? { environmentId, providerId: provider.id } : { providerId: provider.id }).catch(() => null);
    return [provider.id, result && !result.modelLoadError ? result.models.map(model => ({
      model: model.model, name: model.displayName,
      efforts: model.supportedReasoningEfforts.map(effort => effort.reasoningEffort as string),
    })) : null] as const;
  })));
  const problems = Object.entries(choices).flatMap(([slot, choice]) => {
    const provider = providers.find(candidate => candidate.id === choice.providerId);
    const providerModels = provider ? models[provider.id] : undefined;
    const model = providerModels?.find(candidate => candidate.model === choice.model);
    const message = !provider?.available ? `Harness ${choice.providerId} is not available.`
      : providerModels === null ? `Models for ${choice.providerId} could not load.`
      : choice.model && !model ? `Model ${choice.model} is not available for ${choice.providerId}.`
      : choice.reasoningLevel && !model?.efforts.includes(choice.reasoningLevel) ? `Effort ${choice.reasoningLevel} is not supported by ${choice.model}.`
      : null;
    return message ? [{ slot, message }] : [];
  });
  return {
    providers: providers.map(provider => ({ id: provider.id, name: provider.displayName, available: provider.available })),
    models, problems,
  };
}
