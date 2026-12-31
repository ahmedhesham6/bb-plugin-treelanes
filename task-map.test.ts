import { describe, expect, it } from "vitest";
import type { SetupStep } from "./setup-plan";
import { requireStepChoices, requireSwarmMembers, requireTemplateStepChoices, stepChoices, swarmMembers } from "./task-map";

const settings = {
  orchestrator: { providerId: "codex" },
  "feature/build": { providerId: "claude-code", model: "opus", reasoningLevel: "high" },
  "bug-fix/fix": { providerId: "claude-code", model: "opus", reasoningLevel: "high" },
  "bug-fix/quality": { providerId: "codex", model: "large" },
};
const step = (id: string, providerId: string, model: string, reasoningLevel: string) =>
  ({ id, execution: { providerId, model, reasoningLevel } }) as SetupStep;

describe("step choices", () => {
  it("replaces the whole Settings choice of one step with the Saved Task choice", () => {
    const task = { kind: "bug-fix" as const, stepChoices: { fix: { providerId: "acp-antigravity" } } };
    expect(stepChoices(task, settings)).toEqual({ fix: { providerId: "acp-antigravity" }, quality: { providerId: "codex", model: "large" } });
    expect(stepChoices({ kind: "bug-fix" }, settings).fix).toEqual(settings["bug-fix/fix"]);
    expect(stepChoices({ stepChoices: task.stepChoices }, settings)).toEqual({});
  });

  it("binds a plan to the Saved Task choice and keeps the Settings choice for the other steps", () => {
    const task = { kind: "bug-fix" as const, stepChoices: { fix: { providerId: "acp-antigravity", model: "neon", reasoningLevel: "xhigh" } } };
    const fix = step("fix", "acp-antigravity", "neon", "xhigh");
    requireStepChoices(task, [fix, step("quality", "codex", "large", "low")], settings);
    expect(() => requireStepChoices(task, [step("fix", "claude-code", "opus", "high")], settings))
      .toThrow('Template step "fix" must use providerId "acp-antigravity" from the Saved Task.');
    expect(() => requireStepChoices(task, [fix, step("quality", "codex", "small", "low")], settings))
      .toThrow('Template step "quality" must use model "large" from the Settings task map.');
  });
});

describe("swarm choices", () => {
  const map = { ...settings, "swarm/work": { providerId: "claude-code", model: "opus" }, "swarm/member-2": { providerId: "codex" }, "swarm/member-3": { providerId: "codex", model: "large" } };
  const swarm = { kind: "bug-fix" as const, mode: "swarm" as const };
  const work = (...team: object[]) => [{ ...step("work", "claude-code", "opus", "high"), team }] as SetupStep[];

  it("uses the swarm rows for a swarm task and the kind rows for a workflow task", () => {
    expect(stepChoices(swarm, map)).toEqual({ work: map["swarm/work"] });
    expect(stepChoices({ mode: "swarm" }, map)).toEqual({ work: map["swarm/work"] });
    expect(Object.keys(stepChoices({ ...swarm, mode: "workflow" }, map))).toEqual(["fix", "quality"]);
    expect(Object.keys(swarmMembers(swarm, map))).toEqual(["swarm/member-2", "swarm/member-3"]);
    expect(swarmMembers({ kind: "bug-fix" }, map)).toEqual({});
  });

  it("needs one Team Member for each saved agent, in any order, and allows more", () => {
    const members = swarmMembers(swarm, map);
    const large = { name: "a", providerId: "codex", model: "large" }, small = { name: "b", providerId: "codex", model: "small" };
    requireSwarmMembers(work(large, small, { name: "c" }), members);
    requireSwarmMembers(work(small, large), members);
    expect(() => requireSwarmMembers(work(large), members)).toThrow('Add a Team Member with {"providerId":"codex"} to step "work"');
    expect(() => requireSwarmMembers(work(small, small), members)).toThrow('"model":"large"');
    requireSwarmMembers(work(), {});
  });

  it("names the steps of a swarm when a step choice does not fit", () => {
    expect(() => requireTemplateStepChoices({ ...swarm, deliveryTarget: "pr", stepChoices: { fix: { providerId: "codex" } } }))
      .toThrow('Step choice "fix" is not a swarm template step. Use one of: work, pr.');
  });
});
