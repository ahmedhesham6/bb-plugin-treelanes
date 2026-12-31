import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import type { ProviderInfo, ThreadEventRow } from "@get-bb/plugin-sdk";
import plugin from "./server";
import { nextSetupStep, parallelGroup, setupPlanSchema, validateSetupRevision } from "./setup-plan";
import { validateSetupProposal } from "./setup-request";
import { makeWorkspaceSdk, shippedSkills } from "./test-workspace";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });

type Step = { id: string; title: string; stage: "tdd" | "quality" | "simplify" | "pr"; instructions: string; checks: string[]; parallel?: string; team?: { name: string; responsibility: string }[];
  execution: { providerId: string; model: string; reasoningLevel: "low"; skills: string[]; reason: string } };
const step = (id: string, stage: Step["stage"], extra: Partial<Step> = {}): Step => ({ id, title: `Step ${id}`, stage, instructions: "Do the work", checks: stage === "pr" ? [] : [`${id} check`],
  execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" }, ...extra });
const large = { providerId: "claude-code", model: "large", reasoningLevel: "low" as const, skills: [], reason: "Needs depth" };
const reviews = () => [step("review", "quality", { parallel: "reviews" }), step("hunt", "quality", { parallel: "reviews", execution: large }), step("simplify", "simplify"), step("pr", "pr")];

/** A card in Quality with the given steps. A spawned or messaged thread is active until idle() ends its turn. */
async function card(steps: Step[] = reviews(), options: { refuse?: string; lose?: string; start?: boolean; target?: "pr" | "local" } = {}) {
  const snapshot = makeWorkspaceSdk({ files: { "src/file.ts": { content: "new" } } });
  const root = { ...makeThreadResponse({ id: "root", projectId: "project", parentThreadId: null, status: "idle" }), environmentId: "env", environmentName: "test",
    environmentBranchName: "feat/test", environmentWorkspaceDisplayKind: "managed-worktree" as const };
  const threads = [root];
  const spawns: Array<{ prompt: string; title: string; providerId: string; model: string }> = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const retries: string[] = [];
  const turns = new Map<string, number>();
  const faults: { refuse?: string; lose?: string; sendFails?: boolean; models: string[]; onSpawnPrepare?: () => Promise<unknown> } = { refuse: options.refuse, lose: options.lose, models: ["small", "large"] };
  const names = (title: string, stepId: string | undefined) => Boolean(stepId && title.endsWith(`:${stepId}]`));
  const { bb, harness } = createFakePluginHost({
    pluginId: "treelanes", agentSkillIds: shippedSkills, settings: { startInDesign: false, useInitiatingThread: false },
    sdk: {
      providers: { list: async () => [], models: async () => ({ modelLoadError: null, permissionCeiling: "auto", selectedOnlyModels: [],
        providers: ["codex", "claude-code"].map(id => ({ id, available: true } as ProviderInfo)),
        models: faults.models.map(model => ({ id: model, model, displayName: model, description: "", isDefault: false, defaultReasoningEffort: "low" as const,
          supportedReasoningEfforts: [{ reasoningEffort: "low" as const, description: "" }] })) }) },
      skills: { list: async () => ({ skills: [] }) },
      threads: {
        get: async ({ threadId }) => {
          const found = threads.find(thread => thread.id === threadId);
          if (!found) throw new Error("HTTP 404: Thread not found");
          return found;
        },
        list: async ({ archived } = {}) => archived ? [] : threads,
        interactions: { list: async () => [] }, queuedMessages: { list: async () => [] },
        events: { list: async ({ threadId, types }) => (types?.length === 1 ? [{ id: `ask-${threadId}`, type: "client/turn/requested", createdAt: Date.now(), data: { requestId: `ask-${threadId}` } }]
          : [{ id: `${threadId}-${turns.get(threadId) ?? 0}`, type: "turn/completed", createdAt: Date.now() + 1, data: { status: "completed" } }]) as ThreadEventRow[] },
        defaultExecutionOptions: async () => { await faults.onSpawnPrepare?.(); return { model: "small", reasoningLevel: "low", permissionMode: "auto", source: "client/turn/start" }; },
        retry: async ({ threadId }) => { retries.push(threadId); threads.find(thread => thread.id === threadId)!.status = "active"; return { ok: true, delivery: "sent", attempt: 2, turnRequestId: "again" }; },
        send: async request => {
          if (faults.sendFails) { faults.sendFails = false; throw new Error("503 host busy"); }
          sends.push({ threadId: request.threadId, text: request.input!.map(part => part.type === "text" ? part.text : "").join("") });
          threads.find(thread => thread.id === request.threadId)!.status = "active";
          return { ok: true };
        },
        spawn: async request => {
          if (names(request.title!, faults.refuse)) throw new Error("No capacity");
          spawns.push(request as never);
          const thread = { ...root, id: `thread-${spawns.length}`, title: request.title!, parentThreadId: request.parentThreadId ?? null, providerId: request.providerId!, status: "active" as const };
          threads.push(thread);
          if (names(request.title!, faults.lose)) { faults.lose = undefined; throw new Error("Response lost"); }
          return thread;
        },
      },
      files: snapshot.sdk.files,
      environments: { ...snapshot.sdk.environments, get: async () => ({ ...await snapshot.sdk.environments.get({ environmentId: "env" }), id: "env", projectId: "project" }) } as never,
      projects: { list: async () => [{ id: "project", name: "Project" }] } as never,
      plugins: { callRpc: async (args: { pluginId: string }) => args.pluginId === "bb--github-pr-status" ? { env: { outcome: "absent" } } : snapshot.sdk.plugins.callRpc(args as never) } as never,
    },
  });
  disposals.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const errors: string[] = [];
  const logError = bb.log.error.bind(bb.log);
  bb.log.error = message => { errors.push(String(message)); logError(message); };
  let host = harness;
  let db = bb.storage.database();
  const tool = async (threadId: string, name: string, input: unknown = {}) => JSON.parse(await host.behavior.callAgentTool(`treelanes_${name}`, input, { threadId, projectId: "project" }) as string);
  const end = async (threadId: string, status: "idle" | "error") => {
    const thread = threads.find(row => row.id === threadId)! as { status: string };
    thread.status = status;
    turns.set(threadId, (turns.get(threadId) ?? 0) + 1);
    await host.behavior.emitThreadEvent(status === "idle" ? "thread.idle" : "thread.failed", { thread, lastAssistantText: "Turn ended." } as never);
  };
  /** The worker of a step after the first in the group; the newest one after a restart. */
  const member = (id: string) => threads.findLast(row => row.title?.endsWith(`:${id}]`))!.id;
  const owner = () => (db.prepare("SELECT owner_thread_id AS id FROM worktree_cards").get() as { id: string }).id;
  const report = async (threadId: string, change: object = {}) => {
    const context = await tool(threadId, "get_context");
    return tool(threadId, "complete_stage", { stage: context.stage, stageUpdatedAt: context.stageUpdatedAt, taskRevision: context.taskRevision, workspaceDigest: context.workspaceDigest,
      checks: context.requiredChecks.map((name: string) => ({ name, status: "passed", evidence: "npm test: 3 passed" })), decisionsResolved: true, openFindings: [], summary: "Checked.", ...change });
  };
  const task = { deliveryTarget: options.target ?? "pr", outcome: "Fix the bug", scope: ["src"], decisions: [], requiredChecks: ["Regression"], allowedActions: ["Edit"] };
  await host.behavior.callAgentTool("treelanes_deliver", { stage: steps[0]!.stage, task }, { threadId: "root", projectId: "project" });
  const planner = threads[1]!;
  await tool(planner.id, "apply_setup", { setup: { summary: "Reviews at once", steps } });
  if (options.start !== false) await end(planner.id, "idle");
  return { threads, spawns, sends, retries, faults, snapshot, planner, tool, member, owner, report,
    db: () => db, errors: () => errors, idle: (id: string) => end(id, "idle"), fail: (id: string) => end(id, "error"),
    reconcile: () => host.behavior.runSchedule("reconcile-worktrees"),
    cli: async (...args: string[]) => (await host.behavior.runCli(args, { threadId: "root", projectId: "project" } as never)).stdout!,
    health: async () => JSON.parse((await host.behavior.runCli(["health", "project"])).stdout!) as Record<string, unknown>[],
    rpc: (method: string, input: object) => host.behavior.callRpc(method as never, input as never) as Promise<any>,
    async reload() {
      const next = await harness.lifecycle.reload(plugin);
      host = next.harness as never; db = next.bb.storage.database();
      disposals.push(() => next.harness.lifecycle.dispose());
    },
    edit: (content: string) => snapshot.files.set("src/file.ts", { content }),
    stage: () => (db.prepare("SELECT stage FROM worktree_cards").get() as { stage: string }).stage,
    sentTo: (id: string) => sends.filter(send => send.threadId === id).map(send => send.text) };
}

describe("a Parallel Group", () => {
  it("starts each step with its own choice and moves the card after every receipt", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    expect(t.spawns.slice(1).map(({ providerId, model }) => ({ providerId, model }))).toEqual([{ providerId: "codex", model: "small" }, { providerId: "claude-code", model: "large" }]);
    expect(t.spawns.at(-1)!.prompt).toContain('"parallelStepIds":["review"]');
    expect(await t.tool(owner, "get_context")).toMatchObject({ ownerThreadId: owner, activeStep: { id: "review" }, requiredChecks: ["review check"], nextStep: { id: "simplify" },
      parallelSteps: [{ stepId: "hunt", threadId: hunt, stageOwner: false, state: "working" }] });
    expect(await t.tool(hunt, "get_context")).toMatchObject({ ownerThreadId: hunt, activeStep: { id: "hunt" }, requiredChecks: ["hunt check"], nextStep: { id: "simplify" },
      execution: { model: "large" }, completedStepIds: [], parallelSteps: [{ stepId: "review", threadId: owner, stageOwner: true, state: "working" }] });
    const { rows: titles } = await t.rpc("listTitles", { threadIds: [owner, hunt] });
    expect(titles.map((row: { generated: string }) => row.generated)).toEqual(expect.arrayContaining(["Step review", "Step hunt"]));

    await t.report(owner);
    await t.idle(owner);
    await t.reconcile();
    expect(t.stage()).toBe("quality");
    expect(t.sends.filter(send => send.threadId === owner)).toEqual([]);
    expect(await t.health()).toEqual([]);
    expect((await t.tool(hunt, "get_context")).parallelSteps[0].state).toBe("receipt-recorded");

    expect(await t.report(hunt)).toMatchObject({ recorded: true });
    await t.idle(hunt);
    expect(t.stage()).toBe("simplify");
    const next = await t.tool(t.owner(), "get_context");
    expect(next).toMatchObject({ activeStep: { id: "simplify" }, completedStepIds: ["review", "hunt"] });
    expect(next).not.toHaveProperty("parallelSteps");
    expect(t.spawns).toHaveLength(4);
  });

  it("lets its workers write to each other as team members of their own step", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    expect((await t.tool(hunt, "get_context")).team).toMatchObject({ you: "hunt", members: ["lead", "hunt"], instruction: expect.stringContaining("your own step") });
    await t.idle(owner);
    const before = t.sentTo(owner).length;
    await t.tool(hunt, "message", { to: ["lead"], text: "I edit file.ts now." });
    expect(t.sentTo(owner).slice(before).join()).toContain("I edit file.ts now.");
    expect(t.sentTo(hunt)).toEqual([]);
    // The Stage Owner also answers to its own step ID.
    await t.tool(hunt, "message", { to: ["review"], text: "Look at line 3." });
    expect(t.sentTo(owner).join()).toContain("Look at line 3.");
    expect(await t.tool(hunt, "team_task", { change: { action: "create", title: "Check line 3", for: "review" } })).toMatchObject({ task: { assignee: "lead" } });
    await expect(t.rpc("removeTeamMember", { environmentId: "env", name: "hunt" })).rejects.toThrow(/own Setup Step/);
  });

  it("starts the Team Members of every step in the group and waits for them", async () => {
    const steps = reviews();
    steps[1]!.team = [{ name: "helper", responsibility: "Read the logs" }];
    const t = await card(steps);
    const [owner, hunt, helper] = [t.owner(), t.member("hunt"), t.threads.find(row => row.title?.startsWith("Team helper ["))!.id];
    expect((await t.tool(helper, "get_context")).team).toMatchObject({ you: "helper", members: ["lead", "helper", "hunt"] });
    await t.report(owner); await t.idle(owner);
    await t.report(hunt); await t.idle(hunt);
    expect(t.stage()).toBe("quality");
    expect(await t.health()).toEqual([]);
    // The helper still edits, so nobody checks its change yet.
    t.edit("changed by the helper");
    await t.reconcile();
    expect(t.sends).toEqual([]);
    await t.idle(helper);
    expect(t.sends.map(send => send.threadId)).toEqual([owner, hunt]);
    await t.report(owner); await t.idle(owner); await t.report(hunt); await t.idle(hunt);
    expect(t.stage()).toBe("simplify");
  });

  it("wakes only the worker whose receipt a later change made stale, once per change", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(owner);
    await t.idle(owner);
    t.edit("fixed by the hunt");
    await t.reconcile();
    expect(t.sentTo(owner)).toEqual([]);
    await t.report(hunt);
    await t.idle(hunt);
    expect(t.stage()).toBe("quality");
    expect(t.sentTo(owner)).toEqual([expect.stringContaining("Files changed after your receipt for step \"review\"")]);
    expect(t.sentTo(hunt)).toEqual([]);
    await t.reconcile();
    await t.reload();
    await t.reconcile();
    expect(t.sentTo(owner)).toHaveLength(1);
    await t.report(owner);
    await t.idle(owner);
    expect(t.stage()).toBe("simplify");
  });

  it("keeps the old receipt stale when the woken worker reports nothing, and stops after one reminder", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(owner); await t.idle(owner);
    t.edit("changed"); await t.report(hunt); await t.idle(hunt);
    for (let turn = 0; turn < 4; turn++) await t.idle(owner);
    expect(t.sentTo(owner)).toHaveLength(2);
    expect(t.stage()).toBe("quality");
    expect(await t.health()).toEqual([expect.objectContaining({ status: "evidence-stale", error: expect.stringContaining("Files changed") })]);
  });

  it("makes every receipt stale when the Stage Owner changes the task", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(hunt); await t.idle(hunt);
    const { task } = await t.tool(owner, "get_context");
    await expect(t.tool(hunt, "set_task", { ...task, scope: ["src", "docs"] })).rejects.toThrow(/Only the Stage Owner/);
    await t.tool(owner, "set_task", { ...task, scope: ["src", "docs"] });
    await t.report(owner); await t.idle(owner);
    expect(t.stage()).toBe("quality");
    expect(t.sentTo(hunt)).toEqual([expect.stringContaining("The Saved Task changed")]);
    await t.report(hunt); await t.idle(hunt);
    expect(t.stage()).toBe("simplify");
  });

  it("keeps each step's blocker apart, shows it and holds the card until it clears", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(owner); await t.idle(owner);
    const failed = { checks: [{ name: "hunt check", status: "failed", evidence: "Timeout has no test" }] };
    expect(await t.report(hunt, { ...failed, nextAction: "Add the timeout test" })).toMatchObject({ recorded: false, action: "repair" });
    expect((await t.tool(owner, "get_context")).blockedAttempt).toBeNull();
    expect((await t.tool(hunt, "get_context")).blockedAttempt).toMatchObject({ reason: expect.stringContaining("hunt check") });
    await t.idle(hunt);
    expect(t.stage()).toBe("quality");
    expect(t.sentTo(hunt)).toEqual([expect.stringContaining("Next action: Add the timeout test")]);
    expect((await t.rpc("getBoard", { projectId: "project" })).cards[0].note).toContain("Add the timeout test");
    await t.idle(hunt);
    expect(await t.health()).toEqual([expect.objectContaining({ stepId: "hunt", threadId: hunt, status: "repair-sent" })]);
    await expect(t.report(hunt, failed)).rejects.toThrow(/Blocker saved/);
    await t.idle(hunt);
    expect(t.sentTo(t.planner.id).join()).toContain(`child ${hunt}`);
    expect((await t.rpc("getBoard", { projectId: "project" })).cards[0].note).toContain("Blocked: Step hunt: ");
    expect(t.stage()).toBe("quality");

    // The owner's own blocker does not replace it either.
    await expect(t.report(owner, { openFindings: ["A leak"] })).rejects.toThrow(/leak/);
    expect((await t.health()).map(row => row.error)).toEqual([expect.stringContaining("A leak"), expect.stringContaining("Step hunt: ")]);
    await t.report(owner); await t.report(hunt);
    await t.idle(t.planner.id); await t.idle(hunt); await t.idle(owner);
    expect(t.stage()).toBe("simplify");
  });

  it.each(["owner", "member"])("continues an idle %s without a receipt while the other works, at most twice", async who => {
    const t = await card();
    const [idle, other] = who === "owner" ? [t.owner(), t.member("hunt")] : [t.member("hunt"), t.owner()];
    for (let turn = 0; turn < 4; turn++) await t.idle(idle);
    expect(t.sentTo(idle)).toEqual([1, 2].map(() => expect.stringContaining("ended without a receipt")));
    expect(t.sentTo(other)).toEqual([]);
    expect(await t.health()).toEqual([expect.objectContaining({ status: "evidence-needed" })]);
  });

  it.each(["owner", "member"])("retries a failed %s turn in its thread while the other works", async who => {
    const t = await card();
    const failed = who === "owner" ? t.owner() : t.member("hunt");
    await t.fail(failed);
    await t.reconcile();
    expect(t.retries).toEqual([failed]);
    expect(t.spawns).toHaveLength(3);
  });

  it("repairs two workers that report the same next action", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    const failing = (name: string) => ({ checks: [{ name, status: "failed", evidence: "Regression red" }], nextAction: "Fix the failing regression test" });
    await t.report(owner, failing("review check"));
    await t.report(hunt, failing("hunt check"));
    await t.idle(owner);
    await t.idle(hunt);
    await t.reconcile();
    expect([t.sentTo(owner).length, t.sentTo(hunt).length]).toEqual([1, 1]);
  });

  it("moves on when the thread of a finished worker was deleted", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(hunt);
    await t.idle(hunt);
    t.threads.splice(t.threads.findIndex(thread => thread.id === hunt), 1);
    await t.report(owner);
    await t.idle(owner);
    expect(t.stage()).toBe("simplify");
  });

  it("shows a wake message with an unknown result in health and never sends it twice", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(owner);
    await t.idle(owner);
    t.edit("changed");
    await t.report(hunt);
    t.faults.sendFails = true;
    await t.idle(hunt);
    for (let pass = 0; pass < 3; pass++) await t.reconcile();
    expect(t.sentTo(owner)).toEqual([]);
    expect(JSON.stringify(await t.health())).toMatch(/unknown result.*503 host busy/);
  });

  it("does not start a step that the owner removes while its start is prepared", async () => {
    const t = await card();
    const owner = t.owner();
    const { task } = await t.tool(owner, "get_context");
    const added = structuredClone(task);
    added.setup.steps.splice(2, 0, step("security", "quality", { parallel: "reviews", execution: { ...large, model: "missing" } }));
    // The step cannot start yet, so the owner may still take it out.
    t.faults.refuse = "security";
    t.faults.models.push("missing");
    await t.tool(owner, "set_task", added);
    t.faults.models.pop();
    await t.reconcile();
    expect(t.spawns.some(spawn => spawn.title.includes("security"))).toBe(false);
    t.faults.refuse = undefined;
    t.faults.models.push("missing");
    let once = true;
    t.faults.onSpawnPrepare = async () => { if (once) { once = false; t.db().prepare("UPDATE worktree_task_contexts SET revision = revision + 1").run(); } };
    await t.cli("reconcile", "project");
    expect(once).toBe(false);
    expect(t.spawns.some(spawn => spawn.title.includes("security"))).toBe(false);
  });

  it("starts and wakes nobody while the card is paused", async () => {
    const t = await card(reviews(), { start: false });
    await t.cli("pause", "env");
    await t.idle(t.planner.id); await t.reconcile();
    expect(t.spawns).toHaveLength(1);
    await t.cli("resume", "env");
    expect(t.spawns).toHaveLength(3);
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.report(owner); await t.idle(owner);
    t.edit("changed"); await t.report(hunt);
    await t.cli("pause", "env");
    await t.idle(hunt); await t.reconcile();
    expect(t.sentTo(owner)).toEqual([]);
    await expect(t.report(hunt)).rejects.toThrow(/paused/);
    await t.cli("resume", "env");
    expect(t.sentTo(owner)).toHaveLength(1);
  });

  it("attaches the worker of a lost spawn response after a reload, also while it runs", async () => {
    const t = await card(reviews(), { lose: "hunt" });
    expect(t.db().prepare("SELECT status, thread_id FROM worktree_parallel_steps").all()).toEqual([{ status: "failed", thread_id: null }]);
    await t.reload(); await t.reconcile();
    expect(t.spawns).toHaveLength(3);
    const hunt = t.member("hunt");
    expect(t.db().prepare("SELECT status, thread_id, attempt_count FROM worktree_parallel_steps").all()).toEqual([{ status: "started", thread_id: hunt, attempt_count: 1 }]);
    expect((await t.tool(hunt, "get_context")).activeStep.id).toBe("hunt");
  });

  it("lets a worker of a lost spawn response read its step before the board looks", async () => {
    const t = await card(reviews(), { lose: "hunt" });
    expect(await t.tool(t.member("hunt"), "get_context")).toMatchObject({ ownerThreadId: t.member("hunt"), activeStep: { id: "hunt" }, team: { you: "hunt" } });
  });

  it("tries a refused start three times, keeps the other worker, and shows the failure", async () => {
    const t = await card(reviews(), { refuse: "hunt" });
    const owner = t.owner();
    expect(await t.health()).toEqual([expect.objectContaining({ stepId: "hunt", status: "failed", attempts: 1, error: "No capacity" })]);
    await t.reconcile();
    expect((await t.health())[0]).toMatchObject({ attempts: 1 });
    for (let attempt = 0; attempt < 4; attempt++) await t.cli("reconcile", "project");
    expect((await t.health())[0]).toMatchObject({ status: "blocked", attempts: 3 });
    await t.report(owner); await t.idle(owner);
    expect(t.stage()).toBe("quality");
    expect(t.owner()).toBe(owner);
  });

  it("starts a step again after the owner corrects a model that the catalog does not have", async () => {
    const t = await card();
    const owner = t.owner();
    const { task, stageUpdatedAt } = await t.tool(owner, "get_context");
    const started = structuredClone(task); started.setup.steps[1].execution.model = "small";
    await expect(t.tool(owner, "set_task", started)).rejects.toThrow(/already started/);
    const removed = structuredClone(task); removed.setup.steps.splice(1, 1); delete removed.setup.steps[0].parallel;
    await expect(t.tool(owner, "set_task", removed)).rejects.toThrow(/already started/);
    const added = structuredClone(task); added.setup.steps.splice(2, 0, step("security", "quality", { parallel: "reviews", execution: { ...large, model: "missing" } }));
    await t.tool(owner, "set_task", added);
    await t.reconcile();
    expect((await t.health())[0]).toMatchObject({ stepId: "security", status: "failed" });
    added.setup.steps[2].execution.model = "large";
    await t.tool(owner, "set_task", added);
    await t.reconcile();
    expect(await t.tool(t.member("security"), "get_context")).toMatchObject({ stageUpdatedAt, activeStep: { id: "security" } });
  });

  it("replans the whole group after one worker asks for recovery, and only after all stop", async () => {
    const t = await card();
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    await t.tool(hunt, "recover", { reason: "The review needs other tools", nextAction: "Use the large model" });
    await t.idle(hunt);
    expect(t.sentTo(t.planner.id)).toEqual([]);
    await t.idle(owner);
    expect(t.sentTo(t.planner.id)).toHaveLength(1);
    await expect(t.tool(t.planner.id, "apply_setup", { setup: { summary: "Drop it", steps: [step("review", "quality"), step("simplify", "simplify"), step("pr", "pr")] } })).rejects.toThrow(/keep parallel step "hunt"/);
    await t.tool(t.planner.id, "apply_setup", { setup: { summary: "Again", steps: reviews() } });
    await t.idle(t.planner.id);
    expect(t.owner()).not.toBe(owner);
    expect(t.member("hunt")).not.toBe(hunt);
    expect((await t.tool(t.member("hunt"), "get_context")).team.members).toEqual(["lead", "hunt"]);
    await expect(t.report(hunt)).rejects.toThrow();
  });

  it("gives the last step of a local task the task checks and records one outcome with every receipt", async () => {
    const t = await card([step("review", "quality", { parallel: "reviews" }), step("hunt", "quality", { parallel: "reviews" })], { target: "local" });
    const [owner, hunt] = [t.owner(), t.member("hunt")];
    expect((await t.tool(owner, "get_context")).requiredChecks).toEqual(["review check"]);
    expect((await t.tool(hunt, "get_context")).requiredChecks).toEqual(["Regression", "hunt check"]);
    await t.report(hunt); await t.idle(hunt);
    expect(JSON.parse(await t.cli("playbooks", "project"))).toEqual([]);
    await t.report(owner); await t.idle(owner);
    const [playbook] = JSON.parse(await t.cli("playbooks", "project"));
    expect(playbook.results.map((row: { stepId: string }) => row.stepId)).toEqual(["review", "hunt"]);
    await t.reconcile();
    expect(t.spawns).toHaveLength(3);
    expect(await t.health()).toEqual([]);
    expect(t.errors()).toEqual([]);
  });

  it("refuses an operator move while a group worker runs", async () => {
    const t = await card();
    await t.report(t.owner()); await t.idle(t.owner());
    await expect(t.rpc("moveCard", { environmentId: "env", stage: "tickets" })).rejects.toThrow(/still running/);
  });

  it("runs a plan without a group one step at a time", async () => {
    const t = await card(reviews().map(({ parallel: _parallel, ...rest }) => rest));
    expect(t.spawns).toHaveLength(2);
    expect(await t.tool(t.owner(), "get_context")).not.toHaveProperty("parallelSteps");
    await t.report(t.owner()); await t.idle(t.owner());
    expect(t.stage()).toBe("quality");
    expect((await t.tool(t.owner(), "get_context")).activeStep.id).toBe("hunt");
    expect(t.db().prepare("SELECT 1 FROM worktree_parallel_steps").all()).toEqual([]);
  });
});

