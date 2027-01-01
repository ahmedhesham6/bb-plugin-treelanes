import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { ProviderInfo, ThreadEventRow } from "@get-bb/plugin-sdk";
import plugin from "./server";
import type { TeamView } from "./team-contract";
import { makeWorkspaceSdk, shippedSkills } from "./test-workspace";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });

const execution = { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" };
const step = (id: string, stage: string, team?: unknown[]) => ({ id, title: `Step ${id}`, stage, instructions: "Do the work", checks: [`${id} check`], execution, ...(team ? { team } : {}) });

/** A card in TDD whose first Setup Step has the given team. A spawned or messaged thread is active until idle() ends its turn. */
async function teamCard(team: unknown[] | undefined, options: { start?: boolean; pr?: boolean; steps?: unknown[]; bare?: boolean; late?: boolean } = {}) {
  const snapshot = makeWorkspaceSdk({ files: { "src/file.ts": { content: "new" } } });
  const root = { ...makeThreadResponse({ id: "root", projectId: "project", parentThreadId: null, status: "idle" }), environmentId: "env", environmentName: "test",
    environmentBranchName: "feat/test", environmentWorkspaceDisplayKind: "managed-worktree" as const };
  const threads = [root];
  const spawns: Array<Record<string, unknown> & { prompt: string; title: string; model: string }> = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const lastEvent = new Map<string, unknown>();
  const fail = { spawn: "" as "" | "lost" | "refused", send: 0 };
  const hook: { before?: (request: { title: string }) => void; after?: (request: { title: string }) => Promise<unknown> } = {};
  const { bb, harness } = createFakePluginHost({
    pluginId: "treelanes", agentSkillIds: shippedSkills, settings: { startInDesign: false, useInitiatingThread: false },
    sdk: {
      providers: { list: async () => [], models: async () => ({ modelLoadError: null, permissionCeiling: "auto", selectedOnlyModels: [],
        providers: ["codex", "claude-code"].map(id => ({ id, available: true } as ProviderInfo)),
        models: ["small", "large"].map(model => ({ id: model, model, displayName: model, description: "", isDefault: model === "large", defaultReasoningEffort: "low" as const,
          supportedReasoningEfforts: [{ reasoningEffort: "low" as const, description: "" }] })) }) },
      skills: { list: async () => ({ skills: [] }) },
      threads: {
        get: async ({ threadId }) => threads.find(thread => thread.id === threadId)!,
        list: async ({ archived = false, offset = 0, limit = 100 } = {}) => threads.filter(thread => Boolean(thread.archivedAt) === archived).slice(offset, offset + limit),
        interactions: { list: async () => [] }, queuedMessages: { list: async () => [] },
        events: { list: async ({ threadId }) => [lastEvent.get(threadId) ?? { id: `${threadId}-${sends.length}`, type: "turn/completed", createdAt: Date.now(), data: { status: "completed" } }] as ThreadEventRow[] },
        defaultExecutionOptions: async () => ({ model: "small", reasoningLevel: "low", permissionMode: "auto", source: "client/turn/start" }),
        send: async request => {
          if (fail.send > 0) { fail.send--; throw new Error("Host is away"); }
          sends.push({ threadId: request.threadId, text: request.input!.map(part => part.type === "text" ? part.text : "").join("") });
          lastEvent.delete(request.threadId);
          threads.find(thread => thread.id === request.threadId)!.status = "active";
          return { ok: true };
        },
        spawn: async request => {
          hook.before?.({ title: request.title! });
          if (fail.spawn === "refused") throw new Error("No such model");
          spawns.push(request as never);
          const thread = { ...root, id: `thread-${spawns.length}`, title: request.title!, parentThreadId: request.parentThreadId ?? null, providerId: request.providerId!, status: "active" as const };
          threads.push(thread);
          if (fail.spawn === "lost") { fail.spawn = ""; throw new Error("Response lost"); }
          await hook.after?.({ title: request.title! });
          return thread;
        },
      },
      files: snapshot.sdk.files,
      environments: { ...snapshot.sdk.environments, get: async () => ({ ...await snapshot.sdk.environments.get({ environmentId: "env" }), id: "env", projectId: "project", branchName: "old" }) } as never,
      projects: { list: async () => [{ id: "project", name: "Project" }] } as never,
      plugins: { callRpc: async (args: { pluginId: string }) => args.pluginId === "bb--github-pr-status" ? { env: { outcome: "absent" } } : snapshot.sdk.plugins.callRpc(args as never) } as never,
    },
  });
  disposals.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  let host = harness;
  const tool = async (threadId: string, name: string, input: unknown = {}) => JSON.parse(await host.behavior.callAgentTool(`treelanes_${name}`, input, { threadId, projectId: "project" }) as string);
  const idle = async (threadId: string) => {
    const thread = threads.find(row => row.id === threadId)!;
    thread.status = "idle";
    await host.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Turn ended." });
  };
  const reconcile = () => host.behavior.runSchedule("reconcile-worktrees");
  const thread = (name: string) => threads.find(row => row.title?.startsWith(`Team ${name} [`))!;
  const view = async () => await host.behavior.callRpc("getTeam", { environmentId: "env" }) as TeamView;
  const receipt = async (threadId: string, check = "build check") => {
    const context = await tool(threadId, "get_context");
    return tool(threadId, "complete_stage", { stage: context.stage, stageUpdatedAt: context.stageUpdatedAt, taskRevision: context.taskRevision, workspaceDigest: context.workspaceDigest,
      checks: [{ name: check, status: "passed", evidence: "npm test: 3 passed" }, { name: "Regression", status: "passed", evidence: "npm test: 3 passed" }], decisionsResolved: true, openFindings: [], summary: "Built." });
  };
  const task = { deliveryTarget: options.pr ? "pr" : "local", outcome: "Fix the bug", scope: ["src"], decisions: [], requiredChecks: ["Regression"], allowedActions: ["Edit"] };
  if (!options.bare) await host.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task }, { threadId: "root", projectId: "project" });
  const planner = threads[1] ?? root;
  const planned = !options.bare && !options.late;
  if (planned) await tool(planner.id, "apply_setup", { setup: { summary: "Team flow", steps: options.steps ?? [step("build", "tdd", team), options.pr ? step("watch", "pr") : step("quality", "quality")] } });
  if (planned && options.start !== false) await idle(planner.id);
  const lead = () => threads.find(row => row.title?.startsWith("Workflow TDD ["))!;
  const reload = async () => {
    const next = await harness.lifecycle.reload(plugin);
    host = next.harness as never;
    disposals.push(() => next.harness.lifecycle.dispose());
  };
  return { bb, harness, threads, spawns, sends, lastEvent, fail, hook, snapshot, planner, tool, idle, reconcile, thread, view, receipt, lead, reload,
    rpc: (method: string, input: object) => host.behavior.callRpc(method as never, { environmentId: "env", ...input } as never) as Promise<never>,
    cli: (threadId: string, args: string[]) => host.behavior.runCli(args, { threadId, projectId: "project" } as never),
    /** A pass that the user asks for. It does not wait for the pause after a failed start or send. */
    force: () => host.behavior.runCli(["reconcile"], { threadId: "root", projectId: "project" } as never),
    stage: () => (bb.storage.database().prepare("SELECT stage FROM worktree_cards").get() as { stage: string }).stage,
    sentTo: (id: string) => sends.filter(send => send.threadId === id).map(send => send.text) };
}

