import { describe, expect, it } from "vitest";
import type { SetupStep } from "./setup-plan";
import { requireStepChoices, stepChoices } from "./task-map";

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