describe("Parallel Group plans", () => {
  const plan = (steps: Step[]) => ({ summary: "Plan", steps });
  it("accepts adjacent steps of one stage and a plan without groups", () => {
    expect(setupPlanSchema.parse(plan(reviews())).steps[1]!.parallel).toBe("reviews");
    expect(setupPlanSchema.safeParse(plan([step("fix", "tdd"), step("pr", "pr")])).success).toBe(true);
  });
  it.each<[string, Step[]]>([
    ["one step", [step("a", "quality", { parallel: "g" }), step("b", "quality")]],
    ["steps apart", [step("a", "quality", { parallel: "g" }), step("b", "quality"), step("c", "quality", { parallel: "g" })]],
    ["two stages", [step("a", "quality", { parallel: "g" }), step("b", "simplify", { parallel: "g" })]],
    ["PR Watch", [step("a", "pr", { parallel: "g" }), step("b", "pr", { parallel: "g" })]],
    ["a member with a step's name", [step("a", "quality", { parallel: "g", team: [{ name: "b", responsibility: "Help" }] }), step("b", "quality", { parallel: "g" })]],
  ])("rejects a group with %s", (_name, steps) => {
    expect(setupPlanSchema.safeParse(plan(steps)).success).toBe(false);
  });
  it("continues after the last step of the group and never joins completed steps", () => {
    const saved = plan([step("fix", "tdd"), ...reviews()]);
    expect(parallelGroup(saved, "hunt").map(row => row.id)).toEqual(["review", "hunt"]);
    expect(nextSetupStep(saved, "review")!.id).toBe("simplify");
    const old = plan([step("a", "quality", { parallel: "g" }), step("b", "quality", { parallel: "g" }), step("c", "quality")]);
    const joined = plan([...old.steps.slice(0, 2), step("c", "quality", { parallel: "g" })]);
    expect(() => validateSetupRevision(old, joined, "c", "quality", true)).toThrow(/completed steps/);
    expect(() => validateSetupProposal({ setup: old, requiredChecks: [] } as never, joined, "quality", "c", true)).toThrow(/completed steps/);
  });
});