const pair = [{ name: "coder", responsibility: "Write the code" }, { name: "tester", responsibility: "Write the tests", providerId: "claude-code", model: "large", reasoningLevel: "low", groups: ["checks"] }];

describe("a Setup Step with a team", () => {
  it("runs from start through member messages to the receipt and the next step", async () => {
    const t = await teamCard(pair);
    expect(t.thread("coder")).toMatchObject({ parentThreadId: t.lead().id, providerId: "codex", environmentId: "env" });
    expect(t.spawns.find(spawn => spawn.title.startsWith("Team tester"))).toMatchObject({ providerId: "claude-code", model: "large", parentNotifications: "off" });
    const [coder, tester, lead] = [t.thread("coder").id, t.thread("tester").id, t.lead().id];
    expect((await t.tool(coder, "get_context")).team).toMatchObject({ you: "coder", members: ["lead", "coder", "tester"] });

    // The idle tester gets the coder's text in its own thread, answers, and the lead hears neither.
    await t.idle(tester);
    const asked = await t.tool(coder, "message", { to: ["tester"], text: "The parser is ready. Test it." });
    expect(asked.sentTo).toEqual(["tester"]);
    expect(t.sentTo(tester)).toEqual([expect.stringContaining(`Message #${asked.id} from coder to tester:\nThe parser is ready. Test it.`)]);
    expect(t.thread("tester").status).toBe("active");
    await t.tool(tester, "message", { to: ["coder"], text: "All green.", replyTo: asked.id });
    expect(t.sentTo(coder)[0]).toContain(`(answers #${asked.id}):\nAll green.`);
    expect(t.sentTo(lead)).toEqual([]);

    // A receipt while a member works is saved, and the card waits for that member.
    await t.idle(tester);
    expect(await t.receipt(lead)).toMatchObject({ recorded: true, waitingForTeam: ["coder"] });
    await t.idle(lead);
    expect(t.stage()).toBe("tdd");
    await t.idle(coder);
    expect(t.stage()).toBe("quality");
    expect(t.threads.some(thread => thread.title?.startsWith("Workflow Quality"))).toBe(true);
    // The team ended with its step: it can be read and not written.
    await expect(t.tool(coder, "message", { to: ["tester"], text: "Late" })).rejects.toThrow(/ended/);
    const after = await t.view();
    expect(after.team).toBeNull();
    const old = await t.rpc("getTeam", { teamId: after.earlier[0]!.id }) as TeamView;
    expect(old.team?.current).toBe(false);
    expect(old.messages.map(message => message.from)).toEqual(["coder", "tester"]);
    // The board still knows whose threads they are, and names each thread as the sidebar does.
    const card = (await t.harness.behavior.callRpc("getBoard", { projectId: null }) as { cards: { threads: { id: string; title: string; isMember: boolean }[] }[] }).cards[0]!;
    expect(card.threads.filter(thread => thread.isMember).map(thread => [thread.id, thread.title]).sort()).toEqual([[coder, "coder"], [tester, "tester"]].sort());
    expect(card.threads.find(thread => thread.id === lead)!.title).not.toMatch(/env_/);
  });

  it("does not treat a lead that waits for its members as stuck, and wakes it when nobody works", async () => {
    const t = await teamCard([{ name: "coder", responsibility: "Code" }]);
    await t.idle(t.lead().id);
    await t.reconcile();
    expect(t.sentTo(t.lead().id)).toEqual([]);
    const card = (await t.harness.behavior.callRpc("getBoard", { projectId: null }) as { cards: { team: unknown }[] }).cards[0]!;
    expect(card.team).toMatchObject({ members: 1, working: 1, waitingForTeam: true });
    expect(JSON.parse((await t.cli("root", ["health"])).stdout!)).toEqual([]);
    await expect(t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "tickets" }, { threadId: t.thread("coder").id, projectId: "project" })).resolves.toMatch(/still working/);
    t.thread("coder").status = "idle"; // The idle event was lost.
    await t.reconcile();
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringMatching(/without a receipt/)]);
  });

  it("retries a failed lead and a failed member while others work", async () => {
    const t = await teamCard(pair);
    const retried: string[] = [];
    t.harness.sdk.stub("threads.retry", async ({ threadId }: { threadId: string }) => { retried.push(threadId); return { ok: true } as never; });
    for (const thread of [t.lead(), t.thread("coder")]) {
      (thread as { status: string }).status = "error";
      t.lastEvent.set(thread.id, { type: "client/turn/requested", data: { requestId: `${thread.id}-failed` } });
    }
    await t.reconcile();
    expect(retried.sort()).toEqual([t.lead().id, t.thread("coder").id].sort());
  });
});

describe("a plan with a team", () => {
  it("fails when it is saved if a member cannot run", async () => {
    await expect(teamCard([{ name: "coder", responsibility: "Code", model: "gone" }])).rejects.toThrow(/Step build, team member coder: .*gone/);
  });

  it("refuses the name captain when a worker saves a plan, and keeps a plan from before Captains that has it", async () => {
    const t = await teamCard(pair);
    const read = async () => (await t.tool(t.lead().id, "get_context")).task;
    const withNext = (task: Awaited<ReturnType<typeof read>>, team: unknown[]) => ({ ...task, setup: { ...task.setup, steps: [task.setup.steps[0], { ...task.setup.steps[1], team }] } });
    const check = { name: "checker", responsibility: "Check the sources" };
    await expect(t.tool(t.lead().id, "set_task", withNext(await read(), [{ ...check, name: "captain" }]))).rejects.toThrow(/captain is a reserved name/);
    await expect(t.tool(t.lead().id, "set_task", withNext(await read(), [{ ...check, groups: ["captain"] }]))).rejects.toThrow(/captain is a reserved name/);
    t.bb.storage.database().prepare(`UPDATE worktree_task_contexts SET context_json = replace(context_json, '"coder"', '"captain"')`).run();
    await t.tool(t.lead().id, "set_task", withNext(await read(), [check]));
    expect((await read()).setup.steps.map((each: { team: { name: string }[] }) => each.team.map(member => member.name))).toEqual([["captain", "tester"], ["checker"]]);
  });
});

