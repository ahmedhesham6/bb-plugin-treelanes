import { describe, expect, it } from "vitest";
import type { SetupStep } from "./setup-plan";
import { nextSwarmSlot, swarmList } from "./swarm-lists";
import { requireStepChoices, requireSwarmReviewers, requireTemplateStepChoices, stepChoices, swarmReviewers } from "./task-map";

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
  const map = { ...settings, "swarm/work": { providerId: "claude-code", model: "opus" }, "swarm/reviewer-1": { providerId: "codex" }, "swarm/reviewer-2": { providerId: "codex", model: "large" } };
  const swarm = { kind: "bug-fix" as const, mode: "swarm" as const };
  const work = (...team: object[]) => [{ ...step("work", "claude-code", "opus", "high"), team }] as SetupStep[];

  it("uses the swarm rows for a swarm task and the kind rows for a workflow task", () => {
    expect(stepChoices(swarm, map)).toEqual({ work: map["swarm/work"] });
    expect(stepChoices({ mode: "swarm" }, map)).toEqual({ work: map["swarm/work"] });
    expect(Object.keys(stepChoices({ ...swarm, mode: "workflow" }, map))).toEqual(["fix", "quality"]);
    expect(Object.keys(swarmReviewers(swarm, map))).toEqual(["swarm/reviewer-1", "swarm/reviewer-2"]);
    expect(swarmReviewers({ kind: "bug-fix" }, map)).toEqual({});
  });

  it("needs one Team Member for each reviewer row, in any order, and allows more", () => {
    const reviewers = swarmReviewers(swarm, map);
    const large = { name: "a", providerId: "codex", model: "large" }, small = { name: "b", providerId: "codex", model: "small" };
    requireSwarmReviewers(work(large, small, { name: "c" }), reviewers);
    requireSwarmReviewers(work(small, large), reviewers);
    expect(() => requireSwarmReviewers(work(large), reviewers)).toThrow('Add a reviewer with {"providerId":"codex"} to the team of step "work"');
    expect(() => requireSwarmReviewers(work(small, small), reviewers)).toThrow('"model":"large"');
    requireSwarmReviewers(work(), {});
  });

  it("needs a Team Member for each of two equal rows", () => {
    const row = { providerId: "claude-code", model: "opus" };
    const same = swarmReviewers(swarm, { "swarm/reviewer-1": row, "swarm/reviewer-2": row });
    requireSwarmReviewers(work({ name: "a", ...row }, { name: "b", ...row }), same);
    expect(() => requireSwarmReviewers(work({ name: "a", ...row }), same)).toThrow("one Team Member for each reviewer row");
  });

  it("keeps each list in the order of its rows, also after row 9, and gives a new row its own slot", () => {
    const rows = Object.fromEntries([10, 2, 1].map(n => [`swarm/worker-${n}`, { providerId: `h${n}` }]));
    expect(Object.keys(swarmList({ ...map, ...rows }, "worker"))).toEqual(["swarm/worker-1", "swarm/worker-2", "swarm/worker-10"]);
    expect(nextSwarmSlot(rows, "worker")).toBe("swarm/worker-11");
    expect(nextSwarmSlot(rows, "reviewer")).toBe("swarm/reviewer-1");
    expect(stepChoices(swarm, { ...map, ...rows })).toEqual({ work: map["swarm/work"] });
  });

  it("names the steps of a swarm when a step choice does not fit", () => {
    expect(() => requireTemplateStepChoices({ ...swarm, deliveryTarget: "pr", stepChoices: { fix: { providerId: "codex" } } }))
      .toThrow('Step choice "fix" is not a swarm template step. Use one of: work, pr.');
  });
});
