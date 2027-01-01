// @vitest-environment jsdom

import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { describe, expect, it } from "vitest";
import type { TeamMemberView, TeamMessageView, TeamView } from "./team-contract";
import { STAGES } from "./workflow";

const member = (name: string, over: Partial<TeamMemberView> = {}): TeamMemberView => ({
  name, isLead: name === "lead", responsibility: `Does ${name}`, groups: [], threadId: `thread-${name}`, providerId: "claude-code", model: "model-one", status: "idle", error: null, joinedAt: 1, ...over,
});
const message = (id: number, from: string, to: string[], over: Partial<TeamMessageView> = {}): TeamMessageView => ({
  id, from, to, text: `Text ${id}`, replyTo: null, at: 1_000 * id, waitingFor: [], failedFor: [], ...over,
});
const teamView = (over: Partial<TeamView> = {}): TeamView => ({
  environmentId: "env", team: { id: 1, title: "Build the API", stage: "tdd", current: true }, earlier: [], canStart: true, paused: false,
  members: [member("lead"), member("ada", { status: "working" }), member("bo", { groups: ["review"] })],
  messages: [message(1, "ada", ["bo"]), message(2, "bo", ["ada"], { replyTo: 1 })], hasOlder: false, tasks: [], ...over,
});
type Calls = Record<string, (input: any) => unknown>;
let count = 0;

async function open(view: () => TeamView | ((input: any) => TeamView), rpc: Calls = {}) {
  const app = await loadPluginApp(() => import("./app"));
  // Drafts live for the session, so each test has its own card.
  const id = `env-${++count}`;
  const tab = app.tabs.find(item => item.id === "team")! as any;
  const slot = renderSlot(tab, { threadId: "thread-lead", environment: { id }, params: null }, {
    rpc: { getTeam: (input: any) => { const result = view(); return typeof result === "function" ? result(input) : result; }, ...rpc } as any,
    context: { projectId: "project", threadId: "thread-lead" },
  });
  await slot.findByRole("region", { name: "Team" });
  return { slot, id, calls: (method: string) => slot.inspection.rpcCalls.filter(call => call.method === method).map(call => call.input as any) };
}
const box = (slot: Awaited<ReturnType<typeof open>>["slot"]) => slot.getByRole("textbox", { name: "Message to the team" }) as HTMLTextAreaElement;