describe("team messages", () => {
  it("reach a group, all, and the user, and refuse a name nobody has", async () => {
    const t = await teamCard([...pair, { name: "auditor", responsibility: "Audit", groups: ["checks"] }]);
    const coder = t.thread("coder").id;
    expect((await t.tool(coder, "message", { to: ["checks"], text: "Look" })).sentTo.sort()).toEqual(["auditor", "tester"]);
    expect((await t.tool(coder, "message", { to: ["all"], text: "Stop" })).sentTo.sort()).toEqual(["auditor", "lead", "tester"]);
    expect((await t.tool(coder, "message", { to: ["user"], text: "Which name?" })).sentTo).toEqual([]);
    const before = t.sends.length;
    await expect(t.tool(coder, "message", { to: ["tester", "nobody"], text: "?" })).rejects.toThrow(/nobody.*not sent/);
    expect(t.sends).toHaveLength(before);
    await t.rpc("sendTeamMessage", { to: ["coder"], text: "Use the short name" });
    expect(t.sentTo(coder)[0]).toContain("from user to coder:\nUse the short name");
  });

  it("waits while the card is paused and goes out once on resume, as one input", async () => {
    const t = await teamCard(pair);
    const [coder, tester] = [t.thread("coder").id, t.thread("tester").id];
    await t.cli("root", ["pause", "env"]);
    expect((await t.tool(coder, "message", { to: ["tester"], text: "one" })).waitingFor).toEqual(["tester"]);
    await t.tool(coder, "message", { to: ["tester"], text: "two" });
    await t.reconcile();
    expect(t.sentTo(tester)).toEqual([]);
    expect((await t.view()).messages.map(message => message.waitingFor)).toEqual([["tester"], ["tester"]]);
    await t.cli("root", ["resume", "env"]);
    expect(t.sentTo(tester)).toHaveLength(1);
    expect(t.sentTo(tester)[0]).toMatch(/one[\s\S]*two/);
    await t.reconcile();
    expect(t.sentTo(tester)).toHaveLength(1);
  });

  it("does not restart a member the user stopped, until the user does", async () => {
    const t = await teamCard(pair);
    const [coder, tester] = [t.thread("coder").id, t.thread("tester").id];
    t.thread("tester").status = "idle";
    t.lastEvent.set(tester, { type: "system/thread/interrupted", data: { reason: "manual-stop" } });
    expect((await t.tool(coder, "message", { to: ["tester"], text: "Go on" })).waitingFor).toEqual(["tester"]);
    await t.reconcile();
    expect(t.sentTo(tester)).toEqual([]);
    await t.rpc("sendTeamMessage", { to: ["tester"], text: "You may go on" });
    expect(t.sentTo(tester)[0]).toMatch(/Go on[\s\S]*You may go on/);
  });

  it("wakes a member whose turn a host restart ended", async () => {
    const t = await teamCard(pair);
    const tester = t.thread("tester").id;
    t.thread("tester").status = "idle";
    t.harness.sdk.stub("threads.events.list", async () => [{ type: "turn/completed", data: { status: "interrupted" } },
      { type: "system/thread/interrupted", data: { reason: "host-daemon-restarted" } }, { type: "client/turn/requested", data: { requestId: "r" } }] as never);
    expect((await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Go on" })).sentTo).toEqual(["tester"]);
    expect(t.sentTo(tester)).toHaveLength(1);
  });

  it("sends again after a failed send and a reload", async () => {
    const t = await teamCard(pair);
    const tester = t.thread("tester").id;
    t.fail.send = 1;
    expect((await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Keep me" })).waitingFor).toEqual(["tester"]);
    t.bb.storage.database().prepare("UPDATE team_deliveries SET status = 'sending'").run(); // The plugin stopped inside a send.
    await t.reload();
    await t.reconcile();
    expect(t.sentTo(tester)).toEqual([]); // A failed send waits before the next one.
    await t.force();
    expect(t.sentTo(tester)).toEqual([expect.stringContaining("Keep me")]);
  });
});

describe("team members", () => {
  it("join and leave while the step runs, by any member, the user, or themselves", async () => {
    const t = await teamCard(undefined);
    expect(t.threads.filter(thread => thread.title?.startsWith("Team "))).toHaveLength(0);
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    await t.tool(t.thread("coder").id, "team", { add: [{ name: "helper", responsibility: "Help", providerId: "claude-code" }] });
    expect(t.spawns.at(-1)).toMatchObject({ providerId: "claude-code", model: "large", reasoningLevel: "low" });
    await t.rpc("addTeamMembers", { members: [{ name: "guest", responsibility: "Look", threadId: "root" }] });
    expect(t.sentTo("root")[0]).toContain("You are now in this team as guest");
    await expect(t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Again" }] })).rejects.toThrow(/already has a member coder/);

    const { task } = await t.tool(t.lead().id, "team_task", { change: { action: "create", title: "Parser", for: "helper" } });
    expect(await t.tool(t.thread("coder").id, "team", { remove: "helper" })).toMatchObject({ left: "helper", releasedTasks: [task.id] });
    await expect(t.tool(t.thread("helper").id, "message", { to: ["lead"], text: "Hi" })).rejects.toThrow(/not in the team/);
    await t.tool(t.thread("coder").id, "team", { remove: "coder" });
    expect((await t.view()).members.map(member => member.name)).toEqual(["lead", "guest"]);
  });

  it("starts 50 members, reaches them all, and leaves idle ones alone", async () => {
    const names = Array.from({ length: 50 }, (_, index) => `m${index + 1}`);
    const t = await teamCard(names.map(name => ({ name, responsibility: `Part ${name}`, groups: [Number(name.slice(1)) % 2 ? "odd" : "even"] })));
    expect(t.threads.filter(thread => thread.title?.startsWith("Team "))).toHaveLength(50);
    for (const name of names) t.thread(name).status = "idle";
    t.lead().status = "active";
    await t.reconcile();
    expect(t.sends).toHaveLength(0);
    expect((await t.tool(t.lead().id, "message", { to: ["odd"], text: "Start" })).sentTo).toHaveLength(25);
    expect((await t.tool(t.lead().id, "message", { to: ["all"], text: "Stop" })).sentTo).toHaveLength(50);
  });

  it("finds a member whose start response was lost instead of starting it twice", async () => {
    const t = await teamCard(undefined);
    t.fail.spawn = "lost";
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    expect((await t.view()).members[1]).toMatchObject({ name: "coder", status: "starting" });
    await t.cli("root", ["reconcile"]);
    expect((await t.view()).members[1]).toMatchObject({ threadId: t.thread("coder").id, status: "working" });
    expect(t.spawns.filter(spawn => spawn.title.startsWith("Team coder"))).toHaveLength(1);
  });

  it("tells the lead once when a member cannot start", async () => {
    const t = await teamCard(undefined);
    t.fail.spawn = "refused";
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    for (let pass = 0; pass < 4; pass++) await t.cli("root", ["reconcile"]);
    expect((await t.view()).members[1]).toMatchObject({ status: "failed", error: "No such model" });
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringMatching(/Member coder did not start: No such model/)]);
  });
});

describe("shared tasks", () => {
  it("lets one member claim a task, and wakes the owner of a task when the tasks it needs end", async () => {
    const t = await teamCard(pair);
    const [coder, tester, lead] = [t.thread("coder").id, t.thread("tester").id, t.lead().id];
    const change = async (threadId: string, value: object) => t.tool(threadId, "team_task", { change: value });
    const code = (await change(lead, { action: "create", title: "Code" })).task;
    const docs = (await change(lead, { action: "create", title: "Docs", for: "coder" })).task;
    const test = (await change(lead, { action: "create", title: "Test", for: "tester", needs: [code.id, docs.id] })).task;
    expect(test.status).toBe("waiting");
    expect(t.sentTo(coder)).toEqual([expect.stringContaining(`Task #${docs.id} is for you: Docs`)]);
    expect(t.sentTo(tester)).toEqual([]);
    await change(coder, { action: "claim", id: code.id });
    await expect(change(tester, { action: "claim", id: code.id })).rejects.toThrow(/belongs to coder/);
    await expect(change(tester, { action: "claim", id: test.id })).rejects.toThrow(/waits for/);
    await change(coder, { action: "done", id: code.id, result: "In parser.ts" });
    await change(coder, { action: "give", id: docs.id, to: "lead" });
    expect(t.sentTo(tester)).toEqual([]);
    await change(lead, { action: "cancel", id: docs.id });
    expect(t.sentTo(tester)).toEqual([expect.stringMatching(new RegExp(`Task #${test.id} is ready for you: Test[\\s\\S]*In parser.ts`))]);
  });
});

describe("changes while a team call waits for bb", () => {
  it("does not deliver a message if the member leaves during the thread check", async () => {
    const t = await teamCard(pair);
    const tester = t.thread("tester");
    tester.status = "idle";
    t.harness.sdk.stub("threads.events.list", async () => {
      await t.rpc("removeTeamMember", { name: "tester" });
      return [];
    });
    const result = await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Old work" });
    expect(t.sentTo(tester.id)).toEqual([]);
    expect(result.failedFor).toHaveLength(1);
  });

  it("does not retry a failed send to the next member with the same name", async () => {
    const t = await teamCard(pair);
    const send = t.bb.sdk.threads.send;
    t.harness.sdk.stub("threads.send", async () => {
      await t.rpc("removeTeamMember", { name: "tester" });
      throw new Error("Send failed");
    });
    await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Old work" });
    t.harness.sdk.stub("threads.send", send);
    await t.rpc("addTeamMembers", { members: [{ name: "tester", responsibility: "New work" }] });
    expect((await t.view()).messages[0]?.failedFor).toEqual(["tester"]);
    expect(t.sends).toHaveLength(0);
  });

  it("does not start a member removed while bb reads the lead options", async () => {
    const t = await teamCard(undefined);
    t.harness.sdk.stub("threads.defaultExecutionOptions", async () => {
      await t.rpc("removeTeamMember", { name: "helper" });
      return null;
    });
    await t.rpc("addTeamMembers", { members: [{ name: "helper", responsibility: "Help" }] });
    expect(t.thread("helper")).toBeUndefined();
  });

  it("holds a message during a stop and after a turn ends as interrupted", async () => {
    const t = await teamCard(pair);
    const tester = t.thread("tester");
    (tester as { status: string }).status = "stopping";
    await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Wait" });
    tester.status = "idle";
    t.lastEvent.set(tester.id, { type: "turn/completed", data: { status: "interrupted" } });
    await t.reconcile();
    expect(t.sentTo(tester.id)).toEqual([]);
    await t.rpc("sendTeamMessage", { to: ["tester"], text: "Continue" });
    expect(t.sentTo(tester.id)).toEqual([expect.stringMatching(/Wait[\s\S]*Continue/)]);
  });
});

describe("the end of a team step", () => {
  it("waits if a member starts work while the board checks the files", async () => {
    const t = await teamCard(pair.slice(0, 1));
    const coder = t.thread("coder");
    coder.status = "idle";
    await t.receipt(t.lead().id);
    const read = t.snapshot.git.workspaceStatus;
    t.snapshot.git.workspaceStatus = async input => {
      coder.status = "active";
      return read(input);
    };
    await t.idle(t.lead().id);
    expect(coder.status).toBe("active");
    expect(t.stage()).toBe("tdd");
    t.snapshot.git.workspaceStatus = read;
    await t.idle(coder.id);
    expect(t.stage()).toBe("quality");
  });

  it("waits for queued work in another Git Worktree", async () => {
    const t = await teamCard(undefined);
    const guest = { ...t.threads[0]!, id: "guest", environmentId: "other" };
    t.threads.push(guest);
    await t.tool(guest.id, "team", { environmentId: "env", add: [{ name: "guest", responsibility: "Look", threadId: guest.id }] });
    let queued = true;
    t.harness.sdk.stub("threads.queuedMessages.list", async ({ threadId }) => threadId === guest.id && queued ? [{ id: "queued" }] : []);
    await t.receipt(t.lead().id);
    await t.idle(t.lead().id);
    expect(t.stage()).toBe("tdd");
    queued = false;
    await t.idle(guest.id);
    expect(t.stage()).toBe("quality");
  });

  it("ends the team on the last local step when the board saves its outcome", async () => {
    const t = await teamCard(undefined);
    await t.receipt(t.lead().id);
    await t.idle(t.lead().id);
    const lead = t.threads.at(-1)!;
    await t.tool(lead.id, "team", { add: [{ name: "reader", responsibility: "Read" }] });
    const reader = t.thread("reader");
    await t.idle(reader.id);
    await t.receipt(lead.id, "quality check");
    await t.idle(lead.id);
    expect((await t.tool(lead.id, "get_context")).setupComplete).toBe(true);
    await expect(t.tool(reader.id, "message", { to: ["lead"], text: "Late" })).rejects.toThrow(/ended/);
    const after = await t.view();
    expect(after.canStart).toBe(false);
    expect(after.team).toMatchObject({ id: after.earlier[0]!.id, current: false });
    expect(after.members.map(member => member.name)).toContain("reader");
  });
  it("keeps delivering when a failed member has no retry request", async () => {
    const t = await teamCard(pair);
    const coder = t.thread("coder");
    (coder as { status: string }).status = "error";
    t.fail.send = 1;
    await t.tool(t.lead().id, "message", { to: ["tester"], text: "Check" });
    await t.force();
    expect(t.sentTo(t.thread("tester").id)).toEqual([expect.stringContaining("Check")]);
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringContaining("coder")]);
  });

  it("shows an archived member as failed and tells the lead once", async () => {
    const t = await teamCard(pair);
    const coder = t.thread("coder");
    coder.status = "idle";
    coder.archivedAt = Date.now();
    await t.reconcile();
    await t.reconcile();
    expect((await t.view()).members[1]?.status).toBe("failed");
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringMatching(/coder.*archived/)]);
  });
});

