// @vitest-environment jsdom

import { loadPluginApp, renderSlot } from "@get-bb/plugin-sdk/testing/app";
import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it } from "vitest";
import { CAPTAIN_CHANGED, type CaptainRequestView, type CaptainView } from "./captain-contract";

const request = (id: number, title: string, over: Partial<CaptainRequestView> = {}): CaptainRequestView => ({
  id, kind: "question", item: null, title, body: `About **${title}**`, options: [{ label: "Admins", detail: "Only admins see it", recommended: true }, { label: "Everyone" }],
  pullRequest: null, status: "open", answer: null, note: null, createdAt: Date.now() - 5 * 3_600_000, endedAt: null, ...over,
});
const merge = (id: number, over: Partial<CaptainRequestView> = {}) => request(id, "Merge #41: Rate limits", { kind: "merge", options: [], body: "Checks are green.",
  item: { id: 7, name: "rate-limits", title: "Rate limits", kind: "card", threadId: "thread-rate" },
  pullRequest: { number: 41, url: "https://github.com/acme/web/pull/41", title: "Rate limits", checks: "passing", headSha: "abcdef1234567890" }, ...over });
const view = (requests: CaptainRequestView[], over: Partial<CaptainView> = {}): CaptainView => ({
  id: 1, threadId: "captain", projectId: "project", name: "Platform", color: 2, paused: false, status: "idle", needsYou: requests.length, purpose: "Own billing.", maxRunning: 3, running: 0, requests, crew: [],
  documents: { plan: { text: "", revision: 0, updatedAt: null }, rules: { text: "", revision: 0, updatedAt: null }, crewRules: { text: "", revision: 0, updatedAt: null } }, ...over,
});
type Calls = Record<string, (input: any) => unknown>;
let count = 0;

/** The banner above the composer of a thread. `now` is what the server has. */
async function open(now: CaptainView | null, rpc: Calls = {}, threadId = `captain-${++count}`) {
  const app = await loadPluginApp(() => import("./app"));
  const banner = app.composerCustomizations.flatMap(item => item.banners ?? []).find(item => item.id === "needs-you")!;
  const server = { view: now };
  /** Takes a request away, as the server does when it ends. */
  const end = (id: number, over: Partial<CaptainRequestView> = {}) => {
    const ended = server.view!.requests.find(item => item.id === id)!;
    server.view = { ...server.view!, requests: server.view!.requests.filter(item => item.id !== id) };
    return { ...ended, ...over };
  };
  const slot = renderSlot({ component: banner.component } as never, {}, {
    composer: { scope: { kind: "thread", threadId } },
    rpc: { getCaptain: () => server.view && { ...server.view, threadId },
      answerCaptainRequest: ({ requestId }: any) => ({ accepted: true, request: end(requestId, { status: "answered" }) }),
      dismissCaptainRequest: ({ requestId }: any) => ({ accepted: true, request: end(requestId, { status: "dismissed" }) }), ...rpc } as any,
  });
  await waitFor(() => expect(slot.inspection.rpcCalls.length).toBeGreaterThan(0));
  if (now?.requests.length) await waitFor(() => expect(slot.container.textContent).not.toBe(""));
  else await act(async () => { await new Promise(done => setTimeout(done, 20)); });
  return { slot, server, end, threadId, change: () => slot.behavior.emitRealtime(CAPTAIN_CHANGED, { threadId }),
    calls: (method: string) => slot.inspection.rpcCalls.filter(call => call.method === method).map(call => call.input as any) };
}
type Opened = Awaited<ReturnType<typeof open>>;
const card = (slot: Opened["slot"]) => within(slot.getByRole("region", { name: "Needs you" }));
const title = (slot: Opened["slot"]) => card(slot).getByRole("heading").textContent;
const button = (slot: Opened["slot"], name: string | RegExp) => card(slot).getByRole("button", { name }) as HTMLButtonElement;

beforeEach(() => window.localStorage.clear());

describe("Needs you card: what it shows", () => {
  it("shows nothing on a thread that is no Captain, and nothing when nothing needs the user", async () => {
    for (const now of [null, view([])]) {
      const { slot } = await open(now);
      expect(slot.container.textContent).toBe("");
      expect(slot.container.querySelector("section, button")).toBeNull();
      slot.lifecycle.unmount();
    }
  });

  it("shows the oldest request with its place, age, body, numbered options and one Recommended", async () => {
    const { slot } = await open(view([request(1, "Pick who sees it"), request(2, "Pick a day")]));
    expect(title(slot)).toBe("Pick who sees it");
    expect(card(slot).getByText("1 of 2")).toBeTruthy();
    expect(card(slot).getByText("5h ago")).toBeTruthy();
    const options = within(card(slot).getByRole("group", { name: "Options" })).getAllByRole("button");
    expect(options.map(option => option.textContent)).toEqual(["1AdminsRecommendedOnly admins see it", "2Everyone"]);
    slot.lifecycle.unmount();
  });
});

