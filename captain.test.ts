import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { ProviderInfo, ThreadEventRow } from "@get-bb/plugin-sdk";
import type { CaptainTalk, CaptainView } from "./captain-contract";
import plugin from "./server";
import { makeWorkspaceSdk, shippedSkills } from "./test-workspace";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { vi.useRealTimers(); for (const dispose of disposals.splice(0)) await dispose(); });

/** A row of bb--github-pr-status for the worktree of a card. */
const pull = (number: number, state = "open", checks = "passing", mergeable = "mergeable") => ({ outcome: "available", pullRequest: { number, title: `Change ${number}`, url: `https://github.test/pull/${number}`,
  state, headRefName: "feature/review", checks: { state: checks }, mergeability: { state: mergeable }, attention: "none" } });

/** Two projects and their threads. A spawned or messaged thread is active until idle() ends its turn. */
async function crewHost(settings: Record<string, unknown> = {}) {
  const snapshot = makeWorkspaceSdk({ files: { "src/file.ts": { content: "new" } } });
  type Row = ReturnType<typeof makeThreadResponse> & { hasPendingInteraction?: boolean; environmentWorkspaceDisplayKind: string; environmentName: string; environmentBranchName: string };
  const make = (id: string, more: object = {}) => ({ ...makeThreadResponse({ id, projectId: "home", parentThreadId: null, status: "idle" }), providerId: "codex", title: id, environmentId: "checkout-home", environmentName: "test",
    environmentBranchName: "feature/review", environmentWorkspaceDisplayKind: "other", ...more }) as Row;
  const threads = [make("plain")];
  const spawns: Array<Record<string, unknown> & { prompt: string; title: string; projectId: string; environment: { type: string; hostId?: string; workspace?: { type: string } } }> = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const requests: Record<string, Array<Record<string, unknown>>> = {};
  const pulls: Record<string, unknown> = {};
  const said: Record<string, string> = {};
  const fail = { spawn: "" as "" | "lost" | "refused", send: "" as "" | "lost" | "refused", project: "" };
  const hook: { spawn?: () => Promise<unknown> } = {};
  const find = (id: string) => { const row = threads.find(thread => thread.id === id); if (!row) throw Object.assign(new Error("Thread not found"), { status: 404 }); return row; };
  const { bb, harness } = createFakePluginHost({
    pluginId: "treelanes", agentSkillIds: shippedSkills, settings: { ...settings },
    sdk: {
      providers: { list: async () => [], models: async () => ({ modelLoadError: null, permissionCeiling: "auto", selectedOnlyModels: [],
        providers: ["codex", "claude-code"].map(id => ({ id, available: true } as ProviderInfo)),
        models: ["small", "large"].map(model => ({ id: model, model, displayName: model, description: "", isDefault: model === "large", defaultReasoningEffort: "low" as const,
          supportedReasoningEfforts: [{ reasoningEffort: "low" as const, description: "" }] })) }) },
      skills: { list: async () => ({ skills: [] }) },
      threads: {
        get: async ({ threadId }) => find(threadId),
        list: async ({ projectId, archived = false, offset = 0, limit = 100 } = {}) => threads.filter(thread => Boolean(thread.archivedAt) === archived && !thread.deletedAt && (!projectId || thread.projectId === projectId)).slice(offset, offset + limit),
        update: async ({ threadId, title }) => Object.assign(find(threadId), { title }),
        output: async ({ threadId }) => ({ output: said[threadId] ?? null }),
        interactions: { list: async ({ threadId }) => find(threadId).hasPendingInteraction ? [{ id: "ask" }] as never : [] }, queuedMessages: { list: async () => [] },
        events: { list: async ({ threadId, types }) => [...[...requests[threadId] ?? []].reverse(), { id: "end", type: "turn/completed", createdAt: 0, data: { status: "completed" } }]
          .filter(event => !types || types.includes(event.type as never)) as unknown as ThreadEventRow[] },
        defaultExecutionOptions: async () => ({ model: "small", reasoningLevel: "low", permissionMode: "auto", source: "client/turn/start" }),
        send: async request => {
          if (fail.send === "refused") throw new Error("Host is away");
          const text = request.input!.map(part => part.type === "text" ? part.text : "").join("");
          sends.push({ threadId: request.threadId, text });
          write(request.threadId, text, { originPluginId: "treelanes" });
          find(request.threadId).status = "active";
          if (fail.send === "lost") { fail.send = ""; throw new Error("Response lost"); }
          return { ok: true };
        },
        retry: async ({ threadId }: { threadId: string }) => { find(threadId).status = "active"; return { ok: true } as never; },
        spawn: async request => {
          await hook.spawn?.();
          if (fail.spawn === "refused") throw new Error("No such model");
          spawns.push(request as never);
          const { environment, projectId = "home" } = request as never as typeof spawns[number] & { environment: { environmentId?: string } };
          const worktree = environment.workspace?.type === "managed-worktree";
          const thread = make(`thread-${spawns.length}`, { projectId, title: request.title, parentThreadId: request.parentThreadId ?? null, providerId: request.providerId ?? "codex", status: "active",
            environmentId: environment.environmentId ?? (worktree ? `tree-${spawns.length}` : `checkout-${projectId}`), ...(worktree || environment.environmentId ? { environmentWorkspaceDisplayKind: "managed-worktree" } : {}) });
          threads.push(thread);
          if (fail.spawn === "lost") { fail.spawn = ""; throw new Error("Response lost"); }
          return thread;
        },
      },
      files: snapshot.sdk.files,
      environments: { ...snapshot.sdk.environments, get: async ({ environmentId }: { environmentId: string }) => ({ ...await snapshot.sdk.environments.get({ environmentId }), id: environmentId,
        projectId: threads.find(thread => thread.environmentId === environmentId)?.projectId ?? "home", isWorktree: environmentId.startsWith("tree") }) } as never,
      projects: { list: async () => ["home", "other"].map(id => ({ id, name: `Project ${id}` })), get: async ({ projectId }: { projectId: string }) => {
        if (fail.project === projectId) throw Object.assign(new Error("Project not found"), { status: 404 });
        return { id: projectId, sources: [{ hostId: `host-${projectId}`, isDefault: true }] };
      } } as never,
      plugins: { callRpc: async (args: { pluginId: string; method: string; input: { keys?: string[]; environmentId?: string }; outputSchema: { parse(value: unknown): unknown } }) => {
        if (args.pluginId !== "bb--github-pr-status") return snapshot.sdk.plugins.callRpc(args as never);
        if (args.method === "merge") { pulls[args.input.environmentId!] = pull(41, "merged"); return { message: "Pull request merge started" }; }
        return args.outputSchema.parse(Object.fromEntries((args.input.keys ?? []).map(key => [key, pulls[key] ?? { outcome: "absent" }])));
      } } as never,
    },
  });
  let host = harness;
  let live = bb;
  let clock = Date.now();
  const write = (threadId: string, text: string, data: object = {}) => (requests[threadId] ??= []).push({ id: `request-${clock = Math.max(clock, Date.now()) + 1}`, type: "client/turn/requested", createdAt: clock,
    data: { initiator: "user", requestId: `request-${clock}`, originPluginId: null, input: [{ type: "text", text }], ...data } });
  disposals.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const emit = (event: string, threadId: string, more: object = {}) => host.behavior.emitThreadEvent(event as "thread.active", { thread: find(threadId), ...more } as never);
  const api = {
    threads, spawns, sends, pulls, said, fail, hook, emit, find, write, snapshot, logs: harness.inspection.logEntries,
    db: () => live.storage.database(),
    rpc: <T = Record<string, unknown>>(method: string, input: object = {}) => host.behavior.callRpc(method as never, input as never) as Promise<T>,
    tool: async (threadId: string, name: string, input: unknown = {}) => JSON.parse(await host.behavior.callAgentTool(`treelanes_${name}`, input, { threadId, projectId: "home" }) as string),
    async cli(threadId: string, ...args: string[]) {
      const { exitCode, stdout, stderr } = await host.behavior.runCli(args, { threadId, projectId: "home" } as never);
      if (exitCode) throw new Error(stderr);
      return JSON.parse(stdout!);
    },
    async idle(threadId: string, text = "Turn ended.") { find(threadId).status = "idle"; said[threadId] = text; await emit("thread.idle", threadId, { lastAssistantText: text }); },
    reconcile: () => host.behavior.runSchedule("reconcile-worktrees"),
    sentTo: (id: string) => sends.filter(send => send.threadId === id).map(send => send.text),
    started: (title: string) => threads.find(thread => thread.title === title)!,
    async reload() { const next = await harness.lifecycle.reload(plugin); host = next.harness as never; live = next.bb; disposals.push(() => next.harness.lifecycle.dispose()); },
    /** The saved state at a later time: no test waits for a pause. */
    later() { for (const line of ["UPDATE team_deliveries SET next_attempt_at = 0", "UPDATE captain_crew SET claimed_at = 0", "UPDATE worktree_thread_retries SET claimed_at = claimed_at - 31000"]) api.db().prepare(line).run(); },
  };
  return api;
}
type Host = Awaited<ReturnType<typeof crewHost>>;