describe("changes to the Task Setup", () => {
  it("starts new planned members on Plan Recovery and keeps the others once", async () => {
    const t = await teamCard(pair);
    await t.tool(t.lead().id, "team", { remove: "tester" });
    await t.idle(t.thread("tester").id);
    await t.idle(t.thread("coder").id);
    await t.tool(t.lead().id, "recover", { reason: "Need help with the build" });
    await t.idle(t.lead().id);
    const plan = [...pair, { name: "helper", responsibility: "Help" }];
    await t.tool(t.planner.id, "apply_setup", { setup: { summary: "Help", steps: [step("build", "tdd", plan), step("quality", "quality")] } });
    await t.idle(t.planner.id);
    expect((await t.view()).members.map(member => member.name)).toEqual(["lead", "coder", "helper"]);
    expect(t.spawns.filter(row => row.title.startsWith("Team coder"))).toHaveLength(1);
  });

  async function watchWithGuest() {
    const t = await teamCard(undefined, { pr: true });
    await t.receipt(t.lead().id);
    await t.idle(t.lead().id);
    expect(t.stage()).toBe("pr");
    const owner = t.threads.at(-1)!;
    owner.status = "idle";
    const guest = { ...t.threads[0]!, id: "guest", environmentId: "other" };
    t.threads.push(guest);
    await t.tool(owner.id, "team", { add: [{ name: "guest", responsibility: "Review", threadId: guest.id }] });
    return { t, owner, guest };
  }

  it("waits for a guest before Reopen and leaves its team in history", async () => {
    const { t, owner, guest } = await watchWithGuest();
    const { taskRevision } = await t.tool(owner.id, "get_context");
    const reopen = () => t.tool(t.planner.id, "reopen", { taskRevision, reason: "User requested changes" });
    await expect(reopen()).rejects.toThrow(/team|guest/i);
    await t.idle(guest.id);
    await reopen();
    expect(t.stage()).toBe("design");
    expect((await t.view()).team?.current).not.toBe(true);
    await expect(t.tool(guest.id, "message", { to: ["lead"], text: "Late" })).rejects.toThrow(/ended/);
  });

  it("keeps a working team on PR Watch when a new delivery checks for a merge", async () => {
    const { t, guest } = await watchWithGuest();
    t.harness.sdk.stub("plugins.callRpc", async (args: { pluginId: string }) => args.pluginId === "bb--github-pr-status"
      ? { env: { outcome: "available", pullRequest: { state: "merged", headRefName: "old", url: "https://example.com/pull/42" } } }
      : t.snapshot.sdk.plugins.callRpc(args as never));
    const deliver = () => t.tool("root", "deliver", { stage: "design", task: { outcome: "Next", scope: ["src"], decisions: [], requiredChecks: ["Regression"], allowedActions: ["Edit"] } });
    await expect(deliver()).rejects.toThrow();
    expect(t.stage()).toBe("pr");
    await t.idle(guest.id);
    expect(t.stage()).toBe("done");
    await deliver();
    expect(t.stage()).toBe("design");
    expect((await t.view()).team?.current).not.toBe(true);
  });
});

