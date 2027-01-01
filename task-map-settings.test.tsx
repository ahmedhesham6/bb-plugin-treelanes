// @vitest-environment jsdom

import { fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { expect, it } from "vitest";
import { taskMapLayout, type Choices } from "./task-map";

it("adds, repeats and removes swarm rows, and saves them in order", async () => {
  const efforts = ["low", "high"];
  const map = (choices: Choices) => ({ ...taskMapLayout(), choices, problems: [], providers: [{ id: "claude-code", name: "Claude Code", available: true }],
    models: { "claude-code": [{ model: "opus", name: "Opus", efforts }, { model: "fable", name: "Fable", efforts }] } });
  const app = await loadPluginApp(() => import("./app"));
  const saved: Choices[] = [];
  const slot = renderSlot(app.settingsSections.find(item => item.id === "task-map")! as never, {} as never, { rpc: {
    getTaskMap: () => map({ "swarm/reviewer-1": { providerId: "claude-code", model: "opus" } }),
    saveTaskMap: ({ choices }: { choices: Choices }) => { saved.push(choices); return map(choices); },
  } as never });
  const reviewers = within(await slot.findByRole("group", { name: "Reviewers" }));
  const pick = (name: string, value: string) => fireEvent.change(reviewers.getByLabelText(name), { target: { value } });
  for (const [row, model] of [["Reviewer 2", "opus"], ["Reviewer 3", "fable"]] as const) {
    fireEvent.click(reviewers.getByRole("button", { name: "Add reviewer" }));
    pick(`${row} harness`, "claude-code"); pick(`${row} model`, model);
  }
  fireEvent.click(reviewers.getByRole("button", { name: "Remove Reviewer 1" }));
  fireEvent.click(within(slot.getByRole("group", { name: "Workers" })).getByRole("button", { name: "Add worker" }));
  fireEvent.click(slot.getByRole("button", { name: "Save task map" }));
  await waitFor(() => expect(saved).toHaveLength(1));
  expect(saved[0]).toEqual({ "swarm/reviewer-2": { providerId: "claude-code", model: "opus" }, "swarm/reviewer-3": { providerId: "claude-code", model: "fable" }, "swarm/worker-1": {} });
  slot.lifecycle.unmount();
});

it("shows a model and an effort only after the choice they need, and opens a kind whose saved choice cannot run", async () => {
  const layout = taskMapLayout();
  const [broken, closed] = [layout.kinds[0]!, layout.kinds[1]!];
  const app = await loadPluginApp(() => import("./app"));
  const slot = renderSlot(app.settingsSections.find(item => item.id === "task-map")! as never, {} as never, { rpc: {
    getTaskMap: () => ({ ...layout, choices: { [broken.steps[0]!.slot]: { providerId: "gone" } }, problems: [{ slot: broken.steps[0]!.slot, message: "No such harness." }],
      providers: [{ id: "claude-code", name: "Claude Code", available: true }], models: { "claude-code": [{ model: "opus", name: "Opus", efforts: ["low"] }] } }),
  } as never });
  const lead = await slot.findByLabelText("Lead harness");
  expect([slot.queryByLabelText("Lead model"), slot.queryByLabelText("Lead effort")]).toEqual([null, null]);
  fireEvent.change(lead, { target: { value: "claude-code" } });
  expect(slot.queryByLabelText("Lead effort")).toBeNull();
  fireEvent.change(slot.getByLabelText("Lead model"), { target: { value: "opus" } });
  expect(slot.getByLabelText("Lead effort")).toBeTruthy();
  const details = (kind: string) => slot.getByText(kind.replace("-", " "), { selector: "summary span" }).closest("details")!;
  expect([details(broken.kind).open, details(closed.kind).open]).toEqual([true, false]);
  expect(slot.getByText("1 unavailable")).toBeTruthy();
  slot.lifecycle.unmount();
});