/** A host with an idle Captain. */
async function withCaptain(options: { maxRunning?: number; settings?: Record<string, unknown> } = {}) {
  const t = await crewHost(options.settings);
  const { threadId } = await t.rpc<{ threadId: string }>("createCaptain", { name: "Billing", purpose: "Keep the exports healthy", projectId: "home" });
  await t.idle(threadId);
  const view = async () => (await t.rpc<CaptainView | null>("getCaptain", { threadId }))!;
  if (options.maxRunning) await t.rpc("updateCaptain", { captainId: (await view()).id, maxRunning: options.maxRunning });
  return { ...t, captain: threadId, view, act: (action: object) => t.tool(threadId, "captain", { do: action }), start: (...items: object[]) => t.tool(threadId, "captain", { do: { action: "start", items } }),
    states: async () => Object.fromEntries((await view()).crew.map(item => [item.name, item.state])), talk: () => view().then(({ id }) => t.rpc<CaptainTalk>("getCaptainTalk", { captainId: id })) };
}
const loose = (name: string, more: object = {}) => ({ name, title: `Look at ${name}`, kind: "thread", brief: `Find out about ${name}.`, ...more });
const card = (name: string, more: object = {}) => ({ name, title: `Build ${name}`, kind: "card", brief: `Build the ${name}.`, ...more });
const task = { outcome: "Build it", scope: ["src"], decisions: [], requiredChecks: ["npm test"], allowedActions: ["Edit"] };
/** A started Crew card whose orchestrator registered its task. */
async function designCard(t: Awaited<ReturnType<typeof withCaptain>>, name: string, more: object = {}) {
  await t.start(card(name, more));
  const thread = t.started(`Build ${name}`);
  await t.tool(thread.id, "deliver", { task });
  return thread;
}
const setCard = (t: Host, environmentId: string, stage: string, owner: string | null = null) =>
  t.db().prepare("UPDATE worktree_cards SET stage = ?, owner_thread_id = ?, updated_at = updated_at + 1 WHERE environment_id = ?").run(stage, owner, environmentId);