describe("large teams", () => {
  it("reads each shared Execution Choice and the lead options once per start", async () => {
    const t = await teamCard(Array.from({ length: 100 }, (_, i) => ({ name: `m${i}`, responsibility: `Part ${i}` })), { start: false });
    const sdk = t.harness.inspection.sdk;
    const calls = sdk.calls.length;
    await t.idle(t.planner.id);
    expect(t.spawns.filter(row => row.title.startsWith("Team "))).toHaveLength(100);
    const starts = sdk.calls.slice(calls);
    expect(starts.filter(row => row.path === "providers.models").length).toBeLessThanOrEqual(2);
    expect(starts.filter(row => row.path === "threads.defaultExecutionOptions").length).toBeLessThanOrEqual(2);
  });
});

describe("messages and concurrent work", () => {
  it("sends a burst once in message order", async () => {
    const t = await teamCard(pair);
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) =>
      t.tool(t.thread("coder").id, "message", { to: ["tester", "checks"], text: `Change ${i}` })));
    const ids = t.sentTo(t.thread("tester").id).join("\n").match(/Message #\d+/g);
    expect(ids).toEqual(results.map(result => `Message #${result.id}`));
  });

  it("keeps a receipt while bb retries a message to an idle member", async () => {
    const t = await teamCard(pair.slice(0, 1));
    const coder = t.thread("coder");
    coder.status = "idle";
    t.fail.send = 2;
    await t.tool(t.lead().id, "message", { to: ["coder"], text: "Check" });
    await t.receipt(t.lead().id);
    await t.idle(t.lead().id);
    expect(t.stage()).toBe("tdd");
    await t.force();
    await t.force();
    expect(t.sentTo(coder.id)).toEqual([expect.stringContaining("Check")]);
    expect(t.stage()).toBe("tdd");
    await t.idle(coder.id);
    expect(t.stage()).toBe("quality");
  });

  it("cannot add the same thread under two names at the same time", async () => {
    const t = await teamCard(undefined);
    const add = (name: string) => t.rpc("addTeamMembers", { members: [{ name, responsibility: name, threadId: "root" }] });
    await Promise.allSettled([add("first"), add("second")]);
    expect((await t.view()).members.filter(member => member.threadId === "root")).toHaveLength(1);
    expect(t.sentTo("root")).toHaveLength(1);
  });
});

it("reports a message failure when bb cannot read a member after five tries", async () => {
  const t = await teamCard(pair);
  t.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
    if (threadId === t.thread("tester").id) throw new Error("Cannot read thread");
    return t.threads.find(thread => thread.id === threadId);
  });
  await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Check" });
  for (let i = 0; i < 4; i++) await t.force();
  expect((await t.view()).messages[0]?.failedFor).toEqual(["tester"]);
  // The sender was told that the message waits, so it hears that it did not arrive.
  await vi.waitFor(() => expect(t.sentTo(t.thread("coder").id)).toHaveLength(1));
  expect(t.sentTo(t.thread("coder").id)).toEqual([expect.stringMatching(/from board .*\nMessage #1 did not reach tester/)]);
});

describe("Teams in a Parallel Group", () => {
  const parallel = [
    { ...step("build", "tdd"), parallel: "work" },
    { ...step("hunt", "tdd"), parallel: "work", execution: { ...execution, providerId: "claude-code", model: "large" } },
    step("quality", "quality"),
  ];

  it("uses the Execution Choice of the step that planned the member", async () => {
    const steps = parallel.map(row => row.id === "hunt" ? { ...row, team: [{ name: "helper", responsibility: "Read" }] } : row);
    const t = await teamCard(undefined, { steps });
    expect(t.spawns.find(row => row.title.startsWith("Team helper"))).toMatchObject({ providerId: "claude-code", model: "large" });
  });

  it("keeps a held message away from a replacement worker after Plan Recovery", async () => {
    const t = await teamCard(undefined, { steps: parallel });
    const hunt = (await t.view()).members.find(row => row.name === "hunt")!.threadId!;
    t.threads.find(row => row.id === hunt)!.status = "idle";
    t.lastEvent.set(hunt, { type: "system/thread/interrupted", data: { reason: "manual-stop" } });
    await t.tool(t.lead().id, "message", { to: ["hunt"], text: "Old work" });
    await t.tool(t.lead().id, "recover", { reason: "Change the plan" });
    await t.idle(t.lead().id);
    await t.tool(t.planner.id, "apply_setup", { setup: { summary: "Recovery", steps: parallel } });
    await t.idle(t.planner.id);
    const next = (await t.view()).members.find(row => row.name === "hunt")!.threadId!;
    expect(next).not.toBe(hunt);
    expect(t.sentTo(next)).toEqual([]);
    expect((await t.view()).messages[0]?.failedFor).toEqual(["hunt"]);
  });
});

it("checks membership on the selected Worktree Card when changing its Team", async () => {
  const t = await teamCard(pair);
  t.bb.storage.database().prepare("INSERT INTO worktree_cards(environment_id, stage, updated_at, owner_thread_id) VALUES ('other', 'tdd', 1, 'root')").run();
  const guest = { ...t.threads[0]!, id: "guest", environmentId: "other" };
  t.threads.push(guest);
  await t.tool(guest.id, "team", { environmentId: "other", add: [{ name: "guest", responsibility: "Look", threadId: guest.id }] });
  await expect(t.tool(t.thread("coder").id, "team", { environmentId: "other", remove: "guest" })).rejects.toThrow(/not in the team/);
  expect((await t.tool(guest.id, "team")).you).toBe("guest");
});

it("checks planned group names as it does when a member joins", async () => {
  await expect(teamCard([...pair, { name: "checks", responsibility: "Look" }]).then(() => "accepted")).rejects.toThrow(/group/);
});

it("does not treat a failed thread lookup as proof that a member stopped", async () => {
  const t = await teamCard(pair.slice(0, 1));
  const coder = t.thread("coder");
  coder.status = "idle";
  await t.receipt(t.lead().id);
  const read = t.snapshot.git.workspaceStatus;
  t.snapshot.git.workspaceStatus = async input => {
    coder.status = "active";
    t.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (threadId === coder.id) throw new Error("Read failed");
      return t.threads.find(thread => thread.id === threadId);
    });
    return read(input);
  };
  await t.idle(t.lead().id);
  expect(t.stage()).toBe("tdd");
});