describe("Team tab: the talk", () => {
  it("keeps the text and recipients when a send fails, and clears the text when it works", async () => {
    let fail = true;
    const { slot, id, calls } = await open(() => teamView(), { sendTeamMessage: () => { if (fail) throw new Error("The host is away."); return { id: 3 }; } });
    fireEvent.change(box(slot), { target: { value: "Use the new schema" } });
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    expect((await slot.findByRole("alert")).textContent).toContain("The host is away.");
    expect(box(slot).value).toBe("Use the new schema");
    fail = false;
    fireEvent.keyDown(box(slot), { key: "Enter" });
    await waitFor(() => expect(box(slot).value).toBe(""));
    expect(calls("sendTeamMessage")).toEqual(Array(2).fill({ environmentId: id, to: ["lead"], text: "Use the new schema" }));
    slot.lifecycle.unmount();
  });

  it("keeps an unsent text when the user closes and opens the tab", async () => {
    const { slot, id } = await open(() => teamView());
    fireEvent.change(box(slot), { target: { value: "Half a thought" } });
    slot.lifecycle.unmount();
    count -= 1;
    const again = await open(() => teamView());
    expect(again.id).toBe(id);
    expect(box(again.slot).value).toBe("Half a thought");
    again.slot.lifecycle.unmount();
  });

  it("sends to a member, a group and all, with the keyboard", async () => {
    const { slot, calls } = await open(() => teamView(), { sendTeamMessage: () => ({ id: 3 }) });
    const to = slot.getByRole("combobox", { name: "Add a recipient" });
    fireEvent.change(to, { target: { value: "rev" } });
    fireEvent.keyDown(to, { key: "Enter" });
    fireEvent.change(to, { target: { value: "ada" } });
    fireEvent.keyDown(to, { key: "Enter" });
    fireEvent.change(box(slot), { target: { value: "Hello" } });
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls("sendTeamMessage")[0].to).toEqual(["lead", "review", "ada"]));
    await waitFor(() => expect(box(slot).value).toBe(""));
    fireEvent.change(to, { target: { value: "all" } });
    fireEvent.keyDown(to, { key: "Enter" });
    fireEvent.change(box(slot), { target: { value: "Stop" } });
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls("sendTeamMessage")[1].to).toEqual(["all"]));
    slot.lifecycle.unmount();
  });

  it("answers a message to its sender", async () => {
    const { slot, calls } = await open(() => teamView(), { sendTeamMessage: () => ({ id: 3 }) });
    fireEvent.click(slot.getByRole("button", { name: "Reply to ada, message 1" }));
    fireEvent.change(box(slot), { target: { value: "Yes" } });
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(calls("sendTeamMessage")[0]).toMatchObject({ to: ["ada"], text: "Yes", replyTo: 1 }));
    slot.lifecycle.unmount();
  });

  it("shows who still waits for a message, who did not get it, and that a paused card holds messages", async () => {
    const { slot } = await open(() => teamView({ paused: true, messages: [message(1, "user", ["all"], { waitingFor: ["ada", "bo"], failedFor: ["cy"] })] }));
    expect(slot.getByText("waiting for ada, bo")).toBeTruthy();
    expect(slot.getByText("failed for cy")).toBeTruthy();
    expect(slot.getByText(/This card is paused/)).toBeTruthy();
    expect(box(slot).disabled).toBe(false);
    slot.lifecycle.unmount();
  });

  it("filters by member and returns to all messages when the user writes to someone else", async () => {
    const { slot, calls } = await open(() => (input: any) => teamView(input.with ? { messages: [message(1, "ada", ["bo"])] } : {}), { sendTeamMessage: () => ({ id: 3 }) });
    fireEvent.change(slot.getByRole("combobox", { name: "Show" }), { target: { value: "ada" } });
    await waitFor(() => expect(slot.queryByText("Text 2")).toBeNull());
    expect(calls("getTeam").at(-1).with).toBe("ada");
    fireEvent.change(box(slot), { target: { value: "For the lead" } });
    fireEvent.click(slot.getByRole("button", { name: "Send" }));
    await slot.findByText("Text 2");
    expect(calls("getTeam").at(-1).with).toBeUndefined();
    slot.lifecycle.unmount();
  });

  it("loads older messages, closes the gap after many new ones, and keeps the order", async () => {
    let newest = 300;
    const page = (input: any) => {
      const end = Math.min(newest, (input.beforeMessage ?? Infinity) - 1);
      const ids = Array.from({ length: Math.min(100, end) }, (_, index) => end - Math.min(100, end) + 1 + index);
      return teamView({ messages: ids.map(id => message(id, "ada", ["bo"])), hasOlder: ids[0]! > 1 });
    };
    const { slot, id } = await open(() => page);
    const ids = () => Array.from(slot.container.querySelectorAll<HTMLElement>("[data-message]")).map(row => Number(row.dataset.message));
    expect(ids()[0]).toBe(201);
    fireEvent.click(slot.getByRole("button", { name: "Load older messages" }));
    await waitFor(() => expect(ids()).toHaveLength(200));
    newest = 550;
    await slot.behavior.emitRealtime("team-changed", { environmentId: id });
    await waitFor(() => expect(ids()).toEqual(Array.from({ length: 450 }, (_, index) => index + 101)));
    slot.lifecycle.unmount();
  });

  it("does not move a reader who reads older text, and says how many messages are new", async () => {
    let messages = [message(1, "ada", ["bo"]), message(2, "bo", ["ada"])];
    const { slot, id } = await open(() => teamView({ messages }));
    const list = slot.getByRole("log", { name: "Team messages" });
    let top = 0;
    Object.defineProperties(list, { scrollHeight: { get: () => 5000 }, clientHeight: { get: () => 500 }, scrollTop: { get: () => top, set: value => { top = value; } } });
    top = 1000;
    fireEvent.scroll(list);
    messages = [...messages, message(3, "ada", ["bo"])];
    await slot.behavior.emitRealtime("team-changed", { environmentId: id });
    const more = await slot.findByRole("button", { name: "1 new message" });
    expect(top).toBe(1000);
    fireEvent.click(more);
    expect(top).toBe(5000);
    messages = [...messages, message(4, "ada", ["bo"])];
    await slot.behavior.emitRealtime("team-changed", { environmentId: id });
    await slot.findByText("Text 4");
    expect(slot.queryByRole("button", { name: /new message/ })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("names the writer once for messages in a row to the same readers, and again after a pause, a reply or another reader", async () => {
    const { slot } = await open(() => teamView({ messages: [
      message(1, "ada", ["bo"]), message(2, "ada", ["bo"]), message(3, "ada", ["bo"], { replyTo: 1 }), message(4, "ada", ["lead"]), message(5, "ada", ["lead"], { at: 400_000 }),
    ] }));
    const headed = [...slot.container.querySelectorAll("[data-message]")].map(row => row.querySelector("[data-letters]") !== null);
    expect(headed).toEqual([true, false, true, true, true]);
    // A screen reader and a reply still get the name of each message.
    expect(slot.getByRole("button", { name: "Reply to ada, message 2" })).toBeTruthy();
    slot.lifecycle.unmount();
  });
});

describe("Team tab: members and tasks", () => {
  it("shows 50 members in one list, those who need the user and those who work first, and finds one", async () => {
    const members = [member("lead"), ...Array.from({ length: 50 }, (_, index) => member(`m${String(index).padStart(2, "0")}`, { status: index === 49 ? "waiting-for-input" : index > 45 ? "working" : "idle" }))];
    const { slot } = await open(() => teamView({ members }), { removeTeamMember: () => ({ ok: true }) });
    fireEvent.click(slot.getByRole("button", { name: /^Members/ }));
    const rows = () => within(slot.getByRole("list", { name: "Members" })).getAllByRole("listitem");
    expect(rows()).toHaveLength(51);
    expect(rows().slice(0, 5).map(row => row.textContent!.slice(0, 3))).toEqual(["m49", "m46", "m47", "m48", "Lea"]);
    expect(rows()[4]!.textContent).toContain("Waiting for team");
    fireEvent.change(slot.getByRole("textbox", { name: "Search members" }), { target: { value: "m07" } });
    expect(rows()).toHaveLength(1);
    fireEvent.click(slot.getByRole("button", { name: "Open the thread of m07" }));
    expect(slot.inspection.navigateCalls).toContainEqual({ method: "toThread", threadId: "thread-m07" });
    slot.lifecycle.unmount();
  });

  it("removes a member only after a second click", async () => {
    const { slot, id, calls } = await open(() => teamView(), { removeTeamMember: () => ({ ok: true }) });
    fireEvent.click(slot.getByRole("button", { name: /^Members/ }));
    fireEvent.click(slot.getByRole("button", { name: /^bo/ }));
    fireEvent.click(slot.getByRole("button", { name: "Remove" }));
    expect(calls("removeTeamMember")).toEqual([]);
    expect(slot.getByText(/open tasks go back to the list/)).toBeTruthy();
    fireEvent.click(slot.getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(calls("removeTeamMember")).toEqual([{ environmentId: id, name: "bo" }]));
    slot.lifecycle.unmount();
  });

  it("adds the first member to a card without a team and keeps the form when that fails", async () => {
    let fail = true;
    const { slot, id, calls } = await open(() => teamView({ team: null, members: [], messages: [] }), {
      addTeamMembers: () => { if (fail) throw new Error("No place."); return { ok: true }; },
      getComposerDefaults: () => ({ providerId: "codex", model: "model-two", reasoningLevel: "high" }),
    });
    expect(slot.queryByRole("textbox", { name: "Message to the team" })).toBeNull();
    fireEvent.change(slot.getByRole("textbox", { name: "Name" }), { target: { value: "API tests" } });
    fireEvent.change(slot.getByRole("textbox", { name: "Responsibility" }), { target: { value: "Test the API" } });
    fireEvent.change(slot.getByRole("textbox", { name: /Groups/ }), { target: { value: "tests, review" } });
    fireEvent.click(slot.getByRole("button", { name: "Choose" }));
    await slot.findByTestId("bb-provider-model-picker");
    fireEvent.click(slot.getByRole("button", { name: "Add member" }));
    expect((await slot.findByRole("alert")).textContent).toContain("No place.");
    expect((slot.getByRole("textbox", { name: "Responsibility" }) as HTMLTextAreaElement).value).toBe("Test the API");
    fail = false;
    fireEvent.click(slot.getByRole("button", { name: "Add member" }));
    await slot.findByText("Added api-tests.");
    expect(calls("addTeamMembers").at(-1)).toEqual({ environmentId: id, members: [{ name: "api-tests", responsibility: "Test the API", groups: ["tests", "review"], providerId: "codex", model: "model-two", reasoningLevel: "high" }] });
    slot.lifecycle.unmount();
  });

  it("creates, gives and cancels a shared task and shows what it waits for", async () => {
    const task = { detail: null, result: null, createdBy: "lead", updatedAt: 1, needs: [] };
    const { slot, calls } = await open(() => teamView({ tasks: [
      { ...task, id: 1, title: "Schema", status: "claimed", assignee: "ada" }, { ...task, id: 2, title: "Client", status: "waiting", assignee: null, needs: [1] },
      { ...task, id: 3, title: "Old", status: "done", assignee: "bo" },
    ] }), { changeTeamTask: () => ({ ok: true }) });
    fireEvent.click(slot.getByRole("button", { name: /^Tasks/ }));
    expect(slot.getByText("Waiting · No one yet · waits for #1")).toBeTruthy();
    expect(slot.queryByText(/Old/)).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: /Client/ }));
    fireEvent.change(slot.getByRole("combobox", { name: "Give task 2 to" }), { target: { value: "bo" } });
    await waitFor(() => expect(calls("changeTeamTask")[0].change).toEqual({ action: "give", id: 2, to: "bo" }));
    await waitFor(() => expect((slot.getByRole("button", { name: "Cancel task" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(slot.getByRole("button", { name: "Cancel task" }));
    fireEvent.click(slot.getByRole("button", { name: "Cancel task" }));
    await waitFor(() => expect(calls("changeTeamTask")[1].change).toEqual({ action: "cancel", id: 2 }));
    fireEvent.click(slot.getByRole("button", { name: "New task" }));
    fireEvent.change(slot.getByRole("textbox", { name: "Task" }), { target: { value: "Docs" } });
    fireEvent.change(slot.getByRole("combobox", { name: "For" }), { target: { value: "ada" } });
    fireEvent.click(slot.getByRole("checkbox", { name: "#1 Schema" }));
    fireEvent.click(slot.getByRole("button", { name: "Create task" }));
    await waitFor(() => expect(calls("changeTeamTask")[2].change).toEqual({ action: "create", title: "Docs", for: "ada", needs: [1] }));
    slot.lifecycle.unmount();
  });

  it("releases a task for the user, and ends it with a result that a failure does not clear", async () => {
    let fail = true;
    const { slot, id, calls } = await open(() => teamView({ tasks: [{ id: 4, title: "Choose a name", detail: null, status: "claimed", assignee: "user", needs: [], createdBy: "ada", result: null, updatedAt: 1 }] }),
      { changeTeamTask: ({ change }) => { if (change.action === "done" && fail) throw new Error("The host is away."); return { ok: true }; } });
    fireEvent.click(slot.getByRole("button", { name: /^Tasks/ }));
    fireEvent.click(slot.getByRole("button", { name: /Choose a name/ }));
    expect((slot.getByRole("combobox", { name: "Give task 4 to" }) as HTMLSelectElement).selectedOptions[0]!.textContent).toBe("You");
    fireEvent.click(slot.getByRole("button", { name: "Release" }));
    await waitFor(() => expect(calls("changeTeamTask")).toEqual([{ environmentId: id, change: { action: "release", id: 4 } }]));
    await waitFor(() => expect((slot.getByRole("button", { name: "Done" }) as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(slot.getByRole("button", { name: "Done" }));
    fireEvent.change(slot.getByRole("textbox", { name: "Result (optional)" }), { target: { value: "Treelanes" } });
    fireEvent.click(slot.getByRole("button", { name: "Mark as done" }));
    await slot.findByText("The host is away.");
    expect((slot.getByRole("textbox", { name: "Result (optional)" }) as HTMLTextAreaElement).value).toBe("Treelanes");
    fail = false;
    fireEvent.click(slot.getByRole("button", { name: "Mark as done" }));
    await waitFor(() => expect(calls("changeTeamTask")).toHaveLength(3));
    expect(calls("changeTeamTask")[2].change).toEqual({ action: "done", id: 4, result: "Treelanes" });
    slot.lifecycle.unmount();
  });

  it("reads an earlier team without any way to change it", async () => {
    const earlier = [{ id: 1, title: "Build the API", stage: "tdd" }];
    const { slot } = await open(() => (input: any) => input.teamId
      ? teamView({ team: { id: 1, title: "Build the API", stage: "tdd", current: false }, earlier })
      : teamView({ team: null, earlier, members: [], messages: [] }));
    fireEvent.change(slot.getByRole("combobox", { name: "Team to show" }), { target: { value: "1" } });
    await slot.findByText("Text 1");
    expect(slot.queryByRole("textbox", { name: "Message to the team" })).toBeNull();
    expect(slot.queryByRole("button", { name: /^Reply/ })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: /^Members/ }));
    expect(slot.queryByRole("button", { name: "Add" })).toBeNull();
    fireEvent.click(slot.getByRole("button", { name: /^bo/ }));
    expect(slot.queryByRole("button", { name: "Remove" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("opens the newest team when the card has no step that can take one", async () => {
    const { slot } = await open(() => () => teamView({ team: { id: 2, title: "Review", stage: "quality", current: false }, canStart: false,
      earlier: [{ id: 2, title: "Review", stage: "quality" }, { id: 1, title: "Build the API", stage: "tdd" }] }));
    await slot.findByText("Text 1");
    expect((slot.getByRole("combobox", { name: "Team to show" }) as HTMLSelectElement).value).toBe("2");
    expect(slot.queryByRole("option", { name: "This step" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("shows the harness and model of each member, and no search for a short list", async () => {
    const { slot } = await open(() => teamView());
    fireEvent.click(slot.getByRole("button", { name: /^Members/ }));
    const ada = within(slot.getByRole("button", { name: /^ada/ }));
    expect([ada.getByText("Working"), ada.getByRole("img", { name: "Claude Code" }), ada.getByText("model-one")]).toHaveLength(3);
    expect(slot.queryByRole("textbox", { name: "Search members" })).toBeNull();
    slot.lifecycle.unmount();
  });

  it("says how many tasks are done, and opens the ended ones when no other task is left", async () => {
    const task = (id: number, status: string) => ({ id, title: `Task ${id}`, detail: null, status, assignee: null, needs: [], result: null, createdBy: "lead", createdAt: id, updatedAt: id });
    let tasks = [task(1, "done"), task(2, "claimed"), task(3, "cancelled")];
    const { slot, id } = await open(() => teamView({ tasks: tasks as never }));
    fireEvent.click(slot.getByRole("button", { name: /^Tasks/ }));
    expect(slot.getByText("1 of 2 done")).toBeTruthy();
    expect(slot.queryByText("Task 1", { exact: false })).toBeNull();
    tasks = [task(1, "done"), task(2, "done"), task(3, "cancelled")];
    await slot.behavior.emitRealtime("team-changed", { environmentId: id });
    await slot.findByText("2 of 2 done");
    expect(within(slot.getByRole("list", { name: "Ended tasks" })).getAllByRole("listitem")).toHaveLength(3);
    slot.lifecycle.unmount();
  });
});

describe("Worktree Card with a team", () => {
  const thread = (id: string, over = {}) => ({ id, title: id, status: "idle" as const, updatedAt: 1, parentThreadId: null, hasPendingInteraction: false, canSettle: true, isMember: false, ...over });
  async function board(team: unknown, threads: ReturnType<typeof thread>[]) {
    const app = await loadPluginApp(() => import("./app"));
    const slot = renderSlot(app.navPanels[0]!, { subPath: "" }, {
      rpc: { getTeam: () => teamView(), getBoard: () => ({ stages: [...STAGES], cards: [{ environmentId: `env-${++count}`, projectId: "project", projectName: "Project", worktreeName: "work", branchName: "feat/work", stage: "tdd",
        note: null, status: "active", hasPendingInteraction: false, updatedAt: 2, stageUpdatedAt: 1, pendingThreadStart: null, team, threads }] }) } as any,
      context: { projectId: "project", threadId: null },
    });
    await slot.findByRole("button", { name: "Open work" });
    return slot;
  }

  it("folds the threads of 50 members but shows the lead and each member that needs the user", async () => {
    const names = Array.from({ length: 50 }, (_, index) => `m${index}`);
    const slot = await board({ members: 50, working: 3, waitingForTeam: true }, [
      ...names.map(name => thread(name, { isMember: true, ...(name === "m5" ? { status: "error" } : name === "m6" ? { hasPendingInteraction: true } : {}) })), thread("lead-thread")]);
    expect(slot.getAllByRole("button", { name: /^Settle/ }).map(button => button.getAttribute("aria-label"))).toEqual(["Settle m5", "Settle m6", "Settle lead-thread"]);
    fireEvent.click(slot.getByRole("button", { name: "48 member threads" }));
    expect(slot.getAllByRole("button", { name: /^Settle/ })).toHaveLength(51);
    // The card opens the lead, not the member that changed last.
    fireEvent.click(slot.getByRole("button", { name: "Open work" }));
    expect((await slot.findByTestId("bb-thread-chat")).getAttribute("data-thread-id")).toBe("lead-thread");
    slot.lifecycle.unmount();
  });

  it("opens the Team tab from the card and goes back to the thread", async () => {
    const slot = await board({ members: 2, working: 1, waitingForTeam: true }, [thread("lead-thread"), thread("m1", { isMember: true }), thread("m2", { isMember: true })]);
    const button = slot.getByRole("button", { name: "Team of work" });
    expect(button.textContent).toBe("2 members, 1 workingWaiting for team");
    expect(slot.queryByRole("button", { name: /member threads/ })).toBeNull();
    fireEvent.click(button);
    await slot.findByRole("region", { name: "Team" });
    fireEvent.click(slot.getByRole("button", { name: "Thread" }));
    expect(slot.getByTestId("bb-thread-chat").getAttribute("data-thread-id")).toBe("lead-thread");
    slot.lifecycle.unmount();
  });

  it("gives a card without a team only a button to open the tab", async () => {
    const slot = await board(null, [thread("one")]);
    expect(slot.queryByText(/working/)).toBeNull();
    await act(async () => { fireEvent.click(slot.getByRole("button", { name: "Team of work" })); });
    expect(slot.getByRole("region", { name: "Team" })).toBeTruthy();
    slot.lifecycle.unmount();
  });
});
