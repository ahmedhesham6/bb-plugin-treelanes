// @vitest-environment jsdom

import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import type { CaptainSummary } from "./captain-contract";
import { project } from "./sidebar/test-fixtures";

const app = await loadPluginApp(() => import("./app"));
const { openCaptainDialog } = await import("./captain-dialog");
const captain: CaptainSummary = { id: 1, threadId: "platform", projectId: "web", name: "Platform", color: 2, paused: false, status: "idle", needsYou: 0,
  crew: [{ id: 4, name: "filters", title: "Search filters", kind: "card", state: "working", threadId: "worker", environmentId: "env-4" }] };

type Calls = Record<string, (input: any) => unknown>;
const projectModel = { projects: { defaultExecutionOptions: async () => ({ providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", serviceTier: "fast", permissionMode: "auto" }) } };
function dialog(rpc: Calls = {}, sdk: object = projectModel) {
  const slot = renderSlot(app.appOverlays[0]!, {}, { rpc: { getCaptains: () => ({ captains: [] }), ...rpc } as any, sidebarThreads: { status: "ready", threads: [], projects: [project("web", "web"), project("api", "api")] },
    sdk: sdk as any });
  return { slot, calls: (method: string) => slot.inspection.rpcCalls.filter(call => call.method === method).map(call => call.input as any) };
}
const type = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
const press = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
afterEach(() => { act(() => openCaptainDialog(null)); cleanup(); });

describe("New Captain", () => {
  it("creates a Captain in the chosen project and opens its thread", async () => {
    const { slot, calls } = dialog({ createCaptain: () => ({ threadId: "new-captain" }) });
    expect(screen.queryByRole("dialog")).toBeNull();
    act(() => openCaptainDialog({ kind: "new", projectId: "web" }));
    expect((screen.getByRole("button", { name: "Create Captain" }) as HTMLButtonElement).disabled).toBe(true);
    type("Name", "Platform"); type("Purpose", "Keep billing moving."); type("Project", "api");
    press("Create Captain");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(calls("createCaptain")).toEqual([{ name: "Platform", purpose: "Keep billing moving.", projectId: "api" }]);
    expect(slot.inspection.navigateCalls).toMatchObject([{ threadId: "new-captain" }]);
  });

  it("sends the harness and model that the user chose", async () => {
    const { calls } = dialog({ createCaptain: () => ({ threadId: "new-captain" }) });
    act(() => openCaptainDialog({ kind: "new", projectId: "web" }));
    type("Name", "Platform"); type("Purpose", "Keep billing moving.");
    press("Choose");
    await screen.findByTestId("bb-provider-model-picker");
    press("Create Captain");
    await waitFor(() => expect(calls("createCaptain")).toEqual([{ name: "Platform", purpose: "Keep billing moving.", projectId: "web", providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high", serviceTier: "fast" }]));
  });

  it("passes a harness whose program is not on the machine", async () => {
    const models = async ({ providerId }: { providerId: string }) => {
      if (providerId === "pi") throw new Error("The machine is away.");
      return { models: providerId === "codex" ? [] : [{ model: "sonnet", isDefault: false, defaultReasoningEffort: "low" }, { model: "opus", isDefault: true, defaultReasoningEffort: "high" }] };
    };
    const { calls } = dialog({ createCaptain: () => ({ threadId: "new-captain" }) }, { projects: { defaultExecutionOptions: async () => null },
      providers: { list: async () => ["codex", "pi", "claude-code"].map(id => ({ id, available: true })), models } });
    act(() => openCaptainDialog({ kind: "new", projectId: "web" }));
    type("Name", "Platform"); type("Purpose", "Keep billing moving.");
    press("Choose");
    await screen.findByTestId("bb-provider-model-picker");
    press("Create Captain");
    await waitFor(() => expect(calls("createCaptain")).toMatchObject([{ providerId: "claude-code", model: "opus", reasoningLevel: "high" }]));
  });

  it("uses a chosen model only for the project it was chosen for", async () => {
    const waits: Record<string, (last: object) => void> = {};
    const { calls } = dialog({ createCaptain: () => ({ threadId: "new-captain" }) }, { projects: { defaultExecutionOptions: ({ projectId }: { projectId: string }) => new Promise(done => { waits[projectId] = done; }) } });
    const last = { providerId: "codex", model: "gpt-6.3-astra", reasoningLevel: "high" };
    const create = () => screen.getByRole("button", { name: "Create Captain" }) as HTMLButtonElement;
    act(() => openCaptainDialog({ kind: "new", projectId: "web" }));
    type("Name", "Platform"); type("Purpose", "Keep billing moving.");
    press("Choose");
    expect(create().disabled).toBe(true);
    type("Project", "api");
    await act(async () => waits.web!(last));
    expect(screen.queryByTestId("bb-provider-model-picker")).toBeNull();
    type("Project", "web");
    await screen.findByTestId("bb-provider-model-picker");
    act(() => openCaptainDialog(null));
    act(() => openCaptainDialog({ kind: "new", projectId: "api" }));
    expect(screen.queryByTestId("bb-provider-model-picker")).toBeNull();
    press("Create Captain");
    await waitFor(() => expect(calls("createCaptain")).toEqual([{ name: "Platform", purpose: "Keep billing moving.", projectId: "api" }]));
  });

  it("keeps the text when the user closes the dialog or the call fails", async () => {
    dialog({ createCaptain: () => { throw new Error("The machine is away."); } });
    act(() => openCaptainDialog({ kind: "new", projectId: "web" }));
    type("Name", "Platform"); type("Purpose", "A long purpose");
    press("Create Captain");
    expect((await screen.findByRole("alert")).textContent).toBe("The machine is away.");
    act(() => openCaptainDialog(null));
    act(() => openCaptainDialog({ kind: "new", projectId: "web" }));
    expect((screen.getByLabelText("Purpose") as HTMLTextAreaElement).value).toBe("A long purpose");
  });
});

describe("Thread actions", () => {
  const thread = (id: string, over = {}) => ({ id, projectId: "web", parentThreadId: null, parentNotifications: "auto", archivedAt: null, pinnedAt: null, sectionId: null, isUnread: false, status: "idle", environment: null, ...over });
  const calls: [string, unknown][] = [];
  const item = (id: string, target: unknown, captains: CaptainSummary[] | undefined = [captain]) =>
    (app.threadActions.find(action => action.id === id)!.item as any)({ thread: target, data: { captains, refresh: async () => {}, rpc: { call: async (method: string, input: unknown) => { calls.push([method, input]); } } } });

  it("offers Turn into a Captain only on a thread that is no Captain and in no Crew", async () => {
    expect(item("turn-into-captain", thread("platform"))).toBeNull();
    expect(item("turn-into-captain", thread("worker"))).toBeNull();
    expect(item("turn-into-captain", thread("member", { environment: { id: "env-4", path: null } }))).toBeNull();
    expect(item("turn-into-captain", thread("old", { archivedAt: 5 }))).toBeNull();
    const { slot, calls: rpc } = dialog({ turnIntoCaptain: () => ({ ok: true }) });
    act(() => item("turn-into-captain", thread("plain")).run({}));
    type("Name", "Docs"); type("Purpose", "Own the docs.");
    press("Turn into a Captain");
    await waitFor(() => expect(rpc("turnIntoCaptain")).toEqual([{ threadId: "plain", name: "Docs", purpose: "Own the docs." }]));
    expect(slot.inspection.navigateCalls).toMatchObject([{ threadId: "plain" }]);
  });

  it("pauses and resumes a Captain", async () => {
    expect(item("pause-captain", thread("plain"))).toBeNull();
    const pause = item("pause-captain", thread("platform"));
    expect(pause.label).toBe("Pause Captain");
    await pause.run({});
    const resume = item("pause-captain", thread("platform"), [{ ...captain, paused: true }]);
    expect(resume.label).toBe("Resume Captain");
    await resume.run({});
    expect(calls).toEqual([["updateCaptain", { captainId: 1, paused: true }], ["updateCaptain", { captainId: 1, paused: false }]]);
  });

  it("asks before it turns a Captain back into a thread", async () => {
    expect(item("end-captain", thread("plain"))).toBeNull();
    const { calls: rpc } = dialog({ endCaptain: () => ({ ok: true }) });
    act(() => item("end-captain", thread("platform")).run({}));
    expect(screen.getByRole("dialog").textContent).toContain("Platform");
    expect(rpc("endCaptain")).toEqual([]);
    press("Turn back");
    await waitFor(() => expect(rpc("endCaptain")).toEqual([{ captainId: 1 }]));
  });
});