describe("a Captain", () => {
  it("starts in the project's checkout, with its own tools, and keeps its name, limit and documents", async () => {
    const t = await withCaptain();
    expect(t.spawns[0]).toMatchObject({ projectId: "home", environment: { type: "host", hostId: "host-home", workspace: { type: "unmanaged", path: null } } });
    expect(t.find(t.captain).title).toBe("Billing");
    expect(await t.view()).toMatchObject({ name: "Billing", purpose: "Keep the exports healthy", status: "idle", maxRunning: 3, running: 0, paused: false, needsYou: 0, crew: [], requests: [],
      documents: { plan: { text: "", revision: 0 } } });
    for (const change of [{ action: "set", maxRunning: 20 }, { action: "end" }, { action: "create", name: "Two", purpose: "More" }]) await expect(t.cli(t.captain, "captain", JSON.stringify(change))).rejects.toThrow(/Captain cannot create, change or end/);
    await t.cli("plain", "captain", JSON.stringify({ action: "set", name: "Exports", maxRunning: 5, threadId: t.captain }));
    expect(await t.view()).toMatchObject({ name: "Exports", maxRunning: 5 });
    expect(await t.rpc("getCaptains")).toMatchObject({ captains: [{ name: "Exports", threadId: t.captain }] });
    expect(await t.rpc("getCaptain", { threadId: "plain" })).toBeNull();
    // It owns no step and is no card.
    await expect(t.tool(t.captain, "deliver", { task })).rejects.toThrow(/Captain runs no Setup Step/);
    await expect(t.tool("plain", "captain", { do: { action: "read" } })).rejects.toThrow(/no Captain/);
  });

  it("attaches the thread of a start whose response was lost, and leaves nothing behind after a refused one", async () => {
    const t = await crewHost();
    t.fail.spawn = "lost";
    const { threadId } = await t.rpc<{ threadId: string }>("createCaptain", { name: "Billing", purpose: "Exports", projectId: "home" });
    expect(t.threads.filter(thread => thread.title === "Billing").map(thread => thread.id)).toEqual([threadId]);
    await t.rpc("createCaptain", { name: "Fast", purpose: "Exports", projectId: "home", providerId: "codex", model: "large", reasoningLevel: "low", serviceTier: "fast" });
    expect(t.spawns[1]).toMatchObject({ model: "large", serviceTier: "fast", executionInputSources: { model: "explicit", serviceTier: "explicit" } });
    t.fail.spawn = "refused";
    await expect(t.rpc("createCaptain", { name: "Other", purpose: "Exports", projectId: "home" })).rejects.toThrow("No such model");
    expect((await t.rpc<{ captains: unknown[] }>("getCaptains")).captains).toHaveLength(2);
  });

  it("saves a document only on the revision that was read, and tells the Captain what the user changed", async () => {
    const t = await withCaptain();
    const { id } = await t.view();
    expect(await t.act({ action: "write", document: "rules", text: "Ask before each design.", revision: 0 })).toMatchObject({ saved: true, revision: 1 });
    expect(await t.rpc("saveCaptainRules", { captainId: id, document: "rules", text: "Never ask.", revision: 0 })).toMatchObject({ saved: false, revision: 1, text: "Ask before each design." });
    expect(t.sentTo(t.captain)).toEqual([]);
    expect(await t.rpc("saveCaptainRules", { captainId: id, document: "rules", text: "Ask on money.", revision: 1 })).toMatchObject({ saved: true, revision: 2 });
    t.later(); await t.reconcile();
    expect(t.sentTo(t.captain)).toEqual([expect.stringContaining("Ask on money.")]);
    expect(await t.act({ action: "write", document: "rules", text: "Old", revision: 1 })).toMatchObject({ saved: false, text: "Ask on money." });
  });

  it("comes from a thread that runs no step, and the same thread goes on after its end", async () => {
    const t = await withCaptain();
    const builder = await designCard(t, "export");
    await expect(t.rpc("turnIntoCaptain", { threadId: builder.id, name: "Two", purpose: "More" })).rejects.toThrow(/in the Crew of the Captain Billing/);
    await t.act({ action: "release", item: "export" });
    await expect(t.rpc("turnIntoCaptain", { threadId: builder.id, name: "Two", purpose: "More" })).rejects.toThrow(/works on a Worktree Card now/);
    await expect(t.rpc("turnIntoCaptain", { threadId: t.captain, name: "Two", purpose: "More" })).rejects.toThrow(/already a Captain/);
    await t.cli("plain", "captain", JSON.stringify({ action: "become", name: "Two", purpose: "More" }));
    expect(t.sentTo("plain")).toEqual([]);
    await t.reconcile();
    expect(t.sentTo("plain")).toEqual([expect.stringContaining("You are the Captain **Two**")]);
    await t.rpc("endCaptain", { captainId: 2 });
    expect(await t.rpc("getCaptain", { threadId: "plain" })).toBeNull();
    expect(t.find("plain").archivedAt).toBeNull();
  });

  it("ends when its thread is archived or deleted, and its Crew goes on for the user", async () => {
    const t = await withCaptain();
    await t.start(loose("one"));
    await t.act({ action: "ask", title: "Which one?", body: "Pick." });
    t.find(t.captain).archivedAt = Date.now();
    await t.emit("thread.archived", t.captain);
    expect(await t.rpc("getCaptain", { threadId: t.captain })).toBeNull();
    const worker = t.started("Look at one");
    expect(worker.status).toBe("active");
    await t.idle(worker.id);
    await t.reconcile();
    expect(t.sentTo(t.captain)).toEqual([]);
    const { captains } = await t.rpc<{ captains: unknown[] }>("getCaptains");
    expect(captains).toEqual([]);
    // The thread is free for another Captain.
    await t.rpc("createCaptain", { name: "New", purpose: "Exports", projectId: "home" });
    await t.tool(t.started("New").id, "captain", { do: { action: "take", name: "one", threadId: worker.id } });
  });
});