const one = pair.slice(0, 1);
/** Ends a member's turn with an error. Each failed turn has its own request. */
async function failTurn(t: Awaited<ReturnType<typeof teamCard>>, name: string, requestId: string) {
  const thread = t.thread(name) as { id: string; status: string };
  thread.status = "error";
  t.lastEvent.set(thread.id, { type: "client/turn/requested", data: { requestId } } as never);
  await t.harness.behavior.emitThreadEvent("thread.failed", { thread } as never);
}

describe("failures around a team", () => {
  it("wakes the lead when a member changes files after an early receipt", async () => {
    const t = await teamCard(one);
    const lead = t.lead().id;
    expect(await t.receipt(lead)).toMatchObject({ recorded: true, waitingForTeam: ["coder"] });
    await t.idle(lead);
    t.snapshot.files.set("src/file.ts", { content: "coder finished" });
    await t.idle(t.thread("coder").id);
    await t.reconcile();
    expect(t.sentTo(lead)).toEqual([expect.stringContaining("that receipt is stale")]);
    expect(t.stage()).toBe("tdd");
  });

  it("asks a thread in two teams which one it means", async () => {
    const t = await teamCard([{ name: "tester", responsibility: "Test" }]);
    t.bb.storage.database().prepare("INSERT INTO worktree_cards(environment_id, stage, updated_at, owner_thread_id) VALUES ('other', 'tdd', 1, 'other-lead')").run();
    t.threads.push({ ...t.threads[0]!, id: "other-lead", environmentId: "other" }, { ...t.threads[0]!, id: "other-tester", environmentId: "other" });
    await t.tool("other-lead", "team", { environmentId: "other", add: [{ name: "tester", responsibility: "Test other", threadId: "other-tester" }] });
    await t.tool(t.lead().id, "team", { add: [{ name: "advisor", responsibility: "Advise", threadId: "other-lead" }] });
    t.sends.length = 0;
    await expect(t.tool("other-lead", "message", { to: ["tester"], text: "Drop the old parser" })).rejects.toThrow(/more than one team.*env .*other /);
    await t.tool("other-lead", "message", { to: ["tester"], text: "Drop the old parser", environmentId: "other" });
    expect(t.sends.map(send => send.threadId)).toEqual(["other-tester"]);
  });

  it("waits for the retries of a failed member and tells the lead when they end", async () => {
    const t = await teamCard(one);
    let retries = 0;
    t.harness.sdk.stub("threads.retry", async () => { retries++; (t.thread("coder") as { status: string }).status = "active"; return { ok: true } as never; });
    await t.receipt(t.lead().id);
    await t.idle(t.lead().id);
    await failTurn(t, "coder", "first");
    await failTurn(t, "coder", "second");
    expect([retries, t.stage()]).toEqual([1, "tdd"]); // The second retry waits for its pause.
    await t.force();
    await failTurn(t, "coder", "third");
    await t.force();
    expect(retries).toBe(2);
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringContaining("its retries ended")]);
  });

  it.each(["lost", "restart"])("tells the lead when nobody knows if a retry started: %s", async how => {
    const t = await teamCard(one);
    t.harness.sdk.stub("threads.retry", async () => { throw new Error("host is away"); });
    if (how === "restart") t.bb.storage.database().prepare("INSERT INTO worktree_thread_retries SELECT 'member:' || id, thread_id, 'first', 'claimed', 1, NULL FROM team_members").run();
    await failTurn(t, "coder", "first");
    for (let i = 0; i < 2; i++) await t.reconcile();
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringContaining("does not know if its retry started")]);
  });

  it("tells the lead once when a member's thread was deleted", async () => {
    const t = await teamCard(one);
    const { id } = t.thread("coder");
    t.threads.splice(t.threads.findIndex(row => row.id === id), 1);
    t.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      const found = t.threads.find(row => row.id === threadId);
      if (!found) throw new Error("HTTP 404: Thread not found");
      return found;
    });
    for (let i = 0; i < 2; i++) await t.reconcile();
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringContaining("archived or deleted thread")]);
  });

  it("finds the thread of the last start when its response was lost", async () => {
    const t = await teamCard(undefined);
    t.fail.spawn = "refused";
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    await t.force();
    t.fail.spawn = "lost";
    for (let i = 0; i < 2; i++) await t.force();
    expect((await t.view()).members[1]).toMatchObject({ threadId: t.thread("coder").id, status: "working" });
    expect(t.sentTo(t.lead().id)).toEqual([]);
  });

  it("knows a member by its thread before the board saw its start", async () => {
    const t = await teamCard(undefined);
    t.fail.spawn = "lost";
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    const coder = t.thread("coder").id;
    expect((await t.tool(coder, "message", { to: ["lead"], text: "Hi" })).sentTo).toEqual(["lead"]);
    expect((await t.view()).members[1]).toMatchObject({ name: "coder", threadId: coder });
  });

  it("tells the lead about a thread that starts after its member was removed", async () => {
    const t = await teamCard(undefined);
    t.hook.after = () => t.tool(t.lead().id, "team", { remove: "coder" });
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    await t.reconcile();
    expect(t.sentTo(t.lead().id)).toEqual([expect.stringContaining(`Thread ${t.thread("coder").id} works on`)]);
  });

  it("starts a planned member again after Plan Recovery corrects it", async () => {
    const t = await teamCard(pair, { start: false });
    let broken = true;
    t.hook.before = request => { if (broken && request.title.startsWith("Team tester")) throw new Error("No such model"); };
    await t.idle(t.planner.id);
    for (let i = 0; i < 3; i++) await t.force();
    expect((await t.view()).members.find(member => member.name === "tester")!.status).toBe("failed");
    t.thread("coder").status = "idle";
    await t.tool(t.lead().id, "recover", { reason: "tester cannot start" });
    await t.idle(t.lead().id);
    broken = false;
    await t.tool(t.planner.id, "apply_setup", { setup: { summary: "Fix", steps: [step("build", "tdd", [pair[0]!, { name: "tester", responsibility: "Write the tests" }]), step("quality", "quality")] } });
    await t.idle(t.planner.id);
    expect(t.thread("tester")).toBeDefined();
    expect((await t.view()).members.filter(member => member.name === "tester")).toMatchObject([{ status: "working" }]);
  });

  it("drops the worker of a split Parallel Group from the team", async () => {
    const steps = [{ ...step("build", "tdd"), parallel: "work" }, { ...step("hunt", "tdd"), parallel: "work" }, step("quality", "quality")];
    const t = await teamCard(undefined, { steps });
    const hunt = (await t.view()).members.find(member => member.name === "hunt")!.threadId;
    await t.tool(t.lead().id, "recover", { reason: "Run them one after the other" });
    t.threads.find(row => row.id === hunt)!.status = "idle";
    await t.idle(t.lead().id);
    await t.tool(t.planner.id, "apply_setup", { setup: { summary: "Split", steps: [step("build", "tdd"), step("hunt", "tdd"), step("quality", "quality")] } });
    await t.idle(t.planner.id);
    await t.reconcile();
    expect((await t.view()).members.map(member => member.name)).toEqual(["lead"]);
  });

  it("keeps a card without a setup in its stage while a member works, for the user and the lead", async () => {
    const t = await teamCard(undefined, { bare: true });
    await t.rpc("moveCard", { stage: "tdd" });
    await t.tool("root", "get_context");
    await t.tool("root", "team", { add: [{ name: "coder", responsibility: "Code", providerId: "codex", model: "small", reasoningLevel: "low" }] });
    t.threads[0]!.status = "idle";
    await expect(t.rpc("moveCard", { stage: "quality" })).rejects.toThrow(/still working/);
    expect(await t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "quality" }, { threadId: "root", projectId: "project" })).toMatch(/still working/);
    expect(t.stage()).toBe("tdd");
  });

  it("does not send a message again when it arrived and only the reply was lost", async () => {
    const t = await teamCard(pair);
    const tester = t.thread("tester").id;
    const got: string[] = [];
    t.harness.sdk.stub("threads.send", async (request: { input: { text: string }[] }) => {
      got.push(request.input[0]!.text);
      t.lastEvent.set(tester, { type: "client/turn/requested", data: { requestId: "r", input: request.input } } as never);
      throw new Error("socket hang up");
    });
    await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Run the migration once" });
    for (let i = 0; i < 3; i++) await t.force();
    expect(got).toHaveLength(1);
    expect((await t.view()).messages[0]).toMatchObject({ waitingFor: [], failedFor: [] });
  });

  it("keeps every message in order through a short outage with several writers", async () => {
    const t = await teamCard(pair);
    t.fail.send = 1;
    for (let i = 0; i < 6; i++) await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: `change ${i}` });
    expect(t.sentTo(t.thread("tester").id)).toEqual([]);
    await t.force();
    expect(t.sentTo(t.thread("tester").id).join().match(/change \d/g)).toEqual(Array.from({ length: 6 }, (_, i) => `change ${i}`));
  });

  it("stops after five failed sends to a member from before Captains that is named captain", async () => {
    const t = await teamCard(pair);
    t.bb.storage.database().prepare("UPDATE team_members SET name = 'captain' WHERE name = 'coder'").run();
    t.fail.send = 5;
    await t.tool(t.lead().id, "message", { to: ["captain"], text: "Start" });
    for (let i = 0; i < 4; i++) await t.force();
    expect((await t.view()).messages).toContainEqual(expect.objectContaining({ text: "Start", failedFor: ["captain"] }));
  });

  it("wakes the lead each time the team talked and then went idle without a receipt", async () => {
    const t = await teamCard(one);
    const [coder, lead] = [t.thread("coder").id, t.lead().id];
    for (let round = 1; round <= 4; round++) {
      t.lastEvent.set(lead, { id: `turn-${round}`, type: "turn/completed", createdAt: Date.now(), data: { status: "completed" } } as never);
      t.lead().status = "idle";
      await t.idle(coder);
      expect(t.sentTo(lead)).toHaveLength(round);
      await t.tool(lead, "message", { to: ["coder"], text: `round ${round}` });
    }
  });

  it("keeps a team that the user made before the setup was accepted", async () => {
    const t = await teamCard(undefined, { late: true });
    await t.rpc("addTeamMembers", { members: [{ name: "scout", responsibility: "Read", providerId: "codex", model: "small", reasoningLevel: "low" }] });
    await t.tool(t.planner.id, "apply_setup", { setup: { summary: "Flow", steps: [step("build", "tdd"), step("quality", "quality")] } });
    await t.idle(t.planner.id);
    expect((await t.view()).members.map(member => member.name)).toContain("scout");
  });

  it("does not show a team to a thread of another project", async () => {
    const t = await teamCard(pair);
    t.threads.push({ ...t.threads[0]!, id: "stranger", projectId: "other", environmentId: "elsewhere" });
    await expect(t.tool("stranger", "team", { environmentId: "env" })).rejects.toThrow(/another project/);
  });

  it("counts a member whose thread attaches while the board reads the team", async () => {
    const t = await teamCard(one);
    t.thread("coder").status = "idle";
    const lead = t.lead();
    await t.receipt(lead.id);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.hook.after = async request => { if (request.title.startsWith("Team late")) await gate; };
    const adding = t.rpc("addTeamMembers", { members: [{ name: "late", responsibility: "Late" }] }) as Promise<unknown>;
    while (!t.thread("late")) await new Promise(resolve => setTimeout(resolve, 1));
    const attached = () => (t.bb.storage.database().prepare("SELECT thread_id AS id FROM team_members WHERE name = 'late'").get() as { id: string | null }).id;
    let armed = false;
    const read = t.snapshot.git.workspaceStatus;
    t.snapshot.git.workspaceStatus = async input => { armed = true; return read(input); };
    t.harness.sdk.stub("threads.get", async ({ threadId }: { threadId: string }) => {
      if (armed) { release(); for (let i = 0; i < 50 && !attached(); i++) await new Promise(resolve => setTimeout(resolve, 1)); }
      return t.threads.find(row => row.id === threadId);
    });
    lead.status = "idle";
    // An event of another worktree does not wait for the start that is still open.
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: { ...lead, environmentId: "none" }, lastAssistantText: "Done.\n[workflow:tdd-complete]" } as never);
    expect([armed, t.stage()]).toEqual([true, "tdd"]);
    release();
    await adding;
  });

  it("starts a member once when bb restarts during its start", async () => {
    const t = await teamCard(undefined);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.hook.after = () => gate;
    const adding = t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] }).catch(() => {});
    while (!t.thread("coder")) await new Promise(resolve => setTimeout(resolve, 1));
    await t.reload();
    release();
    await adding;
    t.hook.after = undefined;
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 130_000 });
    try { await t.reconcile(); } finally { vi.useRealTimers(); }
    expect((await t.view()).members[1]).toMatchObject({ threadId: t.thread("coder").id });
    expect(t.spawns.filter(spawn => spawn.title.startsWith("Team coder"))).toHaveLength(1);
  });

  it("starts each member and sends its task once when the user resumes a paused card", async () => {
    const t = await teamCard(undefined);
    await t.cli("root", ["pause", "env"]);
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    await t.tool(t.lead().id, "team_task", { change: { action: "create", title: "Parser", for: "coder" } });
    await t.reconcile();
    expect(t.thread("coder")).toBeUndefined();
    await t.cli("root", ["resume", "env"]);
    expect(t.spawns.filter(spawn => spawn.title.startsWith("Team coder"))).toHaveLength(1);
    expect(t.sentTo(t.thread("coder").id)).toHaveLength(1);
  });

  it("delivers a held message when the user starts the stopped member again", async () => {
    const t = await teamCard(pair);
    const tester = t.thread("tester");
    tester.status = "idle";
    t.lastEvent.set(tester.id, { type: "system/thread/interrupted", data: { reason: "manual-stop" } } as never);
    await t.tool(t.thread("coder").id, "message", { to: ["tester"], text: "Later" });
    expect(t.sentTo(tester.id)).toEqual([]);
    tester.status = "active";
    await t.harness.behavior.emitThreadEvent("thread.active", { thread: tester } as never);
    expect(t.sentTo(tester.id)).toHaveLength(1);
  });
});