const key = (target: HTMLElement, name: string, over = {}) => fireEvent.keyDown(target, { key: name, ...over });
const own = (slot: Opened["slot"]) => card(slot).getByRole("textbox") as HTMLTextAreaElement;
const option = (slot: Opened["slot"], name: RegExp) => button(slot, name);

describe("Needs you card: answers", () => {
  it("sends one answer with a digit and Enter, and then goes away", async () => {
    const { slot, calls } = await open(view([request(1, "Pick who sees it")]));
    expect(button(slot, "Send").disabled).toBe(true);
    option(slot, /Admins/).focus();
    key(document.activeElement as HTMLElement, "2");
    expect(option(slot, /Everyone/).getAttribute("aria-pressed")).toBe("true");
    key(document.activeElement as HTMLElement, "Enter");
    await waitFor(() => expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull());
    expect(calls("answerCaptainRequest")).toEqual([{ requestId: 1, option: 1 }]);
    slot.lifecycle.unmount();
  });

  it("moves with the arrow keys, and the first Enter on an option picks it and does not send it", async () => {
    const { slot, calls } = await open(view([request(1, "Pick who sees it")]));
    option(slot, /Admins/).focus();
    key(document.activeElement as HTMLElement, "ArrowDown");
    expect(document.activeElement).toBe(option(slot, /Everyone/));
    key(document.activeElement as HTMLElement, "Enter");
    expect(option(slot, /Everyone/).getAttribute("aria-pressed")).toBe("true");
    expect(calls("answerCaptainRequest")).toEqual([]);
    key(document.activeElement as HTMLElement, "ArrowUp");
    expect(document.activeElement).toBe(option(slot, /Admins/));
    slot.lifecycle.unmount();
  });

  it("sends the user's own text, where digits are text and Shift+Enter is a new line", async () => {
    const { slot, calls } = await open(view([request(1, "Pick who sees it")]));
    key(own(slot), "1");
    expect(option(slot, /Admins/).getAttribute("aria-pressed")).toBe("false");
    fireEvent.change(own(slot), { target: { value: "Only me" } });
    key(own(slot), "Enter", { shiftKey: true });
    expect(calls("answerCaptainRequest")).toEqual([]);
    key(own(slot), "Enter");
    await waitFor(() => expect(calls("answerCaptainRequest")).toEqual([{ requestId: 1, text: "Only me" }]));
    slot.lifecycle.unmount();
  });

  it("takes a pick back with a second click, so that only the text goes out", async () => {
    const { slot, calls } = await open(view([request(1, "Pick who sees it")]));
    fireEvent.click(option(slot, /Admins/));
    fireEvent.change(own(slot), { target: { value: "Nobody yet" } });
    fireEvent.click(option(slot, /Admins/));
    fireEvent.click(button(slot, "Send"));
    await waitFor(() => expect(calls("answerCaptainRequest")).toEqual([{ requestId: 1, text: "Nobody yet" }]));
    slot.lifecycle.unmount();
  });

  it("with several requests, Enter saves and opens the next, and Cmd+Enter sends the saved answers together", async () => {
    const { slot, calls } = await open(view([request(1, "First"), request(2, "Second"), request(3, "Third")]));
    option(slot, /Admins/).focus();
    key(document.activeElement as HTMLElement, "1");
    key(document.activeElement as HTMLElement, "Enter");
    expect(title(slot)).toBe("Second");
    expect(calls("answerCaptainRequest")).toEqual([]);
    // The keyboard goes on in the next card.
    await waitFor(() => expect(document.activeElement).toBe(option(slot, /Admins/)));
    key(document.activeElement as HTMLElement, "2");
    key(document.activeElement as HTMLElement, "Enter", { metaKey: true });
    await waitFor(() => expect(title(slot)).toBe("Third"));
    expect(calls("answerCaptainRequest")).toEqual([{ requestId: 1, option: 0 }, { requestId: 2, option: 1 }]);
    expect(card(slot).getByText("1 of 1")).toBeTruthy();
    slot.lifecycle.unmount();
  });

  it("sends only the open answer with Send this one now", async () => {
    const { slot, calls } = await open(view([request(1, "First"), request(2, "Second")]));
    fireEvent.click(option(slot, /Admins/));
    fireEvent.click(button(slot, /Save & next/));
    fireEvent.click(option(slot, /Everyone/));
    fireEvent.click(button(slot, "Send this one now"));
    await waitFor(() => expect(title(slot)).toBe("First"));
    expect(calls("answerCaptainRequest")).toEqual([{ requestId: 2, option: 1 }]);
    expect(option(slot, /Admins/).getAttribute("aria-pressed")).toBe("true");
    slot.lifecycle.unmount();
  });

  it("keeps the answer and says why when a send fails", async () => {
    let fail = true;
    const { slot, calls } = await open(view([request(1, "First")]), { answerCaptainRequest: ({ requestId }) => { if (fail) throw new Error("The server is away."); return { accepted: true, request: request(requestId, "First", { status: "answered" }) }; } });
    fireEvent.change(own(slot), { target: { value: "My long answer" } });
    fireEvent.click(button(slot, "Send"));
    expect((await slot.findByRole("alert")).textContent).toBe("“First” was not sent: The server is away.");
    expect(own(slot).value).toBe("My long answer");
    fail = false;
    fireEvent.click(button(slot, "Send"));
    await waitFor(() => expect(calls("answerCaptainRequest").length).toBe(2));
    slot.lifecycle.unmount();
  });
});