describe("the start of Crew items", () => {
  it("starts cards and threads in their own workspaces up to the limit, and the next when a place is free or its needs are met", async () => {
    const t = await withCaptain({ maxRunning: 2 });
    const result = await t.start(card("export", { baseBranch: "release" }), loose("prices", { projectId: "other", providerId: "claude-code", model: "large" }), loose("taxes"), loose("report", { needs: ["prices"] }));
    expect(result).toMatchObject({ running: 2, limit: 2, items: [{ state: "working" }, { state: "working" }, { state: "planned", note: expect.stringContaining("At most 2") }, { state: "planned", note: "Waits for Look at prices." }] });
    expect(t.spawns.slice(1)).toMatchObject([
      { projectId: "home", environment: { hostId: "host-home", workspace: { type: "managed-worktree", baseBranch: { kind: "named", name: "release" } } } },
      { projectId: "other", providerId: "claude-code", model: "large", environment: { hostId: "host-other", workspace: { type: "unmanaged", path: null } } },
    ]);
    expect(t.spawns[1]!.prompt).toContain("Build the export.");
    // bb deletes the children of a deleted thread.
    expect(t.spawns.slice(1).some(spawn => "parentThreadId" in spawn)).toBe(false);
    await t.idle(t.started("Look at prices").id, "Prices are fine.");
    expect(await t.states()).toEqual({ export: "working", prices: "finished", taxes: "working", report: "planned" });
    await t.idle(t.started("Look at taxes").id);
    expect(await t.states()).toMatchObject({ report: "working" });
    expect((await t.view()).crew.find(item => item.name === "prices")).toMatchObject({ detail: "Prices are fine.", projectName: "Project other", model: "large" });
  });

  it("starts an item once when a tool call, the schedule and the CLI meet, and never goes over the limit", async () => {
    const t = await withCaptain({ maxRunning: 1 });
    let open!: () => void;
    t.hook.spawn = () => new Promise<void>(resolve => { open = resolve; });
    const starting = t.start(loose("one"), loose("two"));
    await vi.waitFor(() => expect(open).toBeDefined());
    const others = [t.reconcile(), t.cli(t.captain, "captain", JSON.stringify({ action: "start", items: [loose("three")] }))];
    t.hook.spawn = undefined;
    open();
    await Promise.all([starting, ...others]);
    expect(t.spawns.slice(1).map(spawn => spawn.title)).toEqual([expect.stringContaining("Look at one")]);
    expect(await t.states()).toEqual({ one: "working", two: "planned", three: "planned" });
  });

  it("keeps the place of a start with a lost reply, and finds its thread before it tries again", async () => {
    const t = await withCaptain({ maxRunning: 1 });
    t.fail.spawn = "lost";
    await t.start(loose("one"), loose("two"));
    await t.reconcile();
    expect(await t.states()).toEqual({ one: "starting", two: "planned" });
    t.later(); await t.reconcile();
    expect(await t.states()).toEqual({ one: "working", two: "planned" });
    expect(t.spawns).toHaveLength(2);
    expect((await t.view()).crew[0]).toMatchObject({ state: "working", threadId: "thread-2" });
  });

  it("shows an item that failed to start three times in Needs you, and Retry starts it", async () => {
    const t = await withCaptain();
    t.fail.spawn = "refused";
    await t.start(loose("one"));
    for (let pass = 0; pass < 4; pass++) { t.later(); await t.reconcile(); }
    expect(await t.view()).toMatchObject({ running: 0, crew: [{ state: "failed", detail: expect.stringContaining("No such model") }], requests: [{ kind: "problem", title: "Look at one did not start", item: { name: "one" } }] });
    expect(t.sentTo(t.captain).join()).toContain("one (thread, \"Look at one\") failed");
    // A project that is gone fails before a start. It is tried as often and holds no place.
    t.fail.project = "other";
    await t.start(loose("two", { projectId: "other" }));
    for (let pass = 0; pass < 4; pass++) { t.later(); await t.reconcile(); }
    expect((await t.view()).crew[1]).toMatchObject({ state: "failed", detail: expect.stringContaining("Project not found") });
    await t.act({ action: "release", item: "two" });
    // It also gives its place back when a refused start is followed by a failed preparation.
    t.fail.project = "";
    await t.start(loose("three", { projectId: "other" }));
    expect(await t.view()).toMatchObject({ running: 1 });
    t.fail.project = "other";
    t.later(); await t.reconcile();
    expect(await t.view()).toMatchObject({ running: 0, crew: [{}, { state: "planned", detail: expect.stringContaining("Project not found") }] });
    await t.act({ action: "release", item: "three" });
    t.fail.spawn = "";
    await t.rpc("changeCrewItem", { captainId: 1, itemId: (await t.view()).crew[0]!.id, change: "retry" });
    expect(await t.view()).toMatchObject({ crew: [{ state: "working" }], requests: [] });
  });

  it("starts nothing and wakes nobody while the Captain is paused, and goes on from the saved state after a reload", async () => {
    const t = await withCaptain({ maxRunning: 1 });
    await t.start(loose("one"), loose("two"));
    await t.rpc("updateCaptain", { captainId: 1, paused: true });
    await t.idle(t.started("Look at one").id, "One is done.");
    t.later(); await t.reconcile();
    expect(await t.states()).toEqual({ one: "finished", two: "planned" });
    expect((await t.view()).crew[1]!.detail).toBe("Starts when the Captain is resumed.");
    expect(t.sentTo(t.captain)).toEqual([]);
    await t.reload();
    await t.rpc("updateCaptain", { captainId: 1, paused: false });
    expect(await t.states()).toEqual({ one: "finished", two: "working" });
    expect(t.sentTo(t.captain)).toEqual([expect.stringContaining("One is done.")]);
  });

  it("puts a finished item back to work only when a place is free", async () => {
    const t = await withCaptain({ maxRunning: 1 });
    await t.start(loose("one"), loose("two"));
    await t.idle(t.started("Look at one").id);
    await expect(t.act({ action: "message", to: ["one"], text: "And the taxes?" })).rejects.toThrow(/1 Crew items run now, and at most 1 .* nobody got this message/);
    await t.idle(t.started("Look at two").id);
    await t.act({ action: "message", to: ["one"], text: "And the taxes?" });
    expect(t.sentTo(t.started("Look at one").id)).toHaveLength(1);
    expect(await t.states()).toEqual({ one: "working", two: "finished" });
  });

  it("refuses a name that is taken, an unknown project and needs that wait for each other, and starts nothing then", async () => {
    const t = await withCaptain();
    await t.start(loose("one"));
    for (const [items, error] of [[[loose("two"), loose("one")], /already has an item one/], [[loose("two", { projectId: "gone" })], /no project gone/], [[loose("two", { needs: ["three"] }), loose("three", { needs: ["two"] })], /waits for itself/],
      [[loose("two", { needs: ["four"] })], /not in the Crew/], [[loose("captain")], /already has an item captain/]] as const) {
      await expect(t.start(...items)).rejects.toThrow(error);
    }
    expect(await t.states()).toEqual({ one: "working" });
  });
});