/** Gives the thread a finished turn of its own, as bb does for each turn. */
const endTurn = (t: Awaited<ReturnType<typeof teamCard>>, id: string, turn: number) =>
  t.lastEvent.set(id, { id: `turn-${turn}`, type: "turn/completed", createdAt: Date.now(), data: { status: "completed" } } as never);

describe("a team that waits", () => {
  it("wakes a lead that only writes to the user two times, not without end", async () => {
    const t = await teamCard(one);
    const lead = t.lead().id;
    await t.idle(t.thread("coder").id);
    for (let turn = 1; turn <= 5; turn++) {
      await t.tool(lead, "message", { to: ["user"], text: `I wait for your decision (${turn})` });
      endTurn(t, lead, turn);
      await t.idle(lead);
    }
    expect(t.sentTo(lead)).toHaveLength(2);
  });

  it("wakes the lead at most ten times when the team talks but no receipt comes", async () => {
    const t = await teamCard(one);
    const [coder, lead] = [t.thread("coder").id, t.lead().id];
    for (let turn = 1; turn <= 14; turn++) {
      endTurn(t, lead, turn);
      t.lead().status = "idle";
      await t.idle(coder);
      await t.tool(lead, "message", { to: ["coder"], text: `round ${turn}` });
    }
    expect(t.sentTo(lead)).toHaveLength(10);
  });

  it("wakes the lead for each change of files after its receipt", async () => {
    const t = await teamCard(one);
    const lead = t.lead().id;
    await t.idle(t.thread("coder").id);
    for (let turn = 1; turn <= 4; turn++) {
      t.lead().status = "active";
      await t.receipt(lead);
      t.snapshot.files.set("src/file.ts", { content: `change ${turn}` });
      endTurn(t, lead, turn);
      await t.idle(lead);
      expect(t.sentTo(lead)).toHaveLength(turn);
    }
  });

  it("uses one try of a burst for one failed send", async () => {
    const t = await teamCard(pair);
    const [coder, tester] = [t.thread("coder").id, t.thread("tester").id];
    let tries = 0, release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    t.harness.sdk.stub("threads.send", async ({ threadId }: { threadId: string }) => {
      if (threadId === tester) { tries++; await gate; throw new Error("Request timed out"); }
      return { ok: true };
    });
    const all = [t.tool(coder, "message", { to: ["tester"], text: "Run the tests" })];
    await vi.waitFor(() => expect(tries).toBe(1));
    for (let i = 0; i < 5; i++) all.push(t.tool(coder, "message", { to: ["tester"], text: `Note ${i}` }));
    await new Promise(resolve => setTimeout(resolve, 20));
    release();
    await Promise.all(all);
    expect(tries).toBe(1);
    expect((await t.view()).messages.flatMap(message => message.failedFor)).toEqual([]);
  });

  it.each(["did not start", "archived", "left"])("tells the sender when its reader is gone: %s", async how => {
    const t = await teamCard(pair);
    const coder = t.thread("coder").id;
    if (how === "did not start") {
      t.fail.spawn = "refused";
      await t.tool(t.lead().id, "team", { add: [{ name: "helper", responsibility: "Help" }] });
    }
    const reader = how === "did not start" ? "helper" : "tester";
    if (how === "archived") Object.assign(t.thread("tester"), { archivedAt: 1 });
    if (how === "left") t.fail.send = 1;
    await t.tool(coder, "message", { to: [reader], text: "Which API do I use?" });
    if (how === "left") await t.tool(t.lead().id, "team", { remove: "tester" });
    if (how === "did not start") for (let i = 0; i < 4; i++) await t.force();
    await vi.waitFor(() => expect(t.sentTo(coder)).toEqual([expect.stringContaining(`did not reach ${reader}`)]));
  });

  it.each(["no turn to retry", "the retry was dropped"])("moves the card after it told the lead that a member cannot go on: %s", async how => {
    const t = await teamCard(one);
    const lead = t.lead().id;
    t.harness.sdk.stub("threads.retry", async () => ({ ok: true }) as never);
    const coder = t.thread("coder") as { id: string; status: string };
    coder.status = "error";
    t.lastEvent.set(coder.id, (how === "no turn to retry" ? { type: "system/error", data: {} } : { type: "client/turn/requested", data: { requestId: "first" } }) as never);
    await t.harness.behavior.emitThreadEvent("thread.failed", { thread: coder } as never);
    t.lastEvent.delete(lead);
    await t.receipt(lead);
    await t.idle(lead);
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
    try { await t.force(); } finally { vi.useRealTimers(); }
    expect(t.sentTo(lead)).toHaveLength(1);
    await t.idle(lead);
    expect(t.stage()).toBe("quality");
  });

  it("does not report a retry that ran for a long time and then failed as lost", async () => {
    const t = await teamCard(one);
    let retries = 0;
    t.harness.sdk.stub("threads.retry", async () => { retries++; (t.thread("coder") as { status: string }).status = "active"; return { ok: true } as never; });
    await t.receipt(t.lead().id);
    await t.idle(t.lead().id);
    await failTurn(t, "coder", "first");
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 3_600_000 });
    try { await failTurn(t, "coder", "second"); } finally { vi.useRealTimers(); }
    expect([retries, t.stage(), t.sentTo(t.lead().id)]).toEqual([2, "tdd", []]);
  });

  it("lets the user move a paused card with a message and a member that wait", async () => {
    const t = await teamCard(undefined, { bare: true });
    await t.rpc("moveCard", { stage: "tdd" });
    await t.tool("root", "get_context");
    const execution = { providerId: "codex", model: "small", reasoningLevel: "low" };
    await t.tool("root", "team", { add: [{ name: "coder", responsibility: "Code", ...execution }] });
    t.threads[0]!.status = "idle";
    await t.cli("root", ["pause", "env"]);
    await t.tool(t.thread("coder").id, "message", { to: ["lead"], text: "Done" });
    await t.tool(t.thread("coder").id, "team", { add: [{ name: "helper", responsibility: "Help", ...execution }] });
    await expect(t.rpc("moveCard", { stage: "quality" })).rejects.toThrow(/still working/); // The coder's turn still runs.
    t.thread("coder").status = "idle";
    await t.rpc("moveCard", { stage: "quality" });
    expect(t.stage()).toBe("quality");
  });

  it("names the thread of a removed member whose start had no answer", async () => {
    const t = await teamCard(undefined);
    t.fail.spawn = "lost";
    await t.tool(t.lead().id, "team", { add: [{ name: "coder", responsibility: "Code" }] });
    expect((await t.tool(t.lead().id, "team", { remove: "coder" })).note).toContain(t.thread("coder").id);
  });

  it("does not call a thread a member of the card after it only joined and left", async () => {
    const t = await teamCard(one);
    await t.rpc("addTeamMembers", { members: [{ name: "advisor", responsibility: "Look", threadId: "root" }] });
    await t.rpc("removeTeamMember", { name: "advisor" });
    const card = (await t.harness.behavior.callRpc("getBoard", { projectId: null }) as { cards: { threads: { id: string; isMember: boolean }[] }[] }).cards[0]!;
    expect(card.threads.find(thread => thread.id === "root")!.isMember).toBe(false);
  });
});
