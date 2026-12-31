import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { requiredStageChecks } from "./delivery-plan";
import { normalizeLegacyDeliveryStages, parallelGroup, requirePrWatch, setupPlanSchema, type SetupPlan, type SetupStep } from "./setup-plan";
import type { TaskContext } from "./stage-evidence";
import { DELIVERY_SKILL_INSTRUCTION, IMPLEMENTATION_GUIDE } from "./stage-prompts";
import { kindTemplate, SWARM_STEP, validateKindSteps } from "./task-kinds";
import type { Choices } from "./task-map";

const operationalStages = new Set(["tdd", "quality", "simplify", "pr"]);
export const setupProposalSchema = z
  .object({ setup: setupPlanSchema })
  .strict();

function reject(message: string): never {
  throw new Error(`Setup proposal rejected: ${message}`);
}

function assertOperationalStage(stage: string): void {
  if (!operationalStages.has(stage)) {
    reject(`current stage ${JSON.stringify(stage)} is not an operational setup stage`);
  }
}

function assertCheckBudget(step: SetupStep, task: TaskContext): void {
  if (requiredStageChecks(step.stage, task, step.id).length > 128) {
    reject(`step ${JSON.stringify(step.id)} has more than 128 distinct checks`);
  }
}

function assertActiveChecksRetained(previous: SetupStep, proposed: SetupStep): void {
  const proposedCounts = new Map<string, number>();
  for (const check of proposed.checks) {
    proposedCounts.set(check, (proposedCounts.get(check) ?? 0) + 1);
  }
  for (const check of previous.checks) {
    const count = proposedCounts.get(check) ?? 0;
    if (count === 0) {
      reject(`active step must retain check ${JSON.stringify(check)}`);
    }
    proposedCounts.set(check, count - 1);
  }
}

export function validateSetupProposal(
  previous: TaskContext,
  proposed: SetupPlan,
  stage: string,
  activeStepId: string | null,
  recovery: boolean,
): void {
  assertOperationalStage(stage);

  const parsed = setupPlanSchema.parse(proposed);
  normalizeLegacyDeliveryStages({ ...previous, setup: parsed });
  requirePrWatch({ ...previous, setup: parsed });
  validateKindSteps(previous, parsed, recovery ? parsed.steps.findIndex(step => step.id === activeStepId) : -1);
  for (const step of parsed.steps) assertCheckBudget(step, { ...previous, setup: parsed });

  if (!recovery) {
    if (parsed.steps[0]!.stage !== stage) {
      reject("the first setup step must match the current operational stage");
    }
    return;
  }

  if (previous.setup === undefined) {
    reject("recovery requires a previous setup");
  }
  if (activeStepId === null) {
    reject("recovery requires a valid active setup step ID");
  }

  const previousSetup = setupPlanSchema.parse(previous.setup);
  const previousIndex = previousSetup.steps.findIndex((step) => step.id === activeStepId);
  const proposedIndex = parsed.steps.findIndex((step) => step.id === activeStepId);
  if (previousIndex < 0 || proposedIndex < 0) {
    reject("recovery requires the active setup step ID in both plans");
  }
  if (previousIndex !== proposedIndex) {
    reject("recovery must keep the active setup step at the same position");
  }

  const previousActive = previousSetup.steps[previousIndex]!;
  const proposedActive = parsed.steps[proposedIndex]!;
  if (previousActive.stage !== stage || proposedActive.stage !== stage) {
    reject("recovery must keep the active setup step in the current stage");
  }
  if (!isDeepStrictEqual(
    previousSetup.steps.slice(0, previousIndex),
    parsed.steps.slice(0, proposedIndex),
  )) {
    reject("completed setup steps must remain structurally identical during recovery");
  }
  assertActiveChecksRetained(previousActive, proposedActive);
  if (parallelGroup(parsed, activeStepId)[0]!.id !== activeStepId) reject("the active setup step cannot join a Parallel Group of completed steps");
  // Recovery may split a Parallel Group, but each of its unfinished steps stays with its checks.
  for (const step of parallelGroup(previousSetup, activeStepId).slice(1)) {
    const kept = parsed.steps.find(candidate => candidate.id === step.id);
    if (!kept || kept.stage !== step.stage) reject(`recovery must keep parallel step ${JSON.stringify(step.id)} in its stage`);
    assertActiveChecksRetained(step, kept);
  }
}

type SetupPromptInput = {
  environmentId: string;
  requestId: number;
  taskRevision: number;
  stage: string;
  activeStepId: string | null;
  recoveryReason: string | null;
  task?: Pick<TaskContext, "kind" | "mode" | "deliveryTarget">;
  /** Binding choices for the kind's template steps, by step ID. */
  stepChoices?: Choices;
  /** Reviewers that Settings puts in every swarm. */
  swarmReviewers?: Choices;
};

export function buildSetupPrompt(input: SetupPromptInput): string {
  const template = kindTemplate(input.task ?? {}).map(step =>
    input.stepChoices?.[step.id]?.providerId ? { ...step, execution: input.stepChoices[step.id] } : step);
  const swarm = input.task?.mode === "swarm";
  const reviewers = Object.values(input.swarmReviewers ?? {});
  return [
    DELIVERY_SKILL_INSTRUCTION,
    IMPLEMENTATION_GUIDE,
    "You are the persistent task orchestrator. Plan the complete saved outcome, with only needed steps and children. Read /delivery's references/orchestration.md.",
    "Read treelanes_get_context for the full saved task and treelanes_catalog for live execution choices. Choose execution values the live catalog lists. Submit treelanes_apply_setup, then end this turn. Do not edit product code.",
    ...(swarm ? [] : ["Option: adjacent review steps can share a `parallel` name and run at once in one worktree."]),
    `Assignment: ${JSON.stringify({ environmentId: input.environmentId, requestId: input.requestId,
      taskRevision: input.taskRevision, stage: input.stage, activeStepId: input.activeStepId,
      recoveryReason: input.recoveryReason?.slice(0, 2048) ?? null })}`,
    ...(swarm && input.recoveryReason !== null ? [`This task uses swarm mode. Keep the completed steps and the saved team of step ${SWARM_STEP} as they are: the lead changes its own team while it runs.`]
      : swarm ? [`This task uses swarm mode. Copy every template step below with the same id, stage and checks, put its skills in execution.skills, and add no other step: the worker of step ${SWARM_STEP} is the lead, and it decides the agents and the order while the work runs. A template execution value binds that step. ${
      reviewers.length ? `Give step ${SWARM_STEP} a team with one reviewer for each of these choices, with exactly these values, also when some are the same: ${JSON.stringify(reviewers)}. A reviewer writes none of the code; its responsibility says what it prepares while the others write.`
        : `Leave its team empty; the lead starts the members, also the reviewer.`} Template: ${JSON.stringify(template)}`] : template.length ? [`Task kind ${input.task!.kind}: first decide which template steps have real work in this task. Put each other step in the plan's skipped list with a reason. A change of a few lines of text, a prompt or a setting, with no code path to break, needs one step that makes and checks the change, and PR Watch; skip the rest. Copy the steps you keep in order with the same id, stage and checks, and put their skills in execution.skills. A template execution value comes from the Saved Task's stepChoices or the Settings task map and binds that step's providerId, model and reasoningLevel. You may edit title and instructions and add steps, checks and skills. Template: ${JSON.stringify(template)}`] : []),
  ].join("\n");
}