describe("what wakes the Captain", () => {
  it("leaves retries to the new plugin after a reload", async () => {
    const t = await withCaptain();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    t.fail.spawn = "refused";
    await t.start(loose("one"));
    t.write(t.captain, "Check the export.");
    t.find(t.captain).status = "error";
    await t.emit("thread.failed", t.captain);
    await t.reload();
    await vi.advanceTimersByTimeAsync(32_000);
    expect(t.logs.filter(row => row.level === "warn" || row.level === "error")).toEqual([]);
    t.fail.spawn = "";
    t.later(); await t.reconcile();
    expect(await t.states()).toEqual({ one: "working" });
  });

  it("finds a deleted Crew thread or Captain on the next pass if bb missed the event", async () => {
    const t = await withCaptain();
    await t.start(loose("one"));
    t.threads.splice(t.threads.indexOf(t.started("Look at one")), 1);
    await t.reconcile();
    expect(await t.states()).toEqual({ one: "failed" });
    t.threads.splice(t.threads.indexOf(t.find(t.captain)), 1);
    await t.reconcile();
    expect(await t.view()).toBeNull();
  });

  it("delivers a Crew question at once with any finishes that wait", async () => {
    const t = await withCaptain();
    await t.start(loose("one"), loose("two"));
    await t.idle(t.started("Look at one").id, "One is done.");
    expect(t.sentTo(t.captain)).toEqual([]);
    await t.tool(t.started("Look at two").id, "message", { to: ["captain"], text: "Which date?" });
    expect(t.sentTo(t.captain)).toEqual([expect.stringMatching(/One is done\.[\s\S]*Which date\?/)]);
  });

  it("hears ordinary finishes together, and a failure at once with what waited", async () => {
    const t = await withCaptain();
    await t.start(loose("one"), loose("two"), loose("three"));
    await t.idle(t.started("Look at one").id, "One is fine.");
    await t.idle(t.started("Look at two").id, "Two is fine.");
    expect(t.sentTo(t.captain)).toEqual([]);
    t.find(t.started("Look at three").id).deletedAt = Date.now();
    await t.emit("thread.deleted", t.started("Look at three").id);
    await t.reconcile();
    expect(t.sentTo(t.captain)).toHaveLength(1);
    for (const words of ["One is fine.", "Two is fine.", "Its thread was deleted."]) expect(t.sentTo(t.captain)[0]).toContain(words);
    await t.reconcile();
    expect(t.sentTo(t.captain)).toHaveLength(1);
    expect((await t.talk()).entries).toMatchObject([{ type: "update", text: "2 threads finished" }, { type: "update", text: "Look at three failed" }]);
  });

  it("sends news once when the reply is lost, and again when the send was refused", async () => {
    const t = await withCaptain();
    await t.start(loose("one"), loose("two"));
    t.fail.send = "lost";
    await t.idle(t.started("Look at one").id);
    t.later(); await t.reconcile();
    await t.idle(t.captain);
    t.later(); await t.reconcile();
    expect(t.sentTo(t.captain)).toHaveLength(1);
    t.fail.send = "refused";
    await t.idle(t.started("Look at two").id);
    t.later(); await t.reconcile();
    expect(t.sentTo(t.captain)).toHaveLength(1);
    t.fail.send = "";
    t.later(); await t.reconcile();
    expect(t.sentTo(t.captain)).toHaveLength(2);
  });

  it("hears what the user wrote in a Crew thread, and not what a plugin sent there", async () => {
    const t = await withCaptain();
    await t.start(loose("one"));
    const worker = t.started("Look at one").id;
    await t.act({ action: "message", to: ["one"], text: "Look at the taxes too." });
    t.write(worker, "Use the 2026 prices.");
    await t.idle(worker, "Done with 2026.");
    t.later(); await t.reconcile();
    expect(t.sentTo(t.captain)[0]).toContain('The user wrote there: "Use the 2026 prices."');
    expect(t.sentTo(t.captain)[0]).not.toContain("taxes too");
  });

  it("gives a question to a resumed Captain at once, also when an ordinary finish came after it", async () => {
    const t = await withCaptain();
    await t.start(loose("one"), loose("two"));
    const { id: captainId } = await t.view();
    await t.rpc("updateCaptain", { captainId, paused: true });
    await t.tool(t.started("Look at one").id, "message", { to: ["captain"], text: "Which date?" });
    await t.idle(t.started("Look at two").id);
    await t.rpc("updateCaptain", { captainId, paused: false });
    expect(t.sentTo(t.captain)).toEqual([expect.stringMatching(/Which date\?[^]*two[^]*finished/)]);
  });

  it("shows a Crew thread with an open bb question in Needs you until the user answers it there", async () => {
    const t = await withCaptain();
    await t.start(loose("one"));
    const worker = t.started("Look at one");
    worker.hasPendingInteraction = true;
    await t.emit("interaction.pending", worker.id);
    expect(await t.view()).toMatchObject({ needsYou: 1, running: 1, crew: [{ state: "asking" }], requests: [{ kind: "thread", item: { threadId: worker.id } }] });
    await t.tool(t.captain, "captain", { do: { action: "ask", title: "Which price?", body: "One or two?" } });
    expect(await t.rpc("getCaptains")).toMatchObject({ captains: [{ needsYou: 2, oldestRequest: "Look at one asks in its thread", crew: [{ projectId: "home" }] }] });
    await t.tool(t.captain, "captain", { do: { action: "withdraw", request: 1 } });
    worker.hasPendingInteraction = false;
    await t.emit("experimental_thread.events", worker.id, { sequence: 9 });
    expect(await t.view()).toMatchObject({ needsYou: 0, crew: [{ state: "working" }], requests: [] });
    worker.hasPendingInteraction = true;
    await t.emit("interaction.pending", worker.id);
    await t.reconcile();
    expect(t.sentTo(t.captain).join().match(/waits for an answer/g)).toHaveLength(2);
  });

  it("retries its own failed turn two times and then shows the problem in Needs you", async () => {
    const t = await withCaptain();
    for (let failure = 0; failure < 3; failure++) {
      t.write(t.captain, `Turn ${failure}`);
      t.find(t.captain).status = "error";
      await t.emit("thread.failed", t.captain, { error: "Overloaded" });
      t.later(); await t.reconcile();
      if (failure < 2) expect([t.find(t.captain).status, (await t.view()).requests]).toEqual(["active", []]);
    }
    expect(await t.view()).toMatchObject({ status: "failed", requests: [{ kind: "problem", title: "Billing stopped with an error" }] });
    await t.idle(t.captain);
    expect((await t.view()).requests).toEqual([]);
  });
});