describe("Needs you card: other screens and reloads", () => {
  it("says that an answer came second, with the one that counts", async () => {
    let end: Opened["end"];
    const opened = await open(view([request(1, "Pick a day")]), { answerCaptainRequest: ({ requestId }) => ({ accepted: false, request: end(requestId, { status: "answered", answer: "Friday" }) }) });
    end = opened.end;
    fireEvent.click(option(opened.slot, /Admins/));
    fireEvent.click(button(opened.slot, "Send"));
    expect((await opened.slot.findByRole("status")).textContent).toBe("“Pick a day” already had an answer: Friday. That one counts.");
    expect(opened.slot.queryByRole("region", { name: "Needs you" })).toBeNull();
    fireEvent.click(opened.slot.getByRole("button", { name: "Close this message" }));
    expect(opened.slot.container.textContent).toBe("");
    opened.slot.lifecycle.unmount();
  });

  it("says that a request closed under an answer that the user had not sent", async () => {
    const { slot, end, change } = await open(view([request(1, "Pick a day"), request(2, "Second")]));
    fireEvent.change(own(slot), { target: { value: "Mon" } });
    end(1);
    change();
    expect((await slot.findByRole("status")).textContent).toBe("“Pick a day” is closed. Talk shows what counts.");
    expect(title(slot)).toBe("Second");
    slot.lifecycle.unmount();
  });

  it("keeps the open request and its answer after the card mounts again and after a reload", async () => {
    const requests = [request(1, "First"), request(2, "Second"), request(3, "Third")];
    const first = await open(view(requests));
    fireEvent.click(button(first.slot, "Next request"));
    fireEvent.change(own(first.slot), { target: { value: "Half" } });
    first.slot.lifecycle.unmount();
    const again = await open(view(requests), {}, first.threadId);
    expect(title(again.slot)).toBe("Second");
    expect(own(again.slot).value).toBe("Half");
    again.slot.lifecycle.unmount();
    // A reload has no memory but the browser's storage.
    const saved = JSON.parse(window.localStorage.getItem(`treelanes.needs-you.${first.threadId}`)!);
    window.localStorage.setItem("treelanes.needs-you.reloaded", JSON.stringify(saved));
    const reloaded = await open(view(requests), {}, "reloaded");
    expect(title(reloaded.slot)).toBe("Second");
    expect(own(reloaded.slot).value).toBe("Half");
    reloaded.slot.lifecycle.unmount();
  });

  it("goes to the previous and the next request, around the end", async () => {
    const { slot } = await open(view([request(1, "First"), request(2, "Second")]));
    fireEvent.click(button(slot, "Previous request"));
    expect(title(slot)).toBe("Second");
    fireEvent.click(button(slot, "Next request"));
    expect(title(slot)).toBe("First");
    slot.lifecycle.unmount();
  });

  it("folds to a pill with the count, and a request opened from the pane unfolds it", async () => {
    const { openRequest } = await import("./captain-desk");
    const { slot, threadId } = await open(view([request(1, "First"), request(2, "Second")]));
    fireEvent.click(button(slot, "Fold"));
    expect(slot.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(slot.getByRole("button", { name: "2 need you: First" })).toBeTruthy();
    act(() => openRequest(threadId, 2));
    expect(title(slot)).toBe("Second");
    slot.lifecycle.unmount();
  });
});

describe("Needs you card: other requests", () => {
  it("dismisses a request and shows the next one", async () => {
    const { slot, calls } = await open(view([request(1, "First"), request(2, "Second")]));
    fireEvent.click(button(slot, "Dismiss"));
    await waitFor(() => expect(title(slot)).toBe("Second"));
    expect(calls("dismissCaptainRequest")).toEqual([{ requestId: 1 }]);
    slot.lifecycle.unmount();
  });

  it("merges the pull request and commit that the user sees, only by the Merge button", async () => {
    let end: Opened["end"];
    const opened = await open(view([merge(4)]), { mergeCaptainRequest: ({ requestId }) => ({ accepted: true, request: end(requestId, { status: "merged" }) }) });
    end = opened.end;
    const { slot, calls } = opened;
    expect(card(slot).getByRole("link", { name: /#41/ }).getAttribute("href")).toBe("https://github.com/acme/web/pull/41");
    expect(card(slot).getByText(/checks pass/).textContent).toContain("abcdef1");
    key(slot.getByRole("region", { name: "Needs you" }), "Enter");
    key(slot.getByRole("region", { name: "Needs you" }), "Enter", { metaKey: true });
    expect(calls("mergeCaptainRequest")).toEqual([]);
    fireEvent.click(button(slot, "Merge #41"));
    expect((await slot.findByRole("status")).textContent).toBe("Merged #41: Rate limits.");
    expect(calls("mergeCaptainRequest")).toEqual([{ requestId: 4, number: 41, headSha: "abcdef1234567890" }]);
    slot.lifecycle.unmount();
  });

  it("keeps a merge request open with GitHub's words, and asks again after a new commit", async () => {
    let answer = (): unknown => ({ accepted: true, request: merge(4, { note: "GitHub: a review is required." }) });
    const { slot, server, calls } = await open(view([merge(4)]), { mergeCaptainRequest: () => { const result = answer() as { request: CaptainRequestView }; server.view = { ...server.view!, requests: [result.request] }; return result; } });
    fireEvent.click(button(slot, "Merge #41"));
    await card(slot).findByText("GitHub: a review is required.");
    answer = () => ({ accepted: false, request: merge(4, { note: "New commits came after this question.", pullRequest: { ...merge(4).pullRequest!, headSha: "999999900000" } }) });
    await waitFor(() => expect(button(slot, "Merge #41").disabled).toBe(false));
    fireEvent.click(button(slot, "Merge #41"));
    await card(slot).findByText("New commits came after this question.");
    await waitFor(() => expect(card(slot).getByText(/9999999/)).toBeTruthy());
    await waitFor(() => expect(button(slot, "Merge #41").disabled).toBe(false));
    fireEvent.click(button(slot, "Merge #41"));
    await waitFor(() => expect(calls("mergeCaptainRequest").map(call => call.headSha)).toEqual(["abcdef1234567890", "abcdef1234567890", "999999900000"]));
    slot.lifecycle.unmount();
  });

  it("says what changed when the branch has another pull request, and goes on to the new question", async () => {
    let end: Opened["end"];
    const { slot, ...opened } = await open(view([merge(4), merge(6, { title: "Merge #52: Rate limits", pullRequest: { ...merge(4).pullRequest!, number: 52 } })]), {
      mergeCaptainRequest: ({ requestId }) => ({ accepted: false, request: end(requestId, { status: "withdrawn", note: "The branch now has pull request #52." }) }) });
    end = opened.end;
    fireEvent.click(button(slot, "Merge #41"));
    expect((await slot.findByRole("status")).textContent).toBe("The branch now has pull request #52.");
    await waitFor(() => expect(title(slot)).toBe("Merge #52: Rate limits"));
    slot.lifecycle.unmount();
  });

  it("does not take another press or an answer while a merge runs", async () => {
    const { slot } = await open(view([merge(4, { status: "merging" })]));
    expect(button(slot, "Merging…").disabled).toBe(true);
    expect(button(slot, "Dismiss").disabled).toBe(true);
    slot.lifecycle.unmount();
  });

  it("names the Crew item that asks, and opens its thread beside the Captain", async () => {
    const { slot } = await open(view([merge(4), request(-5, "Invite teammates asks in its thread", { kind: "thread", options: [], item: { id: 5, name: "invite", title: "Invite teammates", kind: "thread", threadId: "thread-5" } })]));
    fireEvent.click(button(slot, "Rate limits"));
    fireEvent.click(button(slot, "Next request"));
    expect(card(slot).queryByRole("textbox")).toBeNull();
    expect(card(slot).queryByRole("button", { name: "Dismiss" })).toBeNull();
    fireEvent.click(button(slot, "Open thread"));
    expect(slot.inspection.navigateCalls).toMatchObject(["thread-rate", "thread-5"].map(threadId => ({ threadId, options: { split: true } })));
    slot.lifecycle.unmount();
  });

  it("tries a Crew item again from its problem", async () => {
    const item = { id: 9, name: "csv", title: "CSV export", kind: "card" as const, threadId: null };
    const { slot, calls } = await open(view([request(1, "CSV export did not start", { kind: "problem", options: [], item })], { crew: [{ ...item, state: "failed" } as never] }), { changeCrewItem: () => ({ ok: true }) });
    fireEvent.click(button(slot, "Try again"));
    await waitFor(() => expect(calls("changeCrewItem")).toEqual([{ captainId: 1, itemId: 9, change: "retry" }]));
    slot.lifecycle.unmount();
  });
});