describe("a Crew card", () => {
  it("cannot ask to merge a pull request from the checkout of a Loose thread", async () => {
    const t = await withCaptain();
    await t.start(loose("prices"));
    t.pulls[t.started("Look at prices").environmentId!] = pull(41);
    await expect(t.act({ action: "request_merge", item: "prices" })).rejects.toThrow(/Worktree Card/);
    expect((await t.view()).requests).toEqual([]);
  });

  it.each(["resume", "release"])("keeps a Lead's message with its Captain across a change of step and %s", async change => {
    const t = await withCaptain();
    const builder = await designCard(t, "export");
    const env = builder.environmentId!;
    t.threads.push({ ...builder, id: "lead", title: "Lead" });
    setCard(t, env, "tdd", "lead");
    await t.rpc("updateCaptain", { captainId: 1, paused: true });
    await t.tool("lead", "message", { to: ["captain"], text: "My report." });
    expect(t.sentTo(t.captain)).toEqual([]);
    setCard(t, env, "pr", builder.id);
    await t.reload();
    if (change === "release") {
      await t.act({ action: "release", item: "export" });
      const { threadId } = await t.rpc<{ threadId: string }>("createCaptain", { name: "Second", purpose: "Exports", projectId: "home" });
      await t.tool(threadId, "captain", { do: { action: "take", name: "export", threadId: builder.id } });
      await t.reconcile();
      expect(t.sentTo(threadId).join()).not.toContain("My report.");
      expect((await t.talk()).entries).toContainEqual(expect.objectContaining({ text: "My report.", failedFor: ["captain"] }));
    } else {
      await t.rpc("updateCaptain", { captainId: 1, paused: false });
      await t.reconcile();
      expect(t.sentTo(t.captain)).toEqual([expect.stringContaining("My report.")]);
    }
  });

  it("runs as a swarm, gets its design accepted by the Captain, and its lead and the Captain write to each other", async () => {
    const t = await withCaptain();
    await t.act({ action: "write", document: "crewRules", text: "Use plain words.", revision: 0 });
    const builder = await designCard(t, "export");
    const env = builder.environmentId!;
    expect(t.spawns[1]!.prompt).toContain("Use plain words.");
    const context = await t.tool(builder.id, "get_context");
    expect(context).toMatchObject({ stage: "design", task: { mode: "swarm" }, captain: { name: "Billing", item: "export", crewRules: "Use plain words." } });

    // The orchestrator's own message is the wake. Its idle turn adds no second one.
    await t.tool(builder.id, "message", { to: ["captain"], text: "CSV or XLSX? I recommend CSV." });
    await t.idle(builder.id, "I wait for the Captain.");
    await t.reconcile();
    expect(t.sentTo(t.captain)).toEqual([expect.stringContaining("from export to captain:\nCSV or XLSX? I recommend CSV.")]);
    expect(await t.view()).toMatchObject({ running: 1, crew: [{ state: "asking", stage: "Design" }] });

    await t.act({ action: "accept_design", item: "export", source: "Purpose: exports" });
    expect(t.sentTo(builder.id)[0]).toContain("I accept this design for the user. Source: Purpose: exports");
    expect((await t.tool(builder.id, "get_context")).captain.designAccepted).toMatchObject({ source: "Purpose: exports" });
    expect(t.db().prepare("SELECT note FROM worktree_card_history WHERE environment_id = ? ORDER BY id DESC").get(env)).toMatchObject({ note: expect.stringContaining("The Captain Billing accepted the design. Source: Purpose: exports") });

    // A step with its own lead.
    const lead = { ...builder, id: "lead", title: "Lead", status: "active" as const };
    t.threads.push(lead);
    setCard(t, env, "tdd", "lead");
    await expect(t.act({ action: "accept_design", item: "export", source: "Purpose" })).rejects.toThrow(/not in Design/);
    await expect(t.cli(t.captain, "team", JSON.stringify({ environmentId: env, add: [{ name: "me", threadId: t.captain, responsibility: "Help" }] }))).rejects.toThrow(/Captain cannot be a Team Member/);
    await expect(t.cli(builder.id, "team", JSON.stringify({ environmentId: "captain:1" }))).rejects.toThrow(/talk of a Captain, not a team/);
    expect(await t.act({ action: "message", to: ["export"], text: "How far is it?" })).toMatchObject([{ item: "export", reader: "lead" }]);
    expect(t.sentTo("lead")).toEqual([expect.stringContaining("from captain to lead:\nHow far is it?")]);
    await t.tool("lead", "message", { to: ["captain"], text: "Half done." });
    await t.idle(t.captain);
    await t.reconcile();
    expect(t.sentTo(t.captain).at(-1)).toContain("from lead to captain:\nHalf done.");
    expect(await t.view()).toMatchObject({ crew: [{ state: "working", stage: "TDD", threadId: "lead" }] });
    expect((await t.talk()).entries.filter(entry => entry.type === "message")).toMatchObject([
      { from: "export", to: ["captain"] }, { from: "captain", to: ["export"] }, { from: "captain", to: ["lead"], item: { name: "export" } }, { from: "lead", to: ["captain"], item: { name: "export" } }]);

    // A finished local task keeps its stage and its last worker, and no step runs.
    const { revision } = t.db().prepare("SELECT revision FROM worktree_task_contexts WHERE environment_id = ?").get(env) as { revision: number };
    t.db().prepare("INSERT INTO worktree_setup_outcomes VALUES (?, ?, 'home', '{\"summary\":\"Exported.\"}', 1)").run(env, revision);
    await t.idle("lead");
    await t.idle(builder.id);
    expect(await t.view()).toMatchObject({ running: 0, crew: [{ state: "finished", detail: "Exported." }] });
    expect(await t.act({ action: "message", to: ["export"], text: "Add a header line." })).toMatchObject([{ item: "export", reader: "orchestrator" }]);
    expect(t.sentTo(builder.id).at(-1)).toContain("Add a header line.");
    // Its answer is the news. The result of the task did not change.
    await t.tool(builder.id, "message", { to: ["captain"], text: "It has one." });
    await t.idle(builder.id);
    expect(await t.states()).toEqual({ export: "finished" });
    expect((await t.talk()).entries.filter(entry => entry.type === "update").map(entry => entry.text)).toEqual(["Build export finished"]);
  });

  it("waits for the user's merge outside the limit, and the Merge button ends the request, the card and the wait of the next item", async () => {
    const t = await withCaptain({ maxRunning: 1 });
    const builder = await designCard(t, "export");
    await t.start(loose("report", { needs: ["export"] }), loose("other"));
    const env = builder.environmentId!;
    setCard(t, env, "pr", builder.id);
    t.pulls[env] = pull(41, "open", "pending");
    await t.idle(builder.id);
    expect(await t.states()).toEqual({ export: "working", report: "planned", other: "planned" });
    t.pulls[env] = pull(41);
    await t.reconcile();
    expect(await t.states()).toEqual({ export: "ready", report: "planned", other: "working" });
    // A moment of work that changes nothing is no second news.
    builder.status = "active";
    await t.emit("thread.active", builder.id);
    expect(await t.states()).toMatchObject({ export: "working" });
    await t.idle(builder.id);
    expect((await t.talk()).entries.filter(entry => entry.type === "update").map(entry => entry.text)).toEqual(["Build export ready to merge"]);
    await t.act({ action: "request_merge", item: "export", body: "Checks pass." });
    const [request] = (await t.view()).requests;
    expect(request).toMatchObject({ kind: "merge", pullRequest: { number: 41, headSha: "head-1" } });
    expect(await t.rpc("mergeCaptainRequest", { requestId: request!.id, number: 41, headSha: "head-1" })).toMatchObject({ accepted: true, request: { status: "merged" } });
    expect(t.db().prepare("SELECT stage FROM worktree_cards WHERE environment_id = ?").get(env)).toEqual({ stage: "done" });
    await t.idle(t.started("Look at other").id);
    expect(await t.states()).toEqual({ export: "merged", report: "working", other: "finished" });
    expect(await t.view()).toMatchObject({ requests: [] });
  });

  it("shows an unreadable pull request as unknown, and follows a merge on GitHub", async () => {
    const t = await withCaptain();
    const builder = await designCard(t, "export");
    const env = builder.environmentId!;
    setCard(t, env, "pr", builder.id);
    t.pulls[env] = pull(41);
    await t.idle(builder.id);
    await t.act({ action: "request_merge", item: "export" });
    t.pulls[env] = { outcome: "unavailable", message: "gh is signed out" };
    await t.reconcile();
    expect(await t.view()).toMatchObject({ crew: [{ state: "working", pullRequest: { outcome: "unknown" } }], requests: [{ kind: "merge" }] });
    t.pulls[env] = pull(41, "merged");
    await t.reconcile();
    expect(await t.view()).toMatchObject({ crew: [{ state: "merged", pullRequest: { state: "merged" } }], requests: [] });
    t.later(); await t.reconcile();
    expect(t.sentTo(t.captain).join()).toContain("is merged");
  });

  it("joins a card of the user with its orchestrator, in one Crew at a time", async () => {
    const t = await withCaptain();
    t.threads.push({ ...t.find("plain"), id: "mine", title: "My card", environmentId: "tree-mine", environmentWorkspaceDisplayKind: "managed-worktree" });
    await t.tool("mine", "deliver", { task });
    expect(await t.act({ action: "take", name: "mine", threadId: "mine" })).toMatchObject({ kind: "card" });
    // The user's card keeps the mode of the setting.
    expect((await t.tool("mine", "get_context")).task.mode).toBe("workflow");
    const { threadId } = await t.rpc<{ threadId: string }>("createCaptain", { name: "Second", purpose: "Exports", projectId: "home" });
    await expect(t.tool(threadId, "captain", { do: { action: "take", name: "mine", threadId: "mine" } })).rejects.toThrow(/already in the Crew of the Captain Billing/);
    // What its lead wrote to the paused first Captain goes back to the lead, and not to the next Captain.
    t.threads.push({ ...t.find("mine"), id: "lead" });
    setCard(t, "tree-mine", "tdd", "lead");
    await t.rpc("updateCaptain", { captainId: 1, paused: true });
    expect(await t.tool("lead", "message", { to: ["captain"], text: "For Billing only" })).toMatchObject({ waitingFor: ["captain"] });
    await t.act({ action: "release", item: "mine" });
    await t.tool(threadId, "captain", { do: { action: "take", name: "mine", threadId: "mine" } });
    t.later(); await t.reconcile();
    expect(t.sentTo(threadId).join()).not.toContain("For Billing only");
    expect(t.sentTo("lead")).toEqual([expect.stringMatching(/did not reach captain: The card left the Crew/)]);
  });
});

it("adds its tables to a database of v0.9.0 and keeps the data there", async () => {
  const t = await crewHost({ startInDesign: false });
  t.threads.push({ ...t.find("plain"), id: "mine", environmentId: "tree-mine", environmentWorkspaceDisplayKind: "managed-worktree" });
  await t.tool("mine", "deliver", { task });
  // v0.9.0 had each migration before the last one.
  t.db().exec(`DROP TABLE captains; DROP TABLE captain_documents; DROP TABLE captain_crew; DROP TABLE captain_events; DROP TABLE captain_requests;
    DELETE FROM _bb_migrations WHERE id = (SELECT MAX(id) FROM _bb_migrations)`);
  const before = t.db().prepare("SELECT * FROM worktree_task_contexts").all();
  await t.reload();
  expect(t.db().prepare("SELECT * FROM worktree_task_contexts").all()).toEqual(before);
  expect(await t.rpc("getCaptains")).toEqual({ captains: [] });
  await t.rpc("createCaptain", { name: "Billing", purpose: "Exports", projectId: "home" });
  expect((await t.rpc<{ captains: unknown[] }>("getCaptains")).captains).toHaveLength(1);
});

it("settles no Captain and nothing with it from the sidebar", async () => {
  const t = await withCaptain();
  for (const input of [{ threadId: t.captain }, { threadId: "plain", below: [t.captain] }])
    await expect(t.rpc("settle", input)).rejects.toThrow("This thread is a Captain");
  expect(await t.rpc("listLifecycle")).toEqual({ rows: [] });
});
