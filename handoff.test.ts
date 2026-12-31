import { afterEach, describe, expect, it } from "vitest";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import plugin from "./server";
import { kindTemplate } from "./task-kinds";
import { makeWorkspaceSdk, shippedSkills } from "./test-workspace";
import type { ProviderInfo, ThreadEventRow } from "@get-bb/plugin-sdk";

const disposals: Array<() => Promise<void>> = [];
afterEach(async () => { for (const dispose of disposals.splice(0)) await dispose(); });

async function setup(assigned = true, settings: Record<string, string | boolean> = {}) {
  const snapshot = makeWorkspaceSdk({ files: { "src/file.ts": { content: "new" } } });
  const root = {
    ...makeThreadResponse({ id: "root", projectId: "project", parentThreadId: null, status: "idle" }),
    environmentId: "env", environmentName: "test", environmentBranchName: "feat/test",
    environmentWorkspaceDisplayKind: "managed-worktree" as const,
  };
  const threads = [root];
  const visibility = { branch: "feat/test", hideWorkers: false, failNextSpawnAfterCreate: false, validateParents: false };
  const sends: Array<{ threadId: string; mode?: string; model?: string; reasoningLevel?: string }> = [];
  const retries: Array<{ threadId: string; turnRequestId?: string }> = [];
  const failedRequests = new Map<string, string>();
  const requests: Array<{ prompt?: string; providerId?: string; model?: string; reasoningLevel?: string }> = [];
  const pullRequests: Record<string, unknown> = {};
  const { bb, harness } = createFakePluginHost({
    pluginId: "treelanes", agentSkillIds: shippedSkills,
    settings: { startInDesign: false, useInitiatingThread: false, ...settings },
    sdk: {
      providers: {
        list: async () => [],
        models: async () => ({ modelLoadError: null, permissionCeiling: "auto", providers: ["codex", "claude-code"].map(id => ({ id, available: true } as ProviderInfo)), selectedOnlyModels: [],
          models: ["small", "large", "claude-fable-5-1", "gpt-5.6-sol"].map(model => ({ id: model, model, displayName: model, description: "Test model", isDefault: false,
            defaultReasoningEffort: "low" as const, supportedReasoningEfforts: [{ reasoningEffort: "low" as const, description: "Low" }, { reasoningEffort: "high" as const, description: "High" }] })) }),
      },
      skills: { list: async () => ({ skills: [{ id: "test-skill", name: "tdd", filePath: "/skills/tdd/SKILL.md", description: "Test first", manageable: false, pluginId: null, provider: null, registrySkillId: null, scope: "bb-user" }] }) },
      threads: {
        send: async request => { sends.push(request); return { ok: true }; },
        get: async ({ threadId }) => threads.find(t => t.id === threadId)!,
        list: async () => visibility.hideWorkers ? [root] : threads,
        interactions: { list: async () => [] }, queuedMessages: { list: async () => [] },
        events: { list: async ({ threadId }) => [{ type: "client/turn/requested", data: { requestId: failedRequests.get(threadId) ?? `${threadId}-failed` } }] as ThreadEventRow[] },
        retry: async (request) => { retries.push(request); threads.find(t => t.id === request.threadId)!.status = "active";
          return { ok: true, delivery: "sent", attempt: retries.length + 1, turnRequestId: `retry-${retries.length}` }; },
        defaultExecutionOptions: async () => ({ model: "gpt-5.6-sol", reasoningLevel: "high", permissionMode: "auto", source: "client/turn/start" }),
        spawn: async (request) => {
          requests.push(request);
          const parent = threads.find(thread => thread.id === request.parentThreadId);
          if (visibility.validateParents && (!parent || parent.archivedAt || parent.deletedAt)) throw new Error("HTTP 400: Parent thread is invalid");
          const worker = { ...root, visibility: request.visibility ?? parent?.visibility ?? "visible", providerId: request.providerId ?? root.providerId, id: `worker-${requests.length}`, title: request.title ?? "worker", parentThreadId: request.parentThreadId ?? root.id };
          threads.push(worker);
          if (visibility.failNextSpawnAfterCreate) { visibility.failNextSpawnAfterCreate = false; throw new Error("Spawn transport response lost"); }
          return worker;
        },
      },
      files: snapshot.sdk.files,
      environments: { ...snapshot.sdk.environments, get: async () => ({
        id: "env", name: "test", projectId: "project", hostId: "remote-host", path: "/srv/worktree", managed: true,
        isGitRepo: true, isWorktree: true, workspaceProvisionType: "managed-worktree", branchName: "feat/test",
        baseBranch: "main", mergeBaseBranch: "main", defaultBranch: "main", status: "ready", createdAt: 1, updatedAt: 2,
      }) },
      projects: { list: async () => [{ id: "project", name: "Project" }] },
      plugins: { callRpc: async (args: { pluginId: string; method: string; input?: unknown }) => {
        const { pluginId, method, input } = args;
        if (method === "workspaceStatus") {
          const status = await snapshot.sdk.plugins.callRpc(args as never) as { workspace: { branch: object } };
          return { ...status, workspace: { ...status.workspace, branch: { ...status.workspace.branch, currentBranch: visibility.branch } } };
        }
        if (pluginId !== "bb--github-pr-status" || method !== "pullRequests") return snapshot.sdk.plugins.callRpc(args as never);
        return Object.fromEntries((input as { keys: string[] }).keys.map(key => [key, pullRequests[key] ?? { outcome: "absent" }]));
      } },
    },
  });
  disposals.push(() => harness.lifecycle.dispose());
  await plugin(bb);
  const agent = { threadId: root.id, projectId: "project" };
  if (assigned) await harness.behavior.callAgentTool("treelanes_move_card", { stage: "tdd" }, agent);
  const task = { deliveryTarget: "local" as const, outcome: "Fix the reported bug", scope: ["src/api.ts"], decisions: ["Keep the existing API"],
    requiredChecks: ["API regression"], allowedActions: ["Edit and test"], confirmations: ["User requested fix in root"], testInterfaces: ["public API"] };
  if (assigned) await harness.behavior.callAgentTool("treelanes_set_task", task, agent);
  const context = async () => JSON.parse(await harness.behavior.callAgentTool("treelanes_get_context", {}, agent) as string);
  const receipt = async () => {
    const ctx = await context();
    return { stage: "tdd", stageUpdatedAt: ctx.stageUpdatedAt, taskRevision: ctx.taskRevision, workspaceDigest: ctx.workspaceDigest,
      checks: [{ name: "API regression", status: "passed", evidence: "npm test -- api: 3 tests passed" }],
      decisionsResolved: true, openFindings: [], summary: "API regression fixed and tested." };
  };
  const submit = (value: unknown) => harness.behavior.callAgentTool("treelanes_complete_stage", value, agent);
  const idle = (thread = root) => harness.behavior.emitThreadEvent("thread.idle", { thread, lastAssistantText: "Verified.\n[workflow:tdd-complete]" });
  const stage = () => (bb.storage.database().prepare("SELECT stage FROM worktree_cards WHERE environment_id = 'env'").get() as { stage: string }).stage;
  return { snapshot, bb, harness, root, threads, visibility, requests, sends, retries, failedRequests, pullRequests, agent, task, context, receipt, submit, idle, stage };
}

/** List the kind template skills in the live catalog and give each template step one Execution Choice. */
function featureSteps(t: Awaited<ReturnType<typeof setup>>, deliveryTarget: "pr" | "local", build: { model: string; reasoningLevel: string }) {
  const template = kindTemplate({ kind: "feature", deliveryTarget });
  t.harness.inspection.sdk.stub("providers.list", async () => [{ id: "codex", displayName: "Codex", available: true }] as never);
  t.harness.inspection.sdk.stub("skills.list", async () => ({ skills: [...new Set(template.flatMap(step => step.skills))].map(id => ({ id, name: id, filePath: `/skills/${id}/SKILL.md`,
    description: "Shipped", manageable: false, pluginId: "treelanes", provider: null, registrySkillId: null, scope: "plugin" })) }) as never);
  return template.map(({ skills, ...step }) => ({ ...step, execution: { providerId: "codex", skills, reason: "Fits.",
    ...(step.id === "build" ? build : { model: "large", reasoningLevel: "high" }) } }));
}

async function atPrWatch(settings: Record<string, string | boolean> = {}) {
  const t = await setup(false, settings);
  await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, deliveryTarget: "pr" } }, t.agent);
  const planner = { ...t.agent, threadId: settings.useInitiatingThread ? t.agent.threadId : t.threads[1]!.id };
  const steps = ["tdd", "quality", "simplify", "pr"].map(stage => ({ id: stage, title: stage, stage,
    instructions: "Complete and check", checks: ["API regression"],
    execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" } }));
  await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Full flow", steps } }, planner);
  await t.harness.behavior.runSchedule("reconcile-worktrees");
  for (const stage of ["tdd", "quality", "simplify"]) {
    const worker = t.threads.at(-1)!;
    const ctx = await t.context();
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), stage,
      taskRevision: ctx.taskRevision, stageUpdatedAt: ctx.stageUpdatedAt }, { ...t.agent, threadId: worker.id });
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Checks complete" });
  }
  expect(t.stage()).toBe("pr");
  return { ...t, planner, steps };
}

describe("reopen PR Watch", () => {
  it.each(["user", "receipt"])("keeps history and the same orchestrator through a new cycle after reload and %s start", async trigger => {
    const t = await atPrWatch();
    const before = await t.context();
    const input = { taskRevision: before.taskRevision, reason: "User requested a longer retry window and full workflow" };
    const result = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_reopen", input, t.planner) as string);
    expect(result).toMatchObject({ stage: "design", taskRevision: before.taskRevision + 1, ownerThreadId: t.planner.threadId });
    const ctx = await t.context();
    expect(ctx.task).toEqual({ ...before.task, setup: undefined, deliveryStages: undefined });
    expect(ctx.activeStep).toBeNull();
    expect(ctx.completedStepIds).toEqual([]);
    expect(ctx.automaticSetup.kind).toBe("reopen");
    expect(t.bb.storage.database().prepare("SELECT * FROM worktree_stage_results").all()).toHaveLength(3);
    const previous = t.bb.storage.database().prepare("SELECT context_json FROM worktree_task_versions WHERE revision = ?").get(before.taskRevision) as { context_json: string };
    expect(JSON.parse(previous.context_json)).toEqual(before.task);
    await expect(t.harness.behavior.callAgentTool("treelanes_reopen", input, t.planner)).rejects.toThrow();
    const baseReceipt = await t.receipt();
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(5);
    expect(t.sends).toHaveLength(0);
    await next.harness.behavior.callAgentTool("treelanes_set_task", { ...ctx.task, outcome: "Cover the longer retry window" }, t.planner);
    if (trigger === "user") await next.harness.behavior.callAgentTool("treelanes_start", {}, t.planner);
    else {
      const design = JSON.parse(await next.harness.behavior.callAgentTool("treelanes_get_context", {}, t.planner) as string);
      await next.harness.behavior.callAgentTool("treelanes_complete_stage", { ...baseReceipt, stage: "design", checks: [],
        taskRevision: design.taskRevision, stageUpdatedAt: design.stageUpdatedAt }, t.planner);
      await next.harness.behavior.emitThreadEvent("thread.idle", { thread: t.threads[1]!, lastAssistantText: "Design checked" });
    }
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]?.threadId).toBe(t.planner.threadId);
    await next.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Extended retry", steps: t.steps.map(s => ({ ...s, id: `reopen-${s.id}` })) } }, t.planner);
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    const fresh = JSON.parse(await next.harness.behavior.callAgentTool("treelanes_get_context", {}, t.planner) as string);
    expect(fresh.stage).toBe("tdd");
    expect(fresh.activeStep.id).toBe("reopen-tdd");
    expect(t.requests).toHaveLength(6);
    expect(t.threads.at(-1)!.parentThreadId).toBe(t.planner.threadId);
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(6);
    for (const stage of ["tdd", "quality", "simplify"]) {
      const worker = t.threads.at(-1)!;
      const ctx = JSON.parse(await next.harness.behavior.callAgentTool("treelanes_get_context", {}, t.planner) as string);
      expect(ctx.stage).toBe(stage);
      await next.harness.behavior.callAgentTool("treelanes_complete_stage", { ...baseReceipt, stage,
        taskRevision: ctx.taskRevision, stageUpdatedAt: ctx.stageUpdatedAt }, { ...t.agent, threadId: worker.id });
      await next.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Fresh checks complete" });
    }
    const final = JSON.parse(await next.harness.behavior.callAgentTool("treelanes_get_context", {}, t.planner) as string);
    expect(final.stage).toBe("pr");
    expect(final.activeStep.id).toBe("reopen-pr");
    expect(t.requests).toHaveLength(9);
  });

  it.each(["wrong-owner", "stale", "paused", "active-worker", "question", "queued", "missing-orchestrator", "race"])("rejects %s without changing the saved task", async guard => {
    const t = await atPrWatch();
    const before = await t.context();
    const input = { taskRevision: before.taskRevision, reason: "User requested changed work" };
    let caller = t.planner;
    if (guard === "wrong-owner") caller = t.agent;
    if (guard === "stale") input.taskRevision--;
    if (guard === "paused") t.bb.storage.database().prepare("INSERT INTO worktree_controls VALUES ('env', 1)").run();
    if (guard === "active-worker") t.threads.at(-1)!.status = "active";
    if (guard === "question") t.harness.sdk.stub("threads.interactions.list", async () => [{ id: "pending" }]);
    if (guard === "queued") t.harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued" }]);
    if (guard === "missing-orchestrator") t.threads[1]!.archivedAt = 123;
    if (guard === "race") t.harness.sdk.stub("threads.queuedMessages.list", async () => {
      t.bb.storage.database().prepare("INSERT OR REPLACE INTO worktree_controls VALUES ('env', 1)").run();
      return [];
    });
    await expect(t.harness.behavior.callAgentTool("treelanes_reopen", input, caller)).rejects.toThrow();
    const after = await t.context();
    expect(after.taskRevision).toBe(before.taskRevision);
    expect(after.task).toEqual(before.task);
    expect(after.stage).toBe("pr");
    expect(after.automaticSetup.id).toBe(before.automaticSetup.id);
  });

  it("lets the PR owner reopen through the CLI but assigns Design to the saved orchestrator", async () => {
    const t = await atPrWatch();
    const ctx = await t.context();
    const result = await t.harness.behavior.runCli(["reopen", JSON.stringify({ taskRevision: ctx.taskRevision, reason: "User requested changed work" })],
      { ...t.agent, threadId: t.threads.at(-1)!.id });
    expect(result.exitCode).toBe(0);
    expect(JSON.parse(result.stdout!)).toMatchObject({ stage: "design", ownerThreadId: t.planner.threadId });
  });

  it("keeps a Saved Task step choice through reopen and binds the new plan to it", async () => {
    const t = await setup(false);
    await t.harness.behavior.callRpc("saveTaskMap", { choices: { "feature/build": { providerId: "codex", model: "large", reasoningLevel: "high" } } });
    const choice = { providerId: "codex", model: "small", reasoningLevel: "low" };
    const [settingsPlan, taskPlan] = [{ model: "large", reasoningLevel: "high" }, choice].map(build => ({ setup: { summary: "Feature", steps: featureSteps(t, "pr", build) } }));
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, kind: "feature", deliveryTarget: "pr", stepChoices: { build: choice } } }, t.agent);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", taskPlan, planner);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    for (const step of taskPlan!.setup.steps.slice(0, -1)) {
      const worker = t.threads.at(-1)!;
      const ctx = await t.context();
      await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), stage: step.stage, taskRevision: ctx.taskRevision, stageUpdatedAt: ctx.stageUpdatedAt,
        checks: ctx.requiredChecks.map((name: string) => ({ name, status: "passed", evidence: "npm test: 3 tests passed" })) }, { ...t.agent, threadId: worker.id });
      await t.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Checks complete" });
    }
    expect(t.stage()).toBe("pr");
    await t.harness.behavior.callAgentTool("treelanes_reopen", { taskRevision: (await t.context()).taskRevision, reason: "User requested changed work" }, planner);
    const reopened = await t.context();
    expect(reopened.task.stepChoices).toEqual({ build: choice });
    expect(reopened.task.setup).toBeUndefined();
    await t.harness.behavior.callAgentTool("treelanes_start", {}, planner);
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", settingsPlan, planner))
      .rejects.toThrow('Template step "build" must use model "small" from the Saved Task.');
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", taskPlan, planner);
    expect((await t.context()).activeStep).toMatchObject({ id: "build", execution: choice });
  });

  it("does not reopen implementation or manual work", async () => {
    const t = await setup();
    await expect(t.harness.behavior.callAgentTool("treelanes_reopen", { taskRevision: 1, reason: "Changed work" }, t.agent)).rejects.toThrow();
    expect(t.stage()).toBe("tdd");
  });
});

describe("next task on a Done card", () => {
  const merged = { outcome: "available", pullRequest: { state: "merged", headRefName: "feat/test", number: 7, title: "Fix", url: "https://example.com/7" } };
  const next = (t: Awaited<ReturnType<typeof setup>>) => ({ ...t.task, deliveryTarget: "pr" as const, outcome: "Retry refused mails" });
  async function atDone(settings?: Record<string, string | boolean>) {
    const t = await atPrWatch(settings);
    t.pullRequests.env = merged;
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.stage()).toBe("done");
    return t;
  }
  it("asks for a new branch while the worktree is still on the merged one", async () => {
    const t = await atDone();
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent)).rejects.toThrow(/git switch -c/);
    expect(t.stage()).toBe("done");
  });
  it("starts in Design with a fresh plan and keeps the finished task as history", async () => {
    const t = await atDone();
    const before = await t.context();
    t.pullRequests.env = { outcome: "absent" };
    const result = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent) as string);
    expect(result).toMatchObject({ stage: "design", taskRevision: before.taskRevision + 1 });
    const ctx = await t.context();
    expect(ctx).toMatchObject({ stage: "design", ownerThreadId: "root", orchestratorThreadId: "root", activeStep: null, task: { outcome: "Retry refused mails" } });
    expect(ctx.task.setup).toBeUndefined();
    expect(ctx.automaticSetup).toMatchObject({ kind: "initial", status: "pending" });
    expect(t.bb.storage.database().prepare("SELECT * FROM worktree_stage_results").all()).toHaveLength(3);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.stage()).toBe("design");
  });
  it("ignores the old merged pull request while bb still reports it for the new branch", async () => {
    const t = await atDone();
    t.visibility.branch = "feat/next";
    await t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent);
    expect(t.stage()).toBe("design");
    await expect(t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "done" }, t.agent)).rejects.toThrow(/finished task/);
    expect(t.stage()).toBe("design");
  });
  /** A Done card on a new branch, with the old pull request gone from bb. */
  async function onNewBranch(settings?: Record<string, string | boolean>) {
    const t = await atDone(settings);
    t.pullRequests.env = { outcome: "absent" };
    t.visibility.branch = "feat/next";
    return t;
  }
  const rows = (t: Awaited<ReturnType<typeof setup>>, query: string) => t.bb.storage.database().prepare(query).all() as Record<string, string>[];
  async function planNext(t: Awaited<ReturnType<typeof atDone>>) {
    const threadId = rows(t, "SELECT thread_id FROM worktree_setup_requests")[0]!.thread_id!;
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Next", steps: t.steps.map(step => ({ ...step, id: `next-${step.id}` })) } }, { ...t.agent, threadId });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
  }
  it("finishes a merged card at once and then asks for a new branch", async () => {
    const t = await atPrWatch();
    t.pullRequests.env = merged;
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent)).rejects.toThrow(/finished pull request.*git switch -c/);
    expect(t.stage()).toBe("done");
    t.visibility.branch = "feat/next";
    await t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent);
    expect(t.stage()).toBe("design");
  });
  it("tells the agent to go back to the merged branch when it left before the card was Done", async () => {
    const t = await atPrWatch();
    t.visibility.branch = "feat/next";
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent)).rejects.toThrow(/already left that branch, switch back/);
    expect(t.stage()).toBe("pr");
  });
  it.each([[null, /on no branch/], ["main", /on the base branch/]])("refuses to start on branch %s", async (branch, message) => {
    const t = await onNewBranch();
    t.visibility.branch = branch as string;
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent)).rejects.toThrow(message);
    expect(t.stage()).toBe("done");
  });
  it("refuses a step choice that the task's steps do not have, and a paused card", async () => {
    const t = await onNewBranch();
    const choice = { providerId: "codex", model: "small", reasoningLevel: "low" };
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: { ...next(t), kind: "feature", stepChoices: { "no-such-step": choice } } }, t.agent)).rejects.toThrow(/no-such-step/);
    t.bb.storage.database().prepare("INSERT INTO worktree_controls VALUES ('env', 1)").run();
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent)).rejects.toThrow(/paused/);
    expect(t.stage()).toBe("done");
  });
  it("starts a new worker when a live worker of the finished task delivers the next one, and names no old worker", async () => {
    const t = await onNewBranch({ useInitiatingThread: true });
    const old = rows(t, "SELECT thread_id FROM worktree_stage_thread_launches WHERE stage = 'tdd' AND status = 'started'")[0]!.thread_id!;
    const finished = rows(t, "SELECT thread_id FROM worktree_stage_results").map(row => row.thread_id!).filter(id => id !== old);
    t.threads.find(thread => thread.id === old)!.status = "active";
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: next(t) }, { ...t.agent, threadId: old });
    const spawned = t.requests.length;
    await planNext(t);
    expect(t.requests).toHaveLength(spawned + 1);
    expect(rows(t, "SELECT owner_thread_id FROM worktree_cards")[0]!.owner_thread_id).toBe(t.threads.at(-1)!.id);
    for (const id of finished) expect(t.requests.at(-1)!.prompt).not.toContain(id);
  });
  it("keeps the old pull request from ending the next task when the first task had no saved setup", async () => {
    const t = await setup(true);
    t.pullRequests.env = merged;
    await t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "done" }, t.agent);
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: next(t as never) }, t.agent)).rejects.toThrow(/git switch -c/);
    t.visibility.branch = "feat/next";
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: next(t as never) }, t.agent);
    expect(t.stage()).toBe("tdd");
    await expect(t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "done" }, t.agent)).rejects.toThrow(/finished task|receipt/);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.stage()).toBe("tdd");
  });
  it("keeps the card of an open pull request", async () => {
    const t = await atPrWatch();
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { task: next(t) }, t.agent)).rejects.toThrow(/own worktree/);
    expect(t.stage()).toBe("pr");
  });
});

describe("saved stage evidence", () => {
  it("refuses a passed task check whose evidence shows a failed run", async () => {
    const t = await setup();
    const receipt = await t.receipt();
    await expect(t.submit({ ...receipt, checks: [{ ...receipt.checks[0]!, evidence: "npm test: 4685 passed, 1 failed" }] })).rejects.toThrow(/shows a failed run/);
    await expect(t.submit({ ...receipt, checks: [{ ...receipt.checks[0]!, evidence: "Before the fix: 1 failed.\nnpm test: 4686 passed, 0 failed" }] })).resolves.toContain('"recorded":true');
  });
  it("refuses a check that is both passed and a non-task failure", async () => {
    const t = await setup();
    const receipt = await t.receipt();
    await expect(t.submit({ ...receipt, checks: [{ ...receipt.checks[0]!, nonTaskFailure: { kind: "environment", diagnosis: "No database here" } }] })).rejects.toThrow(/cannot have both/);
  });

  it("does not let a non-task failure classification excuse an unresolved task finding", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryTarget: "pr" }, t.agent);
    await expect(t.submit({ ...await t.receipt(), openFindings: ["The new API leaks another tenant's data"],
      checks: [{ name: "API regression", status: "failed", evidence: "Failure observed",
        nonTaskFailure: { kind: "base", diagnosis: "Base suite at abc1234 also has failures" } }] })).rejects.toThrow(/required findings/);
    expect((await t.context()).blockedAttempt.waitingForUser).toBe(false);
    await t.idle();
    expect(t.stage()).toBe("tdd");
  });

  it.each(["base", "environment"])("continues PR delivery with a diagnosed %s failure and retains its failed status", async kind => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryTarget: "pr", requiredChecks: ["API regression", "Full backend suite"] }, t.agent);
    const receipt = await t.receipt();
    receipt.checks.push({ name: "Full backend suite", status: "failed", evidence: "Full suite exits 1; task regression passes", nonTaskFailure: {
      kind, diagnosis: kind === "base" ? "The same failure reproduces on base revision abc1234 with unchanged test inputs." : "The suite cannot reach its required test database; local task tests use verified fixtures.",
    } } as typeof receipt.checks[number]);
    await t.submit(receipt);
    await t.idle();
    expect(t.stage()).toBe("quality");
    const saved = t.bb.storage.database().prepare("SELECT evidence_json FROM worktree_stage_results WHERE environment_id = 'env' ORDER BY stage_updated_at LIMIT 1").get() as { evidence_json: string };
    expect(JSON.parse(saved.evidence_json).checks[1]).toMatchObject({ status: "failed", nonTaskFailure: { kind } });
  });

  it.each(["main", "abc123", "a".repeat(41)])("rejects a base failure whose diagnosis names no commit: %s", async revision => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryTarget: "pr", requiredChecks: ["API regression", "Full backend suite"] }, t.agent);
    const receipt = await t.receipt();
    receipt.checks.push({ name: "Full backend suite", status: "failed", evidence: "Full suite exits 1",
      nonTaskFailure: { kind: "base", diagnosis: `The same failure reproduces on ${revision}.` } } as typeof receipt.checks[number]);
    await expect(t.submit(receipt)).rejects.toThrow(/base commit/);
    await t.idle();
    expect(t.stage()).toBe("tdd");
  });

  it("accepts a full uppercase base commit", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryTarget: "pr" }, t.agent);
    const receipt = { ...await t.receipt(), checks: [
      { name: "API regression", status: "passed", evidence: "3 tests passed" },
      { name: "Full backend suite", status: "failed", evidence: "Suite exits 1",
        nonTaskFailure: { kind: "base", diagnosis: `Same failures at ${"ABCDEF01".repeat(5)}.` } },
    ] };
    await expect(t.submit(receipt)).resolves.toContain('"recorded":true');
  });

  it.each(["tdd", "quality", "simplify"])("waits for the user in %s when no required check passed, even with a repair action", async stage => {
    const t = await setup();
    t.bb.storage.database().prepare("UPDATE worktree_cards SET stage = ? WHERE environment_id = 'env'").run(stage);
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryTarget: "pr" }, t.agent);
    t.harness.sdk.stub("threads.events.list", async () => [{ id: "finished-turn", threadId: "root", seq: 20,
      createdAt: Date.now() + 1, type: "turn/completed", data: { status: "completed" } }]);
    const receipt = { ...await t.receipt(), stage,
      checks: [{ name: "API regression", status: "failed", evidence: "Suite exits 1",
        nonTaskFailure: { kind: "environment", diagnosis: "The test database is down." } },
      { name: "Lint", status: "passed", evidence: "eslint: exit 0" }],
      nextAction: "Retry API regression" };
    const result = t.submit(receipt);
    await expect(result).rejects.toThrow("No required check passed");
    await expect(result).rejects.toThrow(/Stop and wait for the user\.$/);
    await expect(result).rejects.not.toThrow(/Diagnose and fix|resubmit|continue.*repair/i);
    const context = await t.context();
    expect(context.blockedAttempt.evidence.checks).toEqual(receipt.checks);
    expect(context.blockedAttempt.waitingForUser).toBe(true);
    expect(context.blockedAttempt.evidence.nextAction).toBe(receipt.nextAction);
    expect(t.bb.storage.database().prepare("SELECT * FROM worktree_tdd_repairs").all()).toEqual([]);
    await expect(t.harness.behavior.callAgentTool("treelanes_recover", { reason: "All required checks failed", nextAction: receipt.nextAction }, t.agent))
      .rejects.toThrow(/Stop and wait for the user/);
    await t.idle();
    expect(t.stage()).toBe(stage);
    expect(t.sends).toEqual([]);
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.sends).toEqual([]);
    expect(t.requests).toEqual([]);
  });

  it.each(["no action", "pending repair"])("keeps failed step checks blocked through CLI, reconciliation and reload with %s", async mode => {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd",
      task: { ...t.task, requiredChecks: [], deliveryTarget: "pr" } }, t.agent);
    const steps = ["tdd", "pr"].map(stage => ({ id: stage, title: stage, stage,
      instructions: "Complete and check", checks: stage === "tdd" ? ["API regression"] : [],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" } }));
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix and PR", steps } },
      { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads[2]!;
    const agent = { ...t.agent, threadId: worker.id };
    t.harness.sdk.stub("threads.events.list", async () => [{ id: "finished-turn", threadId: worker.id, seq: 20,
      createdAt: Date.now() + 1, type: "turn/completed", data: { status: "completed" } }]);
    const receipt = await t.receipt();
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", receipt, agent);
    if (mode === "pending repair") {
      await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...receipt,
        checks: [{ name: "API regression", status: "failed", evidence: "Task regression" }], nextAction: "Retry API regression" }, agent);
    }
    const failed = { ...receipt, checks: [
      { name: "API regression", status: "failed", evidence: "Suite exits 1",
        nonTaskFailure: { kind: "base", diagnosis: "Same failures at abc1234." } },
      { name: "Lint", status: "passed", evidence: "eslint: exit 0" },
    ], ...(mode === "pending repair" ? { nextAction: "Retry API regression" } : {}) };
    const result = await t.harness.behavior.runCli(["complete", JSON.stringify(failed)], agent);
    expect(result).toMatchObject({ exitCode: 1, stderr: expect.stringMatching(/Stop and wait for the user\.$/) });
    expect(t.bb.storage.database().prepare("SELECT * FROM worktree_stage_results").all()).toEqual([]);
    const health = await t.harness.behavior.runCli(["health", "project"]);
    expect(JSON.parse(String(health.stdout))).toEqual([expect.objectContaining({ status: "checks-blocked", waitingForInput: true })]);
    const board = await t.harness.behavior.callRpc("getBoard", { projectId: "project" }) as { cards: Array<{ note: string }> };
    expect(board.cards[0]?.note).toBe("Blocked: No required check passed. Every required check failed for base or environment reasons.");
    await t.idle(worker);
    expect(t.sends).toEqual([]);
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.sends).toEqual([]);
    expect(t.requests).toHaveLength(2);
    expect(next.bb.storage.database().prepare("SELECT stage FROM worktree_cards").get()).toEqual({ stage: "tdd" });
    const recovery = { reason: "Base failures remain", nextAction: "Retry API regression" };
    expect(await next.harness.behavior.runCli(["recover", JSON.stringify(recovery)], agent))
      .toMatchObject({ exitCode: 1, stderr: expect.stringContaining("Stop and wait for the user") });
    const passed = await next.harness.behavior.runCli(["complete", JSON.stringify(receipt)], agent);
    expect(passed.exitCode).toBe(0);
    await next.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Fresh checks passed" });
    expect(next.bb.storage.database().prepare("SELECT stage FROM worktree_cards").get()).toEqual({ stage: "pr" });
  });

  it.each(["decision", "finding", "optional task failure"])("keeps a %s out of the all-non-task-failures wait path", async problem => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryTarget: "pr" }, t.agent);
    const receipt = { ...await t.receipt(), decisionsResolved: problem !== "decision",
      openFindings: problem === "finding" ? ["The parser accepts an invalid entry"] : [],
      checks: [
        { name: "API regression", status: "failed", evidence: "Database unavailable",
          nonTaskFailure: { kind: "environment", diagnosis: "Test database is down" } },
        { name: "Lint", status: problem === "optional task failure" ? "failed" : "passed", evidence: "Lint result" },
      ], nextAction: "Fix the parser and run API regression" };
    const result = t.submit(receipt);
    if (problem === "decision") await expect(result).rejects.toThrow(/required decisions/);
    else await expect(result).resolves.toContain('"action":"repair"');
    expect((await t.context()).blockedAttempt.waitingForUser).toBe(false);
  });

  it.each(["receipt", "user"])("waits in Design and uses the original orchestrator after %s start", async trigger => {
    const t = await setup(false, { startInDesign: true, useInitiatingThread: true });
    await t.harness.behavior.callRpc("saveTaskMap", { choices: { orchestrator: { providerId: "codex", model: "large", reasoningLevel: "high" } } });
    t.root.providerId = "codex";
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    expect(t.stage()).toBe("design");
    expect((await t.context()).orchestratorThreadId).toBe(t.root.id);
    expect(t.requests).toHaveLength(0);
    await t.idle();
    expect(t.stage()).toBe("design");
    expect(t.sends).toHaveLength(0);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.stage()).toBe("design");
    expect(t.requests).toHaveLength(0);
    if (trigger === "receipt") {
      const ctx = await t.context();
      expect(ctx.requiredChecks).toEqual([]);
      await t.submit({ ...await t.receipt(), stage: "design", checks: [], decisionsResolved: true });
      await t.harness.behavior.emitThreadEvent("thread.idle", { thread: t.root, lastAssistantText: "Design accepted.\n[workflow:grilling-complete]" });
    } else {
      await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    }
    expect(t.stage()).toBe("tdd");
    expect(t.requests).toHaveLength(0);
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]).toMatchObject({ threadId: t.root.id, model: "large", reasoningLevel: "high" });
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix and check", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix the bug", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
    }] } }, t.agent);
    await t.idle();
    expect(t.requests).toHaveLength(1);
    expect(t.threads[1]!.parentThreadId).toBe(t.root.id);
    expect((await t.context()).orchestratorThreadId).toBe(t.root.id);
    await t.idle();
    expect(t.requests).toHaveLength(1);
    expect(t.sends).toHaveLength(1);
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    const restored = JSON.parse(await next.harness.behavior.callAgentTool("treelanes_get_context", {}, t.agent) as string);
    expect(restored.orchestratorThreadId).toBe(t.root.id);
    expect(t.requests).toHaveLength(1);
    expect(t.sends).toHaveLength(1);
  });

  it.each([true, false])("accepts only a matching duplicate stage list: %s", async matching => {
    const t = await setup();
    const steps = ["tdd", "quality", "simplify", "pr"].map(stage => ({ id: stage, title: stage, stage,
      instructions: "Follow the saved task", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded task" } }));
    const candidate = { ...t.task, deliveryStages: matching ? ["tdd", "quality", "simplify", "pr"] : ["tdd", "quality", "pr"],
      stageChecks: { tdd: ["Keep the extra regression"] }, setup: { summary: "Delivery", steps } };
    const save = () => t.harness.behavior.callAgentTool("treelanes_set_task", candidate, t.agent);
    if (!matching) {
      await expect(save()).rejects.toThrow(/conflicts with setup/);
      expect((await t.context()).task.setup).toBeUndefined();
      return;
    }
    await save();
    const ctx = await t.context();
    expect(ctx.task.deliveryStages).toBeUndefined();
    expect(ctx.task.setup.steps).toEqual(steps);
    expect(ctx.requiredChecks).toContain("Keep the extra regression");
    await save();
    expect((await t.context()).taskRevision).toBe(ctx.taskRevision);
    expect(t.requests).toHaveLength(0);
  });

  it("saves task map choices and binds the planner to them", async () => {
    const t = await setup(false, { useInitiatingThread: true });
    t.root.providerId = "codex";
    const choices = { "feature/build": { providerId: "codex", model: "large", reasoningLevel: "high" } };
    await t.harness.behavior.callRpc("saveTaskMap", { choices });
    const skills = kindTemplate({ kind: "feature", deliveryTarget: "pr" }).flatMap(step => step.skills);
    t.harness.inspection.sdk.stub("skills.list", async () => ({ skills: [...new Set(skills)].map(id => ({ id, name: id, filePath: `/skills/${id}/SKILL.md`,
      description: "Shipped", manageable: false, pluginId: "treelanes", provider: null, registrySkillId: null, scope: "plugin" })) }) as never);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, kind: "feature", deliveryTarget: "pr" } }, t.agent);
    expect((await t.context()).stepChoices).toEqual({ build: choices["feature/build"] });
    const plan = (model: string) => ({ setup: { summary: "Feature", steps: kindTemplate({ kind: "feature", deliveryTarget: "pr" }).map(({ skills, ...step }) =>
      ({ ...step, execution: { providerId: "codex", model: step.id === "build" ? model : "small", reasoningLevel: "high", skills, reason: "Fits." } })) } });
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", plan("small"), t.agent))
      .rejects.toThrow('Template step "build" must use model "large" from the Settings task map.');
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", plan("large"), t.agent);
    await t.idle();
    expect(t.requests.at(-1)).toMatchObject({ providerId: "codex", model: "large", reasoningLevel: "high" });
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    expect(await next.harness.behavior.callRpc("getTaskMap", {})).toMatchObject({ choices });
  });

  it("lets a Saved Task step choice replace the Settings choice in the first plan and in plan recovery", async () => {
    const t = await setup(false, { useInitiatingThread: true });
    t.root.providerId = "codex";
    await t.harness.behavior.callRpc("saveTaskMap", { choices: { "feature/build": { providerId: "codex", model: "large", reasoningLevel: "high" } } });
    const choice = { providerId: "codex", model: "small", reasoningLevel: "low" };
    const [settingsPlan, taskPlan] = [{ model: "large", reasoningLevel: "high" }, choice].map(build => ({ setup: { summary: "Feature", steps: featureSteps(t, "pr", build) } }));
    const apply = (plan: object) => t.harness.behavior.callAgentTool("treelanes_apply_setup", plan, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, kind: "feature", deliveryTarget: "pr", stepChoices: { build: choice } } }, t.agent);
    expect((await t.context()).stepChoices).toEqual({ build: choice });
    expect((t.sends.at(-1) as { input?: { text: string }[] }).input![0]!.text).toContain(`"execution":${JSON.stringify(choice)}`);
    await expect(apply(settingsPlan)).rejects.toThrow('Template step "build" must use model "small" from the Saved Task.');
    await apply(taskPlan);
    await t.idle();
    expect(t.requests.at(-1)).toMatchObject(choice);
    await t.harness.behavior.callAgentTool("treelanes_recover", { reason: "Needs a plan change", nextAction: "Inspect the parser and rerun the regression" },
      { ...t.agent, threadId: t.threads.at(-1)!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect((await t.context()).automaticSetup).toMatchObject({ kind: "recovery", status: "started" });
    await expect(apply(settingsPlan)).rejects.toThrow('Template step "build" must use model "small" from the Saved Task.');
    await apply(taskPlan);
    expect((await t.context()).automaticSetup.status).toBe("applied");
  });

  it("plans again after the user returns a stuck setup to Design and corrects the step choice", async () => {
    const t = await setup(false, { useInitiatingThread: true });
    t.root.providerId = "codex";
    const choice = { providerId: "codex", model: "small", reasoningLevel: "low" };
    const other = { providerId: "codex", model: "large", reasoningLevel: "high" };
    const [otherPlan, taskPlan] = [other, choice].map(build => ({ setup: { summary: "Feature", steps: featureSteps(t, "pr", build) } }));
    const apply = (plan: object) => t.harness.behavior.callAgentTool("treelanes_apply_setup", plan, t.agent);
    const task = { ...t.task, kind: "feature", deliveryTarget: "pr", stepChoices: { build: choice } };
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task }, t.agent);
    expect(t.sends).toHaveLength(1);
    // The chosen model leaves the live catalog after the task is saved.
    t.harness.inspection.sdk.stub("providers.models", async () => ({ modelLoadError: null, permissionCeiling: "auto", providers: [{ id: "codex", available: true }], selectedOnlyModels: [],
      models: [{ id: "large", model: "large", displayName: "large", description: "Test model", isDefault: true, defaultReasoningEffort: "high",
        supportedReasoningEfforts: [{ reasoningEffort: "high", description: "High" }] }] }) as never);
    await expect(apply(taskPlan)).rejects.toThrow(/"small" is not available in the live catalog/);
    await expect(apply(otherPlan)).rejects.toThrow('Template step "build" must use model "small" from the Saved Task.');
    await expect(t.harness.behavior.callAgentTool("treelanes_set_task", { ...task, stepChoices: { build: other } }, t.agent)).rejects.toThrow("Setup workers cannot change the authorized task.");
    await t.harness.behavior.callRpc("moveCard", { environmentId: "env", stage: "design" });
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...task, stepChoices: { build: other } }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    expect(t.sends).toHaveLength(2);
    await apply(otherPlan);
    expect((await t.context()).activeStep).toMatchObject({ id: "build", execution: other });
  });

  it("rejects a Saved Task step choice with no template step, no live model, or a stage worker as its source", async () => {
    const t = await setup();
    const choice = { providerId: "codex", model: "small", reasoningLevel: "low" };
    const steps = featureSteps(t, "local", choice);
    const save = (task: object, agent = t.agent) => t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, ...task }, agent);
    await expect(save({ stepChoices: { build: choice } })).rejects.toThrow("A step choice needs a task kind.");
    await expect(save({ kind: "feature", stepChoices: { implement: choice } }))
      .rejects.toThrow('Step choice "implement" is not a feature template step. Use one of: build, quality, bug-hunt, simplify.');
    await expect(save({ kind: "feature", stepChoices: { build: { model: "small" } } })).rejects.toThrow(/stepChoices\.build\.providerId/);
    await expect(save({ kind: "feature", stepChoices: { build: { providerId: "codex", reasoningLevel: "low" } } })).rejects.toThrow(/An effort needs a model/);
    // A plan accepts only the listed efforts, so a choice with another effort could never be planned.
    await expect(save({ kind: "feature", stepChoices: { build: { providerId: "codex", model: "small", reasoningLevel: "minimal" } } })).rejects.toThrow(/stepChoices\.build\.reasoningLevel/);
    await expect(save({ kind: "feature", stepChoices: { build: { providerId: "codex", model: "retired" } } }))
      .rejects.toThrow('Step choice "build" cannot run. Model retired is not available for codex.');
    t.harness.inspection.sdk.stub("providers.list", async () => { throw new Error("Host is offline"); });
    await expect(save({ kind: "feature", stepChoices: { build: choice } })).rejects.toThrow("Could not check the step choice against the live catalog: Host is offline");
    t.harness.inspection.sdk.stub("providers.list", async () => [{ id: "codex", displayName: "Codex", available: true }] as never);
    const task = { kind: "feature", stepChoices: { build: choice }, setup: { summary: "Feature", steps } };
    const large = structuredClone(task); Object.assign(large.setup.steps[0]!.execution, { model: "large" });
    await expect(save(large)).rejects.toThrow('Template step "build" must use model "small" from the Saved Task.');
    await save({ stepChoices: {} });
    expect((await t.context()).taskRevision).toBe(1);
    await save(task);
    await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    expect(t.requests.at(-1)).toMatchObject(choice);
    const worker = { ...t.agent, threadId: t.threads[1]!.id };
    await expect(save({ ...task, stepChoices: {} }, worker)).rejects.toThrow("Only the orchestrator can change a step choice.");
    await expect(save({ ...task, stepChoices: { build: choice, quality: choice } }, worker)).rejects.toThrow("Only the orchestrator can change a step choice.");
    // A saved choice that a later template or catalog no longer has does not block an unrelated update.
    const stale = { ...task, stepChoices: { build: choice, removed: { providerId: "gone" } } };
    t.bb.storage.database().prepare("UPDATE worktree_task_contexts SET context_json = ? WHERE environment_id = 'env'").run(JSON.stringify({ ...t.task, ...stale }));
    await save({ ...stale, outcome: "Fix the reported bug and keep the step choices" }, worker);
    expect((await t.context()).task.stepChoices).toEqual(stale.stepChoices);
  });

  it.each([true, false])("uses a saved orchestrator harness and its catalog defaults with initiating-thread reuse %s", async reuse => {
    const t = await setup(false, { useInitiatingThread: reuse });
    t.root.providerId = "codex";
    t.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async () => ({
      model: "gpt-5.6-sol", reasoningLevel: "high", permissionMode: "auto", serviceTier: "fast", source: "client/turn/start",
    }));
    t.harness.inspection.sdk.stub("providers.models", async () => ({
      modelLoadError: null, permissionCeiling: "auto", providers: [{ id: "other", available: true }], selectedOnlyModels: [],
      models: [{ id: "other-model", model: "other-model", displayName: "Other", isDefault: true,
        defaultReasoningEffort: "low", supportedReasoningEfforts: [{ reasoningEffort: "low", description: "Low" }] }],
    }) as never);
    await t.harness.behavior.callRpc("saveTaskMap", { choices: { orchestrator: { providerId: "other" } } });
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    expect(t.sends).toHaveLength(0);
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]).toMatchObject({ providerId: "other", model: "other-model", reasoningLevel: "low" });
    expect(t.requests[0]).not.toHaveProperty("serviceTier");
    expect((await t.context()).orchestratorThreadId).toBe(t.threads[1]!.id);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    t.harness.inspection.sdk.stub("threads.defaultExecutionOptions", async ({ threadId }) => ({
      model: threadId === planner.threadId ? "other-model" : "gpt-5.6-sol",
      reasoningLevel: threadId === planner.threadId ? "low" : "high", permissionMode: "auto", source: "client/turn/start",
    }));
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Check", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix the defect", checks: ["API regression"],
      execution: { providerId: "other", model: "other-model", reasoningLevel: "low", skills: [], reason: "Fits" },
    }] } }, planner);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    await t.harness.behavior.callRpc("saveTaskMap", { choices: { orchestrator: { providerId: "codex" } } });
    await t.harness.behavior.callAgentTool("treelanes_recover", { reason: "Needs a plan change", nextAction: "Inspect the parser and rerun the regression" },
      { ...t.agent, threadId: t.threads[2]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.sends).toHaveLength(1);
    expect(t.sends[0]).toMatchObject({ threadId: planner.threadId, model: "other-model", reasoningLevel: "low" });
  });

  it("reports unavailable saved choices in Settings and health", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("providers.list", async () => [
      { id: "codex", displayName: "Codex", available: true }, { id: "claude-code", displayName: "Claude Code", available: false },
    ] as never);
    const map = await t.harness.behavior.callRpc("saveTaskMap", { choices: {
      "bug-fix/fix": { providerId: "codex", model: "retired" }, titles: { providerId: "claude-code" },
    } }) as { problems: unknown[] };
    expect(map.problems).toEqual([
      { slot: "bug-fix/fix", message: "Model retired is not available for codex." },
      { slot: "titles", message: "Harness claude-code is not available." },
    ]);
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health.slice(0, 2)).toEqual([
      { status: "task-map-unavailable", slot: "bug-fix/fix", error: "Model retired is not available for codex." },
      { status: "task-map-unavailable", slot: "titles", error: "Harness claude-code is not available." },
    ]);
  });

  it("rejects a saved setup that breaks the kind template", async () => {
    const t = await setup();
    const [build, quality] = kindTemplate({ kind: "feature" }).map(({ skills, ...step }) =>
      ({ ...step, execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills, reason: "Fits." } }));
    const save = (setup: object) => t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, kind: "feature", setup }, t.agent);
    const skipped = [{ stepId: "bug-hunt", reason: "No external call or stored state." }, { stepId: "simplify", reason: "One-line change." }];
    await expect(save({ summary: "Build and review", steps: [build, quality], skipped: skipped.slice(0, 1) })).rejects.toThrow(/simplify/);
    await save({ summary: "Build and review", steps: [build, quality], skipped });
    expect((await t.context()).task.setup.skipped).toEqual(skipped);
  });

  it("revises a task saved under an older kind template", async () => {
    const t = await setup();
    const prProof = kindTemplate({ kind: "feature", deliveryTarget: "pr" }).at(-1)!.skills.at(-1)!;
    // build → quality → simplify → pr, before bug-hunt, the live call check and pr-proof.
    const steps = kindTemplate({ kind: "feature", deliveryTarget: "pr" }).filter(step => step.id !== "bug-hunt").map(({ skills, ...step }) =>
      ({ ...step, checks: step.checks.slice(0, 1), execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: skills.filter(skill => skill !== prProof), reason: "Fits." } }));
    const task = { ...t.task, kind: "feature", deliveryTarget: "pr", setup: { summary: "Feature", steps } };
    const db = t.bb.storage.database();
    db.prepare("UPDATE worktree_task_contexts SET context_json = ? WHERE environment_id = 'env'").run(JSON.stringify(task));
    db.prepare("UPDATE worktree_cards SET stage = 'simplify', active_step_id = 'simplify' WHERE environment_id = 'env'").run();
    const save = (outcome: string) => t.harness.behavior.callAgentTool("treelanes_set_task", { ...task, outcome }, t.agent);
    await expect(save("Fix it.")).rejects.toThrow('Template step "pr" must keep required skill');
    steps.at(-1)!.execution.skills.push(prProof);
    await save("Fix it.");
    expect((await t.context()).task).toMatchObject({ outcome: "Fix it.", setup: { steps: steps.map(step => expect.objectContaining({ id: step.id })) } });
  });

  it("keeps a stage worker visible when its task parent is hidden", async () => {
    const t = await setup();
    t.root.visibility = "hidden";
    await t.submit(await t.receipt());
    await t.idle();
    expect(t.stage()).toBe("quality");
    expect(t.threads.at(-1)!.visibility).toBe("visible");
    expect(t.root.visibility).toBe("hidden");
  });

  it.each(["archived", "deleted", "missing", "in another project"])("dispatches the next step under the task parent when its orchestrator is %s", async state => {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    const planner = t.threads[1]!;
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix and check the API", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
    }] } }, { ...t.agent, threadId: planner.id });
    if (state === "archived") planner.archivedAt = Date.now();
    else if (state === "deleted") planner.deletedAt = Date.now();
    else if (state === "missing") t.threads.splice(t.threads.indexOf(planner), 1);
    else planner.projectId = "other-project";
    t.visibility.validateParents = true;
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: planner, lastAssistantText: "Plan saved" });
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]).toMatchObject({ parentThreadId: t.root.id });
    expect(t.threads).toHaveLength(state === "missing" ? 2 : 3);
    expect((await t.context()).ownerThreadId).toBe(t.threads.at(-1)!.id);
  });

  it("lets the orchestrator read the saved task during a workspace capture failure", async () => {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    t.harness.sdk.stub("plugins.callRpc", async () => { throw new Error("502 workspace unavailable"); });
    const context = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, planner) as string);
    expect(context.task).toMatchObject(t.task);
    expect(context.workspaceDigest).toBeUndefined();
    expect(context.automaticSetup.thread_id).toBe(planner.threadId);
    await expect(t.context()).rejects.toThrow(/502|unavailable/);
  });

  it("loads plugin skills for board threads and only delivery and ponytail for the setup worker", async () => {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    const configure = (thread: typeof t.root) => t.harness.behavior.resolveAgentConfiguration({
      thread: { id: thread.id, title: thread.title, parentThreadId: thread.parentThreadId, sourceThreadId: null },
      project: { id: "project", kind: "standard", name: "Project", gitRemoteUrl: null },
      environment: { id: "env", name: "test", path: "/srv/worktree", workspaceProvisionType: "managed-worktree", branchName: "feat/test" },
      host: { id: "host", name: "Host" }, provider: { id: "codex", model: "small" }, origin: { kind: null, pluginId: null },
    });
    expect((await configure(t.threads[1]!)).skills).toEqual(["delivery", "ponytail"]);
    const board = await configure(t.root);
    expect(board.tools.length).toBeGreaterThan(0);
    expect(board.skills).toEqual(shippedSkills);
  });

  it("automatically reaches PR Watch after TDD, Quality and Simplify, and keeps PR when the plan changes", async () => {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, deliveryTarget: undefined } }, t.agent);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, t.agent) as string);
    expect(t.threads[1]!.visibility).toBe("visible");
    expect(ctx.task.deliveryTarget).toBe("pr");
    expect(t.requests[0]!.prompt).toContain("references/orchestration.md");
    expect(t.requests[0]!.prompt!.length).toBeLessThan(1000);
    const stages = ["tdd", "quality", "simplify", "pr"];
    const steps = stages.map(stage => ({ id: stage, title: stage, stage, instructions: "Complete the scoped work and submit current evidence",
      checks: ["API regression"], execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded test assignment" } }));
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Missing PR", steps: steps.slice(0, 3) } }, planner)).rejects.toThrow(/PR Watch/);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Automatic delivery", steps } }, planner);
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: t.threads[1]!, lastAssistantText: "Plan saved" });
    for (const [index, stage] of stages.slice(0, 3).entries()) {
      const worker = t.threads.at(-1)!;
      const agent = { ...t.agent, threadId: worker.id };
      const current = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, agent) as string);
      expect(current.stage).toBe(stage);
      if (stage === "tdd") {
        await expect(t.harness.behavior.callAgentTool("treelanes_set_task", { ...current.task, setup: { ...current.task.setup, steps: steps.slice(0, 3) } }, agent)).rejects.toThrow(/PR Watch/);
        await expect(t.harness.behavior.callAgentTool("treelanes_set_task", { ...current.task, deliveryTarget: "local" }, agent)).rejects.toThrow(/PR Watch/);
        const changed = structuredClone(current.task); changed.setup.steps[2].instructions = "Simplify only where useful; verify unchanged behavior";
        await t.harness.behavior.callAgentTool("treelanes_set_task", changed, agent);
      }
      if (stage === "quality") {
        const shortened = structuredClone(current.task);
        shortened.setup.steps[0].instructions = "Use the prior receipt. This step is complete.";
        const saved = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_set_task", shortened, agent) as string);
        expect(saved.task.setup.steps[0]).toEqual(current.task.setup.steps[0]);
        expect(saved.task.setup.steps.at(-1).stage).toBe("pr");
      }
      const fresh = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, agent) as string);
      await t.harness.behavior.callAgentTool("treelanes_complete_stage", { stage, stageUpdatedAt: fresh.stageUpdatedAt,
        taskRevision: fresh.taskRevision, workspaceDigest: fresh.workspaceDigest,
        checks: [{ name: "API regression", status: "passed", evidence: "API regression passed on current files" }],
        decisionsResolved: true, openFindings: [], summary: "Stage checked" }, agent);
      // No manual move, start, or confirmation at any handoff; an idle event is enough.
      await t.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Checks complete" });
      const next = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, t.agent) as string);
      expect(next.stage).toBe(stages[index + 1]);
      expect(t.requests).toHaveLength(index + 3);
    }
    expect(t.threads.slice(2).every(worker => worker.parentThreadId === planner.threadId)).toBe(true);
    expect(t.requests.at(-1)!.prompt).toContain("/babysit-pr");
    expect(t.requests).toHaveLength(5); // One setup worker and one worker per stage.
  });

  it("continues a normal worker that ended without a receipt, but never repeats that continuation", async () => {
    const t = await setup();
    const task = { ...t.task, deliveryTarget: "pr" };
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task }, t.agent);
    const steps = ["tdd", "quality", "simplify", "pr"].map(stage => ({ id: stage, title: stage, stage, instructions: "Complete and record the stage", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" } }));
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Full flow", steps } }, { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads[2]!;
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    t.harness.sdk.stub("threads.events.list", async () => [{ id: "normal-end", threadId: worker.id, seq: 20,
      createdAt: Date.now(), type: "turn/completed", data: { status: "completed" } }]);
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Tests pass. Ready for review." });
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(t.harness.inspection.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ threadId: worker.id });
    const next = await t.harness.lifecycle.reload(plugin); disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(next.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(t.requests).toHaveLength(2);
    next.harness.sdk.stub("threads.events.list", async () => [{ id: "stop", threadId: worker.id, seq: 21,
      createdAt: Date.now(), type: "system/thread/interrupted", data: { reason: "manual-stop" } }]);
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(next.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    const agent = { ...t.agent, threadId: worker.id };
    const ctx = JSON.parse(await next.harness.behavior.callAgentTool("treelanes_get_context", {}, agent) as string);
    await expect(next.harness.behavior.callAgentTool("treelanes_complete_stage", { stage: ctx.stage, stageUpdatedAt: ctx.stageUpdatedAt,
      taskRevision: ctx.taskRevision, workspaceDigest: ctx.workspaceDigest, decisionsResolved: true, openFindings: ["Local service test fails"],
      checks: [{ name: "API regression", status: "failed", evidence: "Local test service exits early" }], summary: "Need diagnosis" }, agent)).rejects.toThrow();
    next.harness.sdk.stub("threads.events.list", async () => [{ id: "blocked-end", threadId: worker.id, seq: 22,
      createdAt: Date.now() + 1, type: "turn/completed", data: { status: "completed" } }]);
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(next.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(next.harness.inspection.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ threadId: t.threads[1]!.id });
    expect(JSON.stringify(next.harness.inspection.sdk.callsTo("threads.send"))).toContain("task orchestrator");
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(next.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(t.requests).toHaveLength(2);
  });

  it.each(["quality", "simplify"])("continues an in-scope %s repair automatically in the same worker", async stage => {
    const t = await setup();
    t.bb.storage.database().prepare("UPDATE worktree_cards SET stage = ? WHERE environment_id = 'env'").run(stage);
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    t.harness.sdk.stub("threads.events.list", async () => [{ id: "finished-turn", threadId: "root", seq: 20,
      createdAt: Date.now() + 1, type: "turn/completed", data: { status: "completed" } }]);
    const evidence = { ...await t.receipt(), stage, checks: [{ name: "API regression", status: "failed", evidence: "New branch regression" }],
      nextAction: "Fix the branch regression and rerun API regression" };
    const response = await t.submit(evidence);
    expect(JSON.parse(String(response))).toMatchObject({ recorded: false, action: "repair" });
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: t.root, lastAssistantText: "Repair remains" });
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    const request = t.harness.inspection.sdk.callsTo("threads.send")[0]![0] as { threadId: string; input: { text: string }[] };
    expect(request.threadId).toBe("root");
    expect(request.input[0]!.text).toContain(`saved ${stage} repair`);
    expect(t.requests).toHaveLength(0);
    expect(t.stage()).toBe(stage);
  });

  it("continues a concrete TDD repair in the same thread once across reload, then advances on fresh evidence", async () => {
    const t = await setup();
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    t.harness.sdk.stub("threads.events.list", async () => [{
      id: "completed-turn", threadId: "root", seq: 20, createdAt: Date.now() + 1,
      type: "turn/completed", data: { status: "completed" },
    }]);
    const result = await t.submit({ ...await t.receipt(),
      checks: [{ name: "API regression", status: "failed", evidence: "Parser accepts a malformed entry" }],
      nextAction: "Reject the malformed entry in the existing parser, then rerun API regression",
    });
    expect(JSON.parse(String(result))).toMatchObject({ recorded: false, action: "repair" });
    await t.idle();
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    expect(t.harness.inspection.sdk.callsTo("threads.send")[0]?.[0]).toMatchObject({ threadId: "root", mode: "start" });
    expect(t.stage()).toBe("tdd");
    expect(t.requests).toHaveLength(0);
    const passingEvidence = await t.receipt();
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runSchedule("reconcile-worktrees");
    expect(next.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    await next.harness.behavior.callAgentTool("treelanes_complete_stage", passingEvidence, t.agent);
    await next.harness.behavior.emitThreadEvent("thread.idle", { thread: t.root, lastAssistantText: "[workflow:tdd-complete]" });
    expect(t.requests).toHaveLength(1);
  });

  it.each(["pause", "interrupted", "newer-turn", "question", "queued", "active", "disabled", "fresh-pass", "new-task"])("does not continue a TDD repair after %s", async (gate) => {
    const t = await setup();
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    t.harness.sdk.stub("threads.events.list", async () => [{
      id: "last-event", threadId: "root", seq: 20, createdAt: Date.now() + 1,
      type: gate === "newer-turn" ? "client/turn/requested" : "turn/completed",
      data: { status: gate === "interrupted" ? "interrupted" : "completed" },
    }]);
    await t.submit({ ...await t.receipt(),
      checks: [{ name: "API regression", status: "failed", evidence: "Parser rejects a valid entry" }],
      nextAction: "Fix the entry parser and rerun API regression",
    });
    if (gate === "pause") await t.harness.behavior.runCli(["pause", "env"]);
    if (gate === "active") t.root.status = "active";
    if (gate === "question") t.harness.sdk.stub("threads.interactions.list", async () => [{ id: "question" }]);
    if (gate === "queued") t.harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "queued" }]);
    if (gate === "disabled") await t.harness.behavior.setSettings({ autoAdvanceImplementation: false });
    if (gate === "fresh-pass") await t.submit(await t.receipt());
    if (gate === "new-task") await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, outcome: "Changed scope" }, t.agent);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
  });

  it("never sends the same repair twice when the first send result is unknown", async () => {
    const t = await setup();
    t.harness.sdk.stub("threads.send", async () => { throw new Error("response lost"); });
    t.harness.sdk.stub("threads.events.list", async () => [{
      id: "done", threadId: "root", seq: 20, createdAt: Date.now() + 1,
      type: "turn/completed", data: { status: "completed" },
    }]);
    const failed = { ...await t.receipt(), checks: [{ name: "API regression", status: "failed", evidence: "Parser failure" }],
      nextAction: "Repair parser and rerun API regression" };
    await t.submit(failed);
    await Promise.all([t.idle(), t.harness.behavior.runSchedule("reconcile-worktrees")]);
    await t.submit({ ...failed, summary: "Same failure, reported again" });
    await t.idle();
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(1);
    const health = await t.harness.behavior.runCli(["health", "project"]);
    expect(JSON.parse(String(health.stdout))).toEqual([expect.objectContaining({ status: "repair-uncertain" })]);
    expect(t.requests).toHaveLength(0);
  });

  it("records a required human decision even when a repair action was supplied", async () => {
    const t = await setup();
    await t.submit(await t.receipt());
    await expect(t.submit({ ...await t.receipt(), decisionsResolved: false,
      nextAction: "Implement the unapproved API choice",
    })).rejects.toThrow();
    expect((await t.context()).blockedAttempt.evidence.decisionsResolved).toBe(false);
    await t.idle();
    expect(t.stage()).toBe("tdd");
    expect(t.harness.inspection.sdk.callsTo("threads.send")).toHaveLength(0);
    expect(t.requests).toHaveLength(0);
  });

  it("preserves accepted long check names through setup, execution, and completion", async () => {
    const t = await setup();
    const name = "Required integration check: " + "x".repeat(996);
    expect(name.length).toBe(1024);
    const task = { ...t.task, requiredChecks: [name] };
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task }, t.agent);
    const proposal = { setup: { summary: "Run the exact accepted check", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Keep the accepted scope and run the exact check", checks: [name],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
    }] } };
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = { ...t.agent, threadId: t.threads[2]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    expect(ctx.requiredChecks).toEqual([name]);
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", {
      stage: ctx.stage, stageUpdatedAt: ctx.stageUpdatedAt, taskRevision: ctx.taskRevision, workspaceDigest: ctx.workspaceDigest,
      checks: [{ name, status: "passed", evidence: "Exact accepted integration check passes" }],
      decisionsResolved: true, openFindings: [], summary: "Checked the requested fix",
    }, worker);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect((await t.context()).setupComplete).toBe(true);
    const finishedBoard = await t.harness.behavior.callRpc("getBoard", { projectId: "project" }) as { cards: Array<{ note: string }> };
    expect(finishedBoard.cards[0]?.note).toContain("Complete locally. No PR step is planned.");
    expect(t.requests).toHaveLength(2);
  });

  it.each([[], ["--help"], ["-h"], ["help"]])("returns complete CLI help without starting workflow work: %j", async (...args) => {
    const t = await setup(false);
    const result = await t.harness.behavior.runCli(args);
    expect(result.exitCode).toBe(0);
    for (const command of ["deliver", "apply-setup", "recover", "context"]) expect(result.stdout).toContain(command);
    expect(result.stdout).toContain("nextAction");
    expect(t.requests).toHaveLength(0);
  });

  it("reads an unassigned worktree without creating a card, capturing files, or starting work", async () => {
    const t = await setup(false);
    const context = await t.context();
    expect(context).toMatchObject({ status: "unassigned", environmentId: "env", stage: null, stageUpdatedAt: null,
      ownerThreadId: null, task: null, taskRevision: 0, workspaceDigest: null });
    expect(context.instruction).toContain("deliver");
    expect(context.instruction).toContain("research");
    const cli = await t.harness.behavior.runCli(["context"], t.agent);
    expect(cli.exitCode).toBe(0);
    expect(JSON.parse(String(cli.stdout))).toEqual(context);
    expect(t.requests).toHaveLength(0);
    expect(t.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM worktree_cards").get()).toEqual({ count: 0 });
    expect(t.snapshot.calls.filter(({ area }) => area.startsWith("git."))).toHaveLength(0);
    await expect(t.harness.behavior.callAgentTool("treelanes_set_task", t.task, t.agent)).rejects.toThrow(/Assign a Worktree Stage/);
    await expect(t.submit({ stage: "tdd", stageUpdatedAt: 0, taskRevision: 0, workspaceDigest: "invented",
      checks: [], decisionsResolved: true, openFindings: [], summary: "Not assigned" })).rejects.toThrow(/Assign a Worktree Stage/);
    expect(t.requests).toHaveLength(0);
  });

  it("keeps a rejected TDD result visible and stops unchanged recovery after reload", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
    }] } }, { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = { ...t.agent, threadId: t.threads[2]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    const evidence = { ...await t.receipt(), stageUpdatedAt: ctx.stageUpdatedAt,
      checks: [{ name: "API regression", status: "failed", evidence: "25 failures also reproduce on the base branch" }],
      openFindings: ["Base failures outside the accepted scope"] };
    await expect(t.harness.behavior.callAgentTool("treelanes_complete_stage", evidence, worker)).rejects.toThrow();
    const health = await t.harness.behavior.runCli(["health", "project"]);
    expect(JSON.parse(String(health.stdout))).toEqual([expect.objectContaining({ status: "checks-blocked", error: expect.stringContaining("Base failures") })]);
    expect(JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string).blockedAttempt.evidence).toEqual(evidence);
    const board = await t.harness.behavior.callRpc("getBoard", { projectId: "project" }) as { cards: Array<{ note: string; pendingThreadStart: unknown }> };
    expect(board.cards[0]?.note).toContain("Blocked: ");
    expect(board.cards[0]?.pendingThreadStart).toBeNull();
    const next = await t.harness.lifecycle.reload(plugin); t.harness = next.harness;
    disposals.push(() => next.harness.lifecycle.dispose());
    t.threads[2]!.status = "error";
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    await t.harness.behavior.runCli(["reconcile", "project"]);
    expect(t.requests).toHaveLength(2);
    await expect(t.harness.behavior.callAgentTool("treelanes_recover", { reason: "The same base failures remain" }, worker)).rejects.toThrow(/nextAction/);
    expect(t.requests).toHaveLength(2);
    expect(next.bb.storage.database().prepare("SELECT stage FROM worktree_cards").get()).toEqual({ stage: "tdd" });
    expect(next.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM worktree_stage_results").get()).toEqual({ count: 0 });
  });

  it("replaces a rejected result with fresh passing evidence without another TDD worker", async () => {
    const t = await setup();
    await expect(t.submit({ ...await t.receipt(), checks: [{ name: "API regression", status: "blocked", evidence: "Local test service unavailable" }] })).rejects.toThrow();
    expect((await t.context()).blockedAttempt).toBeTruthy();
    await t.submit(await t.receipt());
    expect((await t.context()).blockedAttempt).toBeNull();
    await t.idle();
    expect(t.stage()).toBe("quality");
    expect(t.requests).toHaveLength(1);
  });

  it("requires a concrete recovery action for blocked checks and keeps human decisions blocked", async () => {
    const t = await setup();
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
    }] } }, { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = { ...t.agent, threadId: t.threads[2]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    const evidence = { ...await t.receipt(), stageUpdatedAt: ctx.stageUpdatedAt, decisionsResolved: false,
      checks: [{ name: "API regression", status: "failed", evidence: "Local parser does not reject zero-length entries" }] };
    await expect(t.harness.behavior.callAgentTool("treelanes_complete_stage", evidence, worker)).rejects.toThrow();
    const recovery = { reason: "Parser regression fails", nextAction: "Bound the local parser entry length and rerun the exact regression" };
    await expect(t.harness.behavior.callAgentTool("treelanes_recover", recovery, worker)).rejects.toThrow(/human decision/);
    await expect(t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...evidence, decisionsResolved: true }, worker)).rejects.toThrow();
    const result = await t.harness.behavior.runCli(["recover", JSON.stringify(recovery)], worker);
    expect(result.exitCode).toBe(0);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    expect(JSON.stringify(t.harness.inspection.sdk.callsTo("threads.send"))).toContain(recovery.nextAction);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
  });

  it("invalidates an earlier passing receipt when the same owner records a blocker", async () => {
    const t = await setup();
    await t.submit(await t.receipt());
    await expect(t.submit({ ...await t.receipt(), openFindings: ["Required behavior still fails"] })).rejects.toThrow();
    await t.idle();
    expect(t.stage()).toBe("tdd");
    expect(t.requests).toHaveLength(0);
  });

  it("does not store blockers from stale or unassigned submissions", async () => {
    const t = await setup();
    const bad = { ...await t.receipt(), openFindings: ["Failed"] };
    t.snapshot.files.set("src/file.ts", { content: "changed" });
    await expect(t.submit(bad)).rejects.toThrow(/stale/);
    expect((await t.context()).blockedAttempt).toBeNull();
    const other = { ...t.root, id: "other" }; t.threads.push(other);
    await expect(t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), openFindings: ["Failed"] }, { ...t.agent, threadId: other.id })).rejects.toThrow(/assigned/);
    expect((await t.context()).blockedAttempt).toBeNull();
  });

  it("does not turn a blocked manual task into a new automatic setup", async () => {
    const t = await setup();
    await expect(t.submit({ ...await t.receipt(), openFindings: ["Base failure remains"] })).rejects.toThrow();
    await expect(t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent)).rejects.toThrow(/blocked/i);
    expect(t.requests).toHaveLength(0);
  });

  it("rejects recovery when ownership changes during the pending-input read", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
    }] } }, { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = { ...t.agent, threadId: t.threads[2]!.id };
    t.harness.inspection.sdk.stub("threads.interactions.list", async () => {
      t.bb.storage.database().prepare("UPDATE worktree_cards SET owner_thread_id = 'other'").run();
      return [];
    });
    await expect(t.harness.behavior.callAgentTool("treelanes_recover", { reason: "Failure", nextAction: "Fix parser" }, worker)).rejects.toThrow(/changed/);
    expect(t.bb.storage.database().prepare("SELECT recovery_count FROM worktree_delivery_runs").get()).toEqual({ recovery_count: 0 });
    expect(t.requests).toHaveLength(2);
  });

  it("replaces an outdated initial setup once and dispatches only the current task", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    const oldPlanner = { ...t.agent, threadId: t.threads[1]!.id };
    const task = { ...t.task, requiredChecks: [...t.task.requiredChecks, "Security CI"] };
    await t.harness.behavior.callAgentTool("treelanes_set_task", task, t.agent);
    const before = await t.context();
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    t.threads[2]!.status = "active";
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]?.prompt).toContain("treelanes_get_context");
    const plannerContext = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, { ...t.agent, threadId: t.threads[2]!.id }) as string);
    expect(plannerContext.task.requiredChecks).toContain("Security CI");
    const current = await t.context();
    expect(current.automaticSetup).toMatchObject({ kind: "initial", task_revision: before.taskRevision, status: "started", attempts: 1 });
    expect(current.task).toEqual(before.task);
    expect(current.ownerThreadId).toBe(before.ownerThreadId);
    expect(current.stageUpdatedAt).toBe(before.stageUpdatedAt);
    const proposal = { setup: { summary: "Fix and enforce CI", steps: [{ id: "fix", title: "Fix", stage: "tdd", instructions: "Fix and enforce CI", checks: task.requiredChecks,
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" } }] } };
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, oldPlanner)).rejects.toThrow(/assigned/);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, { ...t.agent, threadId: t.threads[2]!.id });
    t.threads[2]!.status = "idle";
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(3);
    const workerContext = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, { ...t.agent, threadId: t.threads[3]!.id }) as string);
    expect(workerContext.requiredChecks).toContain("Security CI");
  });

  it.each(["reconcile", "recover"])("repairs a persisted stale initial request through %s after reload", async (method) => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, requiredChecks: [...t.task.requiredChecks, "Security CI"] }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, requiredChecks: [...t.task.requiredChecks, "Required Security CI"] }, t.agent);
    // Persist the state left by the old plugin, using the host's real test database.
    t.bb.storage.database().prepare("UPDATE worktree_setup_requests SET status = 'stale', last_error = 'Task or stage changed'").run();
    const next = await t.harness.lifecycle.reload(plugin); t.harness = next.harness;
    disposals.push(() => next.harness.lifecycle.dispose());
    if (method === "recover") {
      await t.harness.behavior.callAgentTool("treelanes_recover", { reason: "Initial setup assignment is stale" }, t.agent);
      expect(t.requests).toHaveLength(1);
    }
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    const current = await t.harness.behavior.callAgentTool("treelanes_get_context", {}, t.agent);
    const context = JSON.parse(current as string);
    expect(context.automaticSetup).toMatchObject({ kind: "initial", status: "started", task_revision: context.taskRevision });
    expect(t.requests[1]?.prompt).toContain(`"taskRevision":${context.taskRevision}`);
    expect(context.task.requiredChecks).toContain("Required Security CI");
    expect(next.bb.storage.database().prepare("SELECT recovery_count FROM worktree_delivery_runs").get()).toEqual({ recovery_count: 0 });
    expect(next.bb.storage.database().prepare("SELECT COUNT(*) AS count FROM worktree_setup_requests").get()).toEqual({ count: 2 });
  });

  it.each(["pause", "live worker", "pending input"])("waits for %s before starting a replacement planner", async (blocker) => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, requiredChecks: [...t.task.requiredChecks, "Security CI"] }, t.agent);
    if (blocker === "pause") await t.harness.behavior.runCli(["pause", "env"]);
    const other = { ...t.root, id: "other-thread" };
    t.threads.push(other);
    if (blocker === "live worker") other.status = "active";
    if (blocker === "pending input") Object.assign(other, { hasPendingInteraction: true });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(1);
    if (blocker === "pause") await t.harness.behavior.runCli(["resume", "env"]);
    other.status = "idle";
    Object.assign(other, { hasPendingInteraction: false });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
  });

  it("does not revive an initial setup after the user changes the stage", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.runCli(["move", "design", t.root.id]);
    expect(t.stage()).toBe("design");
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, requiredChecks: [...t.task.requiredChecks, "Security CI"] }, t.agent);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    await expect(t.harness.behavior.callAgentTool("treelanes_recover", { reason: "Old setup stopped" }, t.agent)).rejects.toThrow();
    expect(t.requests).toHaveLength(1);
    expect(t.stage()).toBe("design");
  });

  it("keeps an idle setup worker for correction without spawning a replacement", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    for (let i = 0; i < 3; i++) await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(1);
    expect(t.retries).toHaveLength(0);
    expect((await t.context()).automaticSetup).toMatchObject({ status: "started", thread_id: t.threads[1]!.id });
  });

  it("resumes only the requested worktree", async () => {
    const t = await setup();
    const other = { ...t.root, id: "other-worker", environmentId: "other-env", status: "error" as const };
    t.threads.push(other);
    t.bb.storage.database().prepare("INSERT INTO worktree_cards(environment_id, stage, updated_at, owner_thread_id) VALUES ('other-env', 'tdd', 42, 'other-worker')").run();
    await t.harness.behavior.runCli(["resume", "env"]);
    expect(t.retries).toHaveLength(0);
    expect(t.requests).toHaveLength(0);
  });

  it.each(["planner", "worker"])("resumes a failed %s on the same thread across reload and concurrent reconciliation", async kind => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    if (kind === "worker") {
      await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{
        id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
        execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" },
      }] } }, { ...t.agent, threadId: t.threads[1]!.id });
      await t.harness.behavior.runSchedule("reconcile-worktrees");
    }
    const worker = t.threads.at(-1)!;
    const before = await t.context();
    worker.status = "error";
    Object.assign(worker, { hasPendingInteraction: true });
    await t.harness.behavior.runCli(["resume", "env"]);
    expect(t.retries).toHaveLength(0);
    Object.assign(worker, { hasPendingInteraction: false });
    await t.harness.behavior.runCli(["pause", "env"]);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.retries).toHaveLength(0);
    const next = await t.harness.lifecycle.reload(plugin); t.harness = next.harness;
    disposals.push(() => next.harness.lifecycle.dispose());
    await Promise.all([t.harness.behavior.runCli(["resume", "env"]), t.harness.behavior.runSchedule("reconcile-worktrees")]);
    expect(t.retries).toEqual([{ threadId: worker.id, turnRequestId: `${worker.id}-failed`, reason: "Resume the assigned workflow thread after a failed turn" }]);
    expect(t.requests).toHaveLength(kind === "worker" ? 2 : 1);
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, t.agent) as string);
    expect(ctx.taskRevision).toBe(before.taskRevision);
    expect(ctx.stageUpdatedAt).toBe(before.stageUpdatedAt);
    expect(ctx.ownerThreadId).toBe(before.ownerThreadId);
    expect(next.bb.storage.database().prepare("SELECT recovery_count FROM worktree_delivery_runs").get()).toEqual({ recovery_count: 0 });
    // A stale failure view cannot duplicate the failed turn, even after reload.
    const restarted = await t.harness.lifecycle.reload(plugin); t.harness = restarted.harness;
    disposals.push(() => restarted.harness.lifecycle.dispose());
    worker.status = "error";
    await t.harness.behavior.runCli(["resume", "env"]);
    expect(t.retries).toHaveLength(1);
    // Further failures stay in the same thread, within a durable retry budget.
    t.failedRequests.set(worker.id, "second-failure");
    await t.harness.behavior.runCli(["resume", "env"]);
    expect(t.retries).toHaveLength(2);
    worker.status = "error"; t.failedRequests.set(worker.id, "third-failure");
    await t.harness.behavior.runCli(["resume", "env"]);
    expect(t.retries).toHaveLength(2);
    expect(t.requests).toHaveLength(kind === "worker" ? 2 : 1);
    const health = await t.harness.behavior.runCli(["health", "project"]);
    expect(String(health.stdout)).toContain("retry-blocked");
  });

  it("shows a stale setup in health while it has no implementation launch", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, requiredChecks: [...t.task.requiredChecks, "Security CI"] }, t.agent);
    t.bb.storage.database().prepare("UPDATE worktree_setup_requests SET status = 'stale', last_error = 'Task or stage changed'").run();
    const health = await t.harness.behavior.runCli(["health", "project"]);
    expect(JSON.parse(String(health.stdout))).toEqual([expect.objectContaining({ status: "setup-stale", error: "Task or stage changed" })]);
  });

  it("converts a matching legacy stage list through the assigned setup worker without changing authority", async () => {
    const t = await setup(false, { startInDesign: true, useInitiatingThread: true });
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "design", task: t.task }, t.agent);
    const stages = ["tdd", "quality", "simplify", "pr"];
    const legacyTask = { ...(await t.context()).task, deliveryStages: stages,
      stageChecks: { tdd: ["Scope check"], quality: ["Required checks"] } };
    await t.harness.behavior.callAgentTool("treelanes_set_task", legacyTask, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    const before = await t.context();
    const steps = stages.map(stage => ({ id: stage, title: stage, stage,
      instructions: "Complete the saved task", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded test assignment" } }));
    const proposal = { setup: { summary: "Complete approved stages", steps } };
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", {
      setup: { ...proposal.setup, steps: steps.filter(step => step.stage !== "simplify") },
    }, t.agent)).rejects.toThrow(/deliveryStages/i);
    expect((await t.context()).task).toEqual(before.task);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, t.agent);
    const after = await t.context();
    const { deliveryStages, ...authority } = before.task;
    expect(after.task).toEqual({ ...authority, setup: proposal.setup });
    expect(after.taskRevision).toBe(before.taskRevision + 1);
    expect(after.automaticSetup.status).toBe("applied");
    expect(after.activeStep.id).toBe("tdd");
    expect(t.requests).toHaveLength(0);
    await t.idle();
    expect(t.requests).toHaveLength(1);
    expect((await t.context()).ownerThreadId).toBe(t.threads[1]!.id);
  });

  it("automatically plans, validates, and starts an authorized task once across reload", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.prompt).toContain("treelanes_apply_setup");
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    const proposal = { setup: { summary: "One focused fix", steps: [{ id: "fix", title: "Fix", stage: "tdd", instructions: "Fix the API bug", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: ["tdd"], reason: "Bounded API change" } }] } };
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, planner);
    expect(t.requests).toHaveLength(1);
    const next = await t.harness.lifecycle.reload(plugin); t.harness = next.harness;
    disposals.push(() => next.harness.lifecycle.dispose());
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]).toMatchObject({ providerId: "codex", model: "small", reasoningLevel: "low" });
    const worker = { ...t.agent, threadId: t.threads[2]!.id };
    const context = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    expect(context.ownerThreadId).toBe(worker.threadId);
    expect(context.activeStep.id).toBe("fix");
  });

  it("explicitly replans twice, retains checks, and then stops", async () => {
    const t = await setup();
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    const proposal = { setup: { summary: "Fix", steps: [{ id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" } }] } };
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, t.agent)).rejects.toThrow(/assigned/);
    for (let cycle = 0; cycle < 3; cycle++) {
      const planner = { ...t.agent, threadId: (await t.context()).automaticSetup.thread_id ?? t.threads[1]!.id };
      if (cycle > 0) {
        const dropped = structuredClone(proposal); dropped.setup.steps[0]!.checks = ["easier"];
        await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", dropped, planner)).rejects.toThrow(/retain/);
        proposal.setup.steps[0]!.execution.model = "large";
        proposal.setup.steps[0]!.execution.reasoningLevel = "high";
        proposal.setup.steps[0]!.instructions = `Address failure ${cycle}`;
      }
      await t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, planner);
      await t.harness.behavior.runSchedule("reconcile-worktrees");
      const worker = t.threads.at(-1)!;
      expect(worker.id).not.toBe(planner.threadId);
      const recover = () => t.harness.behavior.callAgentTool("treelanes_recover", { reason: "Needs a different plan", nextAction: "Use the larger model to diagnose the API" }, { ...t.agent, threadId: worker.id });
      if (cycle < 2) await recover();
      else await expect(recover()).rejects.toThrow(/limit/);
      await t.harness.behavior.runSchedule("reconcile-worktrees");
    }
    expect(t.requests).toHaveLength(4);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(4);
    expect(t.requests[2]?.model).toBe("large");
    const current = await t.context();
    expect(current.task.requiredChecks).toEqual(t.task.requiredChecks);
    expect(current.task.allowedActions).toEqual(t.task.allowedActions);
  });

  it("waits for the worker to stop and respects pause before plan recovery", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{ id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" } }] } }, planner);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads[2]!; worker.status = "active";
    await t.harness.behavior.callAgentTool("treelanes_recover", { reason: "The regression still fails after local fixes" }, { ...t.agent, threadId: worker.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees"); expect(t.requests).toHaveLength(2);
    worker.status = "idle";
    await t.harness.behavior.runCli(["pause", "env"]);
    await t.harness.behavior.runSchedule("reconcile-worktrees"); expect(t.requests).toHaveLength(2);
    t.harness.sdk.stub("threads.send", async () => ({ ok: true }));
    await t.harness.behavior.runCli(["resume", "env"]); expect(t.requests).toHaveLength(2);
    expect(t.harness.inspection.sdk.callsTo("threads.send").at(-1)?.[0]).toMatchObject({ threadId: t.threads[1]!.id });
  });

  it("adopts a live setup worker after a lost spawn response and reload", async () => {
    const t = await setup(); t.visibility.failNextSpawnAfterCreate = true;
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    t.threads[1]!.status = "active";
    const next = await t.harness.lifecycle.reload(plugin); t.harness = next.harness;
    disposals.push(() => next.harness.lifecycle.dispose());
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(1);
    const context = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, t.agent) as string);
    expect(context.automaticSetup).toMatchObject({ status: "started", thread_id: t.threads[1]!.id, attempts: 1 });
    const health = await t.harness.behavior.runCli(["health", "project"]);
    expect(JSON.parse(String(health.stdout))).toEqual([]);
  });

  it("keeps a paused proposal and an unsupported model from changing the task", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    const proposal = { setup: { summary: "Fix", steps: [{ id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "missing", reasoningLevel: "low", skills: [], reason: "Bounded fix" } }] } };
    const before = await t.context();
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, planner)).rejects.toThrow(/model/i);
    proposal.setup.steps[0]!.execution.model = "small";
    await t.harness.behavior.runCli(["pause", "env"]);
    await expect(t.harness.behavior.callAgentTool("treelanes_apply_setup", proposal, planner)).rejects.toThrow(/unpaused/);
    expect((await t.context()).taskRevision).toBe(before.taskRevision);
    expect(t.requests).toHaveLength(1);
    await expect(t.harness.behavior.callAgentTool("treelanes_set_task", t.task, planner)).rejects.toThrow(/cannot change/);
  });

  it("does not replan a worker error while human input is pending", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Fix", steps: [{ id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded fix" } }] } }, { ...t.agent, threadId: t.threads[1]!.id });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    Object.assign(t.threads[2]!, { status: "error", hasPendingInteraction: true });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
  });

  it("runs custom steps with chosen execution and resumes the next step after reload", async () => {
    const t = await setup();
    const step = (id: string, model: string, reasoningLevel: string) => ({ id, title: id, stage: "tdd", instructions: `Do ${id} only`, checks: ["Step check"],
      execution: { providerId: "codex", model, reasoningLevel, skills: ["tdd"], reason: "Fits this step" } });
    const task = { ...t.task, setup: { summary: "Inspect then implement", steps: [step("inspect", "small", "low"), step("implement", "large", "high")] } };
    task.setup.steps[1]!.execution.providerId = "claude-code";
    await t.harness.behavior.callAgentTool("treelanes_set_task", task, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    expect(t.requests[0]).toMatchObject({ providerId: "codex", model: "small", reasoningLevel: "low" });
    expect(t.requests[0]?.prompt).toContain("execution.selectedSkills");
    expect(t.requests[0]?.prompt).not.toContain("/skills/tdd/SKILL.md");
    const worker = { ...t.agent, threadId: t.threads[1]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    expect(ctx.activeStep.id).toBe("inspect");
    expect(JSON.stringify(ctx.execution.selectedSkills)).toContain("/skills/tdd/SKILL.md");
    expect(ctx.task).toEqual({ constraints: [], decisionInputs: [], ...task });
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), stageUpdatedAt: ctx.stageUpdatedAt,
      checks: [{ name: "API regression", status: "passed", evidence: "3 tests pass" }, { name: "Step check", status: "passed", evidence: "Inspection passed" }] }, worker);
    const reloaded = await t.harness.lifecycle.reload(plugin);
    t.harness = reloaded.harness;
    disposals.push(() => reloaded.harness.lifecycle.dispose());
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    expect(t.requests[1]).toMatchObject({ providerId: "claude-code", model: "large", reasoningLevel: "high" });
    const nextWorker = { ...t.agent, threadId: t.threads[2]!.id };
    const next = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, nextWorker) as string);
    expect(next.activeStep.id).toBe("implement");
    expect(next.completedStepIds).toEqual(["inspect"]);
    expect(next.stageUpdatedAt).toBeGreaterThan(ctx.stageUpdatedAt);
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", { stage: next.stage, stageUpdatedAt: next.stageUpdatedAt,
      taskRevision: next.taskRevision, workspaceDigest: next.workspaceDigest, decisionsResolved: true, openFindings: [], summary: "Implementation passed",
      checks: [{ name: "API regression", status: "passed", evidence: "3 tests pass" }, { name: "Step check", status: "passed", evidence: "Implementation passed" }] }, nextWorker);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    const playbooks = await t.harness.behavior.runCli(["playbooks", "project"]);
    expect(JSON.parse(String(playbooks.stdout))).toHaveLength(1);
    expect(JSON.parse(String(playbooks.stdout))[0].setup.steps).toHaveLength(2);
  });

  it("adds and removes future steps but freezes a started step's execution", async () => {
    const t = await setup();
    const step = (id: string) => ({ id, title: id, stage: "tdd", instructions: `Run ${id}`, checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: ["tdd"], reason: "Focused work" } });
    const task = { ...t.task, setup: { summary: "One checked step", steps: [step("fix")] } };
    await t.harness.behavior.callAgentTool("treelanes_set_task", task, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    const worker = { ...t.agent, threadId: t.threads[1]!.id };
    const added = { ...task, setup: { summary: "Add a check after new findings", steps: [...task.setup.steps, step("check")] } };
    await t.harness.behavior.callAgentTool("treelanes_set_task", added, worker);
    expect((await t.context()).nextStep.id).toBe("check");
    await t.harness.behavior.callAgentTool("treelanes_set_task", task, worker);
    expect((await t.context()).nextStep).toBeNull();
    const changed = structuredClone(task); changed.setup.steps[0]!.execution.model = "large";
    await expect(t.harness.behavior.callAgentTool("treelanes_set_task", changed, worker)).rejects.toThrow(/already started/);
    expect(t.requests).toHaveLength(1);
  });

  it("blocks setup dispatch while paused and never substitutes an unknown model", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, setup: { summary: "Check selection", steps: [{
      id: "fix", title: "Fix", stage: "tdd", instructions: "Fix the bug", checks: ["API regression"],
      execution: { providerId: "codex", model: "missing", reasoningLevel: "low", skills: [], reason: "Explicit choice" },
    }] } }, t.agent);
    await t.harness.behavior.runCli(["pause", "env"]);
    await expect(t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent)).rejects.toThrow(/paused/);
    await t.harness.behavior.runCli(["resume", "env"]);
    await expect(t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent)).rejects.toThrow(/model/i);
    expect(t.requests).toHaveLength(0);
    const corrected = (await t.context()).task;
    corrected.setup.steps[0].execution.model = "small";
    await t.harness.behavior.callAgentTool("treelanes_set_task", corrected, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_start", {}, t.agent);
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.model).toBe("small");
  });

  it("stores a PR setup only after a matching merge", async () => {
    const t = await setup();
    const execution = { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" };
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, setup: { summary: "Fix and PR", steps: [
      { id: "fix", title: "Fix", stage: "tdd", instructions: "Fix", checks: ["API regression"], execution },
      { id: "pr", title: "PR", stage: "pr", instructions: "Create and watch PR", checks: [], execution },
    ] } }, t.agent);
    t.pullRequests.env = { outcome: "available", pullRequest: {
      attention: "merged", baseRefName: "main", headRefName: "feat/test", state: "merged", number: 7,
      title: "Fix", updatedAt: "2026-09-05T00:00:00Z", url: "https://github.com/example/repo/pull/7",
      checks: { failedCount: 0, passedCount: 1, pendingCount: 0, state: "passing", totalCount: 1 },
      mergeability: { mergeStateStatus: "CLEAN", mergeable: "MERGEABLE", state: "mergeable" },
      review: { reviewRequestCount: 0, state: "approved" },
    } };
    await expect(t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "done" }, t.agent)).rejects.toThrow(/setup.*complete/i);
    await t.submit(await t.receipt()); await t.idle();
    expect(t.stage()).toBe("pr");
    const before = await t.harness.behavior.runCli(["playbooks", "project"]);
    expect(JSON.parse(String(before.stdout))).toEqual([]);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.stage()).toBe("done");
    const after = await t.harness.behavior.runCli(["playbooks", "project"]);
    expect(JSON.parse(String(after.stdout))).toEqual([expect.objectContaining({ pullRequest: expect.objectContaining({ number: 7 }), results: [expect.objectContaining({ stepId: "fix" })] })]);
  });

  it("ignores normal idle text outside a worktree without recording an error", async () => {
    const t = await setup();
    t.harness.inspection.sdk.stub("threads.get", async () => makeThreadResponse({ id: "plain" }));
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: makeThreadResponse({ id: "plain" }), lastAssistantText: "Read-only evaluation complete." });
    expect(t.harness.inspection.logEntries.filter(entry => entry.level === "error")).toEqual([]);
  });

  it("requires fresh evidence after the delivery plan changes", async () => {
    const t = await setup(); await t.submit(await t.receipt());
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryStages: ["tdd", "quality", "pr"] }, t.agent);
    await t.idle(); expect(t.stage()).toBe("tdd"); expect(t.requests).toHaveLength(0);
  });

  it("uses the task plan to skip a needless Simplify stage", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryStages: ["tdd", "quality", "pr"] }, t.agent);
    await t.submit(await t.receipt()); await t.idle();
    const worker = { ...t.agent, threadId: t.threads[1]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    expect(ctx.nextStage).toBe("pr");
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), stage: "quality", stageUpdatedAt: ctx.stageUpdatedAt, workspaceDigest: ctx.workspaceDigest }, worker);
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: t.threads[1]!, lastAssistantText: "Clear.\n[workflow:quality-clear]" });
    expect(t.stage()).toBe("pr");
    expect(t.requests).toHaveLength(2);
  });

  it("keeps global checks and adds checks for the current stage", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, stageChecks: { tdd: ["Type check"], quality: ["Review"] } }, t.agent);
    expect((await t.context()).requiredChecks).toEqual(["API regression", "Type check"]);
    await expect(t.submit(await t.receipt())).rejects.toThrow(/Type check/);
    const receipt = await t.receipt(); receipt.checks.push({ name: "Type check", status: "passed", evidence: "tsc: exit 0" });
    await t.submit(receipt); await t.idle(); expect(t.stage()).toBe("quality");
  });

  it("can finish the planned work without starting PR work", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryStages: ["tdd", "quality"] }, t.agent);
    await t.submit(await t.receipt()); await t.idle();
    const worker = { ...t.agent, threadId: t.threads[1]!.id };
    const ctx = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, worker) as string);
    expect(ctx.nextStage).toBeNull();
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), stage: "quality", stageUpdatedAt: ctx.stageUpdatedAt, workspaceDigest: ctx.workspaceDigest }, worker);
    await t.harness.behavior.runCli(["reconcile"]);
    expect(t.stage()).toBe("quality"); expect(t.requests).toHaveLength(1);
  });

  it.each([["tdd", "pr"], ["quality", "tdd"], ["quality", "quality"], ["review"]])("rejects an invalid delivery plan %j", async (...deliveryStages) => {
    const t = await setup();
    await expect(t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, deliveryStages }, t.agent)).rejects.toThrow();
  });

  it("reads the assigned worker even when it is hidden from the card", async () => {
    const t = await setup(); await t.submit(await t.receipt()); await t.idle();
    t.visibility.hideWorkers = true;
    const result = await t.harness.behavior.runCli(["health"]);
    expect(JSON.parse(String(result.stdout))).toEqual([expect.objectContaining({ status: "evidence-needed" })]);
  });

  it("does not let an agent bypass completion by assigning a later stage", async () => {
    const t = await setup();
    const result = await t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "pr" }, t.agent);
    expect(String(result)).toMatch(/completion receipt/i);
    expect(t.stage()).toBe("tdd");
    expect(t.requests).toHaveLength(0);
  });

  it("records check evidence and advances once with the same task and files", async () => {
    const t = await setup();
    const evidence = await t.receipt();
    await t.submit(evidence);
    const row = t.bb.storage.database().prepare("SELECT * FROM worktree_stage_results").get() as { task_revision: number; evidence_json: string };
    expect(row.task_revision).toBe(evidence.taskRevision);
    expect(JSON.parse(row.evidence_json)).toEqual(evidence);
    await Promise.all([t.idle(), t.idle()]);
    expect(t.stage()).toBe("quality");
    expect(t.requests).toHaveLength(1);
    expect(t.requests[0]?.prompt!.length).toBeLessThan(1000);
    expect(t.requests[0]?.prompt).not.toContain("API regression");
    const next = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_get_context", {}, { ...t.agent, threadId: t.threads.at(-1)!.id }) as string);
    expect(next.requiredChecks).toContain("API regression");
    expect(next.task.decisions).toContain("Keep the existing API");
    expect(t.requests[0]?.prompt).toContain('"previousThreadId":"root"');
  });

  it("requires evidence even when the assigned owner emits a completion marker", async () => {
    const t = await setup();
    await t.idle();
    expect(t.stage()).toBe("tdd");
    expect(t.requests).toHaveLength(0);
  });

  it("rejects a receipt for old files", async () => {
    const t = await setup(); const evidence = await t.receipt();
    t.snapshot.files.set("src/file.ts", { content: "changed" });
    await expect(t.submit(evidence)).rejects.toThrow(/stale/i);
    expect(t.stage()).toBe("tdd");
  });

  it("does not reuse a recorded receipt after files change", async () => {
    const t = await setup(); await t.submit(await t.receipt());
    t.snapshot.files.set("src/file.ts", { content: "changed" });
    await t.idle();
    expect(t.stage()).toBe("tdd"); expect(t.requests).toHaveLength(0);
  });

  it("does not reuse a receipt after the task revision changes", async () => {
    const t = await setup(); const evidence = await t.receipt(); await t.submit(evidence);
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, scope: ["src/other.ts"] }, t.agent);
    expect((await t.context()).taskRevision).toBeGreaterThan(evidence.taskRevision);
    await t.idle();
    expect(t.stage()).toBe("tdd"); expect(t.requests).toHaveLength(0);
  });

  it("preserves the task revision when the saved request is unchanged", async () => {
    const t = await setup(); const before = await t.context();
    await t.harness.behavior.callAgentTool("treelanes_set_task", t.task, t.agent);
    expect((await t.context()).taskRevision).toBe(before.taskRevision);
  });

  it.each([{ checks: [] }, { checks: [{ name: "other", status: "passed", evidence: "passed" }] }, { checks: [{ name: "API regression", status: "skipped", evidence: "not available" }] }])(
    "rejects incomplete required check coverage: %j", async ({ checks }) => {
      const t = await setup();
      await expect(t.submit({ ...await t.receipt(), checks })).rejects.toThrow(/Required check/i);
      expect(t.stage()).toBe("tdd");
    },
  );

  it("rejects a passing check with no evidence", async () => {
    const t = await setup(); const receipt = await t.receipt(); receipt.checks[0]!.evidence = "";
    await expect(t.submit(receipt)).rejects.toThrow(/evidence/i);
  });

  it("allows an optional skipped check with a reason while required checks pass", async () => {
    const t = await setup(); const receipt = await t.receipt();
    await t.submit({ ...receipt, checks: [...receipt.checks, { name: "Optional browser check", status: "skipped", evidence: "This change has no UI." }] });
    await t.idle(); expect(t.stage()).toBe("quality");
  });

  it("rejects completion from another thread in the same worktree", async () => {
    const t = await setup(); const other = { ...t.root, id: "other", parentThreadId: t.root.id }; t.threads.push(other);
    await expect(t.harness.behavior.callAgentTool("treelanes_complete_stage", await t.receipt(), { ...t.agent, threadId: other.id })).rejects.toThrow(/assigned stage worker/i);
    await t.idle(other); expect(t.stage()).toBe("tdd");
  });

  it("recovers accepted evidence when the idle event was lost", async () => {
    const t = await setup(); await t.submit(await t.receipt());
    await t.harness.behavior.runCli(["reconcile"]);
    expect(t.stage()).toBe("quality"); expect(t.requests).toHaveLength(1);
  });

  it("keeps paused work paused even with valid evidence", async () => {
    const t = await setup(); await t.submit(await t.receipt());
    await t.harness.behavior.runCli(["pause", "env"]);
    await t.idle(); await t.harness.behavior.runCli(["reconcile"]);
    expect(t.stage()).toBe("tdd"); expect(t.requests).toHaveLength(0);
  });
});

const quiet = { activeWorkflowCount: 0, activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0 };

async function appliedSetup(requiredChecks = ["API regression"], firstChecks = ["API regression"]) {
  const t = await setup(false);
  await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, deliveryTarget: "pr", requiredChecks } }, t.agent);
  const plannerThread = t.threads[1]!;
  const planner = { ...t.agent, threadId: plannerThread.id };
  const steps = ["tdd", "quality", "simplify", "pr"].map((stage, index) => ({ id: stage, title: stage, stage,
    instructions: "Complete and check", checks: index === 0 ? firstChecks : ["API regression"],
    execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" } }));
  await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Full flow", steps } }, planner);
  const call = async (tool: string, input: unknown, threadId: string) =>
    JSON.parse(await t.harness.behavior.callAgentTool(tool, input, { ...t.agent, threadId }) as string);
  return { ...t, planner, plannerThread, call };
}

// Pauses the first queued-message read so a test can send requests during a running pass.
function holdFirstQueuedRead(harness: Awaited<ReturnType<typeof setup>>["harness"], firstResult: unknown[]) {
  let reached!: () => void; let release!: () => void;
  const atGate = new Promise<void>(resolve => { reached = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  let first = true;
  harness.sdk.stub("threads.queuedMessages.list", async () => {
    if (!first) return [];
    first = false; reached(); await gate;
    return firstResult;
  });
  return { atGate, release };
}

describe("board holds and gates", () => {
  it("starts setup in the active orchestrator's thread without waiting on its input", async () => {
    const t = await setup(false, { useInitiatingThread: true });
    t.root.status = "active";
    t.harness.sdk.stub("threads.queuedMessages.list", async () => [{ id: "orchestrator-input" }]);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    expect(t.sends).toEqual([expect.objectContaining({ threadId: t.root.id, mode: "steer" })]);
  });

  it("recovers the setup in its active orchestrator while a background command runs", async () => {
    const t = await appliedSetup();
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads.at(-1)!;
    t.plannerThread.status = "active";
    Object.assign(t.root, { activity: { ...quiet, activeBackgroundCommandCount: 1 } });
    await t.call("treelanes_recover", { reason: "Need a new plan", nextAction: "Inspect the parser and rerun the regression" }, worker.id);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.sends).toEqual([expect.objectContaining({ threadId: t.plannerThread.id, mode: "steer" })]);
  });

  it("waits for the original initiating thread when it is no longer the orchestrator", async () => {
    const t = await appliedSetup();
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    t.root.status = "active";
    await t.call("treelanes_recover", { reason: "Need a new plan", nextAction: "Inspect the parser and rerun the regression" }, t.threads.at(-1)!.id);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.sends).toEqual([]);
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health[0].error).toContain("root");
  });

  it("names a live thread instead of promising a retry that it holds", async () => {
    const t = await appliedSetup();
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    t.threads.at(-1)!.status = "error";
    t.root.status = "active";
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health[0].error).toContain("root");
    expect(health[0].error).not.toMatch(/retries the same thread/);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.retries).toEqual([]);
  });

  it("advances checked work when its worker has only a background command", async () => {
    const t = await appliedSetup();
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads.at(-1)!;
    Object.assign(worker, { activity: { ...quiet, activeBackgroundCommandCount: 1 } });
    await t.call("treelanes_complete_stage", await t.receipt(), worker.id);
    await t.idle(worker);
    expect(t.stage()).toBe("quality");
    expect(t.requests).toHaveLength(3);
  });

  it("keeps the next worker pending while another thread has a turn", async () => {
    const t = await appliedSetup();
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads.at(-1)!;
    await t.call("treelanes_complete_stage", await t.receipt(), worker.id);
    t.root.status = "active";
    await t.idle(worker);
    expect(t.requests).toHaveLength(2);
    t.root.status = "idle";
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.stage()).toBe("quality");
    expect(t.requests).toHaveLength(3);
  });

  it("starts the setup worker while another thread runs a background command", async () => {
    const t = await setup(false);
    t.threads.push(Object.assign({ ...t.root, id: "dev-server", title: "Dev server" }, { activity: { ...quiet, activeBackgroundCommandCount: 1 } }));
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: t.task }, t.agent);
    expect(t.requests).toHaveLength(1);
  });

  it.each(["the orchestrator's own turn", "a background command"])("dispatches the first step during %s", async holder => {
    const t = await appliedSetup();
    if (holder === "the orchestrator's own turn") t.plannerThread.status = "active";
    else Object.assign(t.root, { activity: { ...quiet, activeBackgroundCommandCount: 1 } });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
  });

  it("names the thread that holds the first step in health", async () => {
    const t = await appliedSetup();
    t.root.status = "active";
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(1);
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health).toEqual([expect.objectContaining({ status: "pending", error: "Waiting for thread root (Untitled thread) to finish its work." })]);
  });

  it("starts the next worker at once when the user moves the card while another thread has a turn", async () => {
    const t = await setup();
    t.root.status = "active";
    await t.harness.behavior.callRpc("moveCard", { environmentId: "env", stage: "quality" });
    expect(t.requests).toHaveLength(1);
  });

  it("starts a held board start when the holding thread goes idle", async () => {
    const t = await setup();
    const other = { ...t.root, id: "other", status: "active" as const };
    t.threads.push(other);
    await t.submit(await t.receipt());
    await t.idle();
    expect(t.stage()).toBe("quality");
    expect(t.requests).toEqual([]);
    other.status = "idle";
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: other, lastAssistantText: "Done" });
    expect(t.requests).toHaveLength(1);
  });

  it("saves the setup plan while the user's thread has a turn and dispatches after it", async () => {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, deliveryTarget: "pr" } }, t.agent);
    t.root.status = "active";
    const steps = ["tdd", "pr"].map(stage => ({ id: stage, title: stage, stage, instructions: "Complete and check", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" } }));
    const saved = JSON.parse(await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Short flow", steps } },
      { ...t.agent, threadId: t.threads[1]!.id }) as string);
    expect(saved.saved).toBe(true);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(1);
    t.root.status = "idle";
    await t.idle();
    expect(t.requests).toHaveLength(2);
  });

  it("keeps a forced resume to its own card when it queues behind a pass", async () => {
    const t = await setup();
    await t.harness.behavior.setSettings({ autoAdvanceImplementation: false });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const db = t.bb.storage.database();
    for (const [id, environmentId] of [["worker-a", "env"], ["worker-b", "env-b"]] as const) {
      t.threads.push({ ...t.root, id, environmentId, status: "error" });
    }
    db.prepare("UPDATE worktree_cards SET owner_thread_id = 'worker-a' WHERE environment_id = 'env'").run();
    db.prepare("INSERT INTO worktree_cards (environment_id, stage, note, updated_at, owner_thread_id) VALUES ('env-b', 'tdd', NULL, 100, 'worker-b')").run();
    const { atGate, release } = holdFirstQueuedRead(t.harness, []);
    const pass = t.harness.behavior.runSchedule("reconcile-worktrees");
    await atGate;
    const queued = [t.harness.behavior.runCli(["resume", "env-b"]), t.harness.behavior.runSchedule("reconcile-worktrees")];
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all([pass, ...queued]);
    expect(t.retries.map(retry => retry.threadId)).toEqual(["worker-b"]);
  });

  it("lets the user's own thread remove a task-wide check", async () => {
    const t = await setup();
    await t.harness.behavior.callAgentTool("treelanes_set_task", { ...t.task, requiredChecks: ["API regression", "Final gate"] }, t.agent);
    await t.harness.behavior.callAgentTool("treelanes_set_task", t.task, t.agent);
    expect((await t.context()).task.requiredChecks).toEqual(["API regression"]);
  });

  it("keeps health available when a queued-message read fails", async () => {
    const t = await appliedSetup();
    t.harness.sdk.stub("threads.queuedMessages.list", async () => { throw new Error("Thread store is unavailable"); });
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health).toEqual([expect.objectContaining({ status: "pending" })]);
  });

  it("names a waiting thread only while the start can still run", async () => {
    const t = await appliedSetup();
    t.root.status = "active";
    t.bb.storage.database().prepare("UPDATE worktree_stage_thread_launches SET status = 'blocked', last_error = 'Spawn rejected the model'").run();
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health).toEqual([expect.objectContaining({ status: "blocked", error: "Spawn rejected the model" })]);
  });

  it("runs a recovery request that arrives during a running pass", async () => {
    const t = await appliedSetup();
    const { atGate, release } = holdFirstQueuedRead(t.harness, [{ id: "queued-before-idle" }]);
    const pass = t.harness.behavior.runSchedule("reconcile-worktrees");
    await atGate;
    const idle = t.harness.behavior.emitThreadEvent("thread.idle", { thread: t.plannerThread, lastAssistantText: "Plan saved" });
    await new Promise(resolve => setTimeout(resolve, 0));
    release();
    await Promise.all([pass, idle]);
    expect(t.requests).toHaveLength(2);
  });

  it("gives the orchestrator its board tools after its setup is applied", async () => {
    const t = await appliedSetup();
    const configuration = await t.harness.behavior.resolveAgentConfiguration({
      thread: { id: t.plannerThread.id, title: t.plannerThread.title, parentThreadId: t.plannerThread.parentThreadId, sourceThreadId: null },
      project: { id: "project", kind: "standard", name: "Project", gitRemoteUrl: null },
      environment: { id: "env", name: "test", path: "/srv/worktree", workspaceProvisionType: "managed-worktree", branchName: "feat/test" },
      host: { id: "host", name: "Host" }, provider: { id: "codex", model: "small" }, origin: { kind: null, pluginId: null },
    });
    expect(configuration.tools.map(tool => tool.name)).toContain("treelanes_move_card");
    const moved = await t.harness.behavior.callAgentTool("treelanes_move_card", { stage: "review" }, t.planner).catch((error: Error) => error.message);
    expect(String(moved)).not.toMatch(/Setup workers/);
  });

  it("asks only the last implementation step for task-wide checks", async () => {
    const t = await appliedSetup(["API regression", "Final gate"], ["Repro fails"]);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const complete = async (stage: string, names: string[]) => {
      const worker = t.threads.at(-1)!;
      const ctx = await t.call("treelanes_get_context", {}, worker.id);
      expect(ctx.stage).toBe(stage);
      const required = ctx.requiredChecks;
      const result = await t.call("treelanes_complete_stage", { stage, stageUpdatedAt: ctx.stageUpdatedAt, taskRevision: ctx.taskRevision,
        workspaceDigest: ctx.workspaceDigest, checks: names.map(name => ({ name, status: "passed", evidence: `${name}: 1 test passed` })),
        decisionsResolved: true, openFindings: [], summary: `${stage} checked.` }, worker.id);
      expect(result.recorded).toBe(true);
      await t.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Checks complete" });
      return required;
    };
    expect(await complete("tdd", ["Repro fails"])).toEqual(["Repro fails"]);
    expect(await complete("quality", ["API regression"])).toEqual(["API regression"]);
    expect(await complete("simplify", ["API regression", "Final gate"])).toEqual(expect.arrayContaining(["API regression", "Final gate"]));
  });

  it("keeps a stage worker from removing a task-wide check", async () => {
    const t = await appliedSetup(["API regression", "Final gate"]);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const worker = t.threads.at(-1)!.id;
    const ctx = await t.call("treelanes_get_context", {}, worker);
    await expect(t.call("treelanes_set_task", { ...ctx.task, requiredChecks: ["API regression"] }, worker)).rejects.toThrow();
    expect((await t.call("treelanes_get_context", {}, worker)).task.requiredChecks).toEqual(["API regression", "Final gate"]);
  });

  it.each([
    { kind: "required", name: "API regression", keep: false },
    { kind: "optional", name: "Optional lint", keep: true },
  ])("names a failed $kind check when decisions are also unresolved", async ({ name, keep }) => {
    const t = await setup();
    const receipt = await t.receipt();
    await expect(t.submit({ ...receipt, decisionsResolved: false,
      checks: [...keep ? receipt.checks : [], { name, status: "failed", evidence: "Check failed" }] })).rejects.toThrow(new RegExp(name));
  });

  it("does not promise a retry for a failed worker when automatic retry is off", async () => {
    const t = await setup();
    await t.submit(await t.receipt());
    await t.idle();
    expect(t.stage()).toBe("quality");
    t.threads.at(-1)!.status = "error";
    await t.harness.behavior.setSettings({ autoAdvanceImplementation: false });
    const health = JSON.parse((await t.harness.behavior.runCli(["health", "project"])).stdout!);
    expect(health).toEqual([expect.objectContaining({ status: "worker-failed" })]);
    expect(health[0].error).not.toMatch(/retries the same thread/);
  });

  it("retries a failed PR Watch worker after a restart when Simplify to PR asks first", async () => {
    const t = await atPrWatch();
    await t.harness.behavior.setSettings({ simplifyToPrMode: "ask" });
    await t.harness.behavior.runSchedule("reconcile-worktrees"); // Settles the settings pass before the restart.
    const worker = t.threads.at(-1)!;
    worker.status = "error";
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    await next.harness.behavior.runService("workflow-recovery").done;
    expect(t.retries).toEqual([expect.objectContaining({ threadId: worker.id })]);
  });

  it("reads the open project threads once for a recovery pass and its worker start", async () => {
    const t = await appliedSetup();
    const before = t.harness.sdk.callsTo("threads.list").length;
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    expect(t.requests).toHaveLength(2);
    const lists = t.harness.sdk.callsTo("threads.list").slice(before).map(args => args[0] as { archived?: boolean });
    expect(lists.filter(args => args.archived)).toEqual([]);
    expect(lists.length).toBeLessThanOrEqual(2);
  });
});

describe("Setup Step titles", () => {
  type TitleRow = { threadId: string; original: string; generated: string };
  const stepTitles = { tdd: "Write the failing tests", quality: "Review the retry window", simplify: "Trim the retry code", pr: "Open the pull request" };
  let threadIds: () => string[] = () => [];
  const titles = async (harness: { behavior: { callRpc(method: string, input: unknown): Promise<unknown> } }) =>
    ((await harness.behavior.callRpc("listTitles", { threadIds: threadIds() })) as { rows: TitleRow[] }).rows
      .map(({ threadId, original, generated }) => ({ threadId, original, generated }))
      .sort((a, b) => a.threadId.localeCompare(b.threadId));
  async function launched() {
    const t = await setup(false);
    await t.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...t.task, deliveryTarget: "pr" } }, t.agent);
    const planner = { ...t.agent, threadId: t.threads[1]!.id };
    const steps = Object.entries(stepTitles).map(([stage, title]) => ({ id: stage, title, stage,
      instructions: "Complete and check", checks: ["API regression"],
      execution: { providerId: "codex", model: "small", reasoningLevel: "low", skills: [], reason: "Bounded work" } }));
    await t.harness.behavior.callAgentTool("treelanes_apply_setup", { setup: { summary: "Titled flow", steps } }, planner);
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    threadIds = () => [...t.threads.map(thread => thread.id), "other"];
    return t;
  }
  async function completeStep(t: Awaited<ReturnType<typeof setup>>, stage: string) {
    const worker = t.threads.at(-1)!;
    const ctx = await t.context();
    await t.harness.behavior.callAgentTool("treelanes_complete_stage", { ...await t.receipt(), stage,
      taskRevision: ctx.taskRevision, stageUpdatedAt: ctx.stageUpdatedAt }, { ...t.agent, threadId: worker.id });
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: worker, lastAssistantText: "Checks complete" });
  }

  it("gives each launched worker its Setup Step title as Display Title and keeps the run name", async () => {
    const t = await launched();
    const tdd = t.threads.at(-1)!;
    expect(tdd.title).toMatch(/^Workflow TDD \[env:tdd:\d+\]$/);
    expect(await titles(t.harness)).toEqual([{ threadId: tdd.id, original: tdd.title, generated: stepTitles.tdd }]);
    await completeStep(t, "tdd");
    const quality = t.threads.at(-1)!;
    expect(quality.id).not.toBe(tdd.id);
    expect(await titles(t.harness)).toEqual([
      { threadId: tdd.id, original: tdd.title, generated: stepTitles.tdd },
      { threadId: quality.id, original: quality.title, generated: stepTitles.quality },
    ]);
    expect(tdd.title).toMatch(/^Workflow TDD \[env:tdd:\d+\]$/);
    expect(t.harness.sdk.callsTo("threads.update")).toEqual([]);
    expect(t.harness.sdk.callsTo("threads.spawn").filter(([request]) => (request as { visibility?: string }).visibility === "hidden")).toEqual([]);
  });

  it("backfills missing titles for existing launches on start-up, once", async () => {
    const t = await launched();
    await completeStep(t, "tdd");
    const [tdd, quality] = t.threads.slice(-2);
    t.bb.storage.database().exec("DELETE FROM generated_titles");
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    const expected = [
      { threadId: tdd!.id, original: tdd!.title, generated: stepTitles.tdd },
      { threadId: quality!.id, original: quality!.title, generated: stepTitles.quality },
    ];
    expect(await titles(next.harness)).toEqual(expected);
    expect(next.harness.inspection.realtimeSignals.some(signal => signal.channel === "titles")).toBe(true);
    const stored = (host: typeof next) => host.bb.storage.database().prepare("SELECT * FROM generated_titles ORDER BY thread_id").all();
    const first = stored(next);
    const again = await next.harness.lifecycle.reload(plugin);
    disposals.push(() => again.harness.lifecycle.dispose());
    expect(await titles(again.harness)).toEqual(expected);
    expect(stored(again)).toEqual(first);
    expect(again.harness.inspection.realtimeSignals.filter(signal => signal.channel === "titles")).toEqual([]);
  });

  it("puts a step title in place of a model title, but keeps a model title where no step title exists", async () => {
    const t = await launched();
    const worker = t.threads.at(-1)!;
    const db = t.bb.storage.database();
    db.prepare("UPDATE generated_titles SET generated = 'Model title' WHERE thread_id = ?").run(worker.id);
    db.prepare("INSERT INTO generated_titles (thread_id, original, generated, updated_at) VALUES ('other', 'Workflow TDD [env:tdd:1]', 'Model only', 1)").run();
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    expect(await titles(next.harness)).toEqual([
      { threadId: "other", original: "Workflow TDD [env:tdd:1]", generated: "Model only" },
      { threadId: worker.id, original: worker.title, generated: stepTitles.tdd },
    ]);
  });

  it("gives no Display Title to a worker launched without a Setup Step", async () => {
    const t = await setup();
    threadIds = () => t.threads.map(thread => thread.id);
    await t.submit(await t.receipt());
    await t.idle();
    expect(t.stage()).toBe("quality");
    expect(t.requests).toHaveLength(1);
    expect(t.threads.at(-1)!.title).toMatch(/^Workflow Quality Loop \[env:quality:\d+\]$/);
    expect(await titles(t.harness)).toEqual([]);
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    expect(await titles(next.harness)).toEqual([]);
  });

  it("keeps a deleted worker's title gone after later launches and start-up", async () => {
    const t = await launched();
    const tdd = t.threads.at(-1)!;
    await t.harness.behavior.emitThreadEvent("thread.deleted", { thread: { id: tdd.id } } as never);
    expect(await titles(t.harness)).toEqual([]);
    await completeStep(t, "tdd");
    const quality = t.threads.at(-1)!;
    expect(await titles(t.harness)).toEqual([{ threadId: quality.id, original: quality.title, generated: stepTitles.quality }]);
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    expect(await titles(next.harness)).toEqual([{ threadId: quality.id, original: quality.title, generated: stepTitles.quality }]);
  });

  it("returns the title of each requested thread, however many title rows exist", async () => {
    const t = await launched();
    const worker = t.threads.at(-1)!;
    const db = t.bb.storage.database();
    db.prepare("UPDATE generated_titles SET updated_at = 0 WHERE thread_id = ?").run(worker.id);
    const insert = db.prepare("INSERT INTO generated_titles (thread_id, original, generated, updated_at) VALUES (?, 'Workflow TDD [env:tdd:1]', 'Newer title', ?)");
    for (let index = 0; index < 600; index++) insert.run(`newer-${index}`, Date.now() + index);
    expect(await titles(t.harness)).toEqual([{ threadId: worker.id, original: worker.title, generated: stepTitles.tdd }]);
    await expect(t.harness.behavior.callRpc("listTitles", { threadIds: Array.from({ length: 501 }, (_, index) => `id-${index}`) }))
      .rejects.toThrow("rpc input validation failed");
  });

  it("skips a launch whose saved task cannot be read and keeps the other titles", async () => {
    const t = await launched();
    await completeStep(t, "tdd");
    const [tdd, quality] = t.threads.slice(-2);
    const db = t.bb.storage.database();
    const result = db.prepare("SELECT task_revision FROM worktree_stage_results WHERE thread_id = ?").get(tdd!.id) as { task_revision: number };
    db.prepare("UPDATE worktree_task_versions SET context_json = '{broken' WHERE revision = ?").run(result.task_revision);
    db.exec("DELETE FROM generated_titles");
    const next = await t.harness.lifecycle.reload(plugin);
    disposals.push(() => next.harness.lifecycle.dispose());
    expect(await titles(next.harness)).toEqual([{ threadId: quality!.id, original: quality!.title, generated: stepTitles.quality }]);
  });
});

describe("swarm mode", () => {
  const member = (name: string) => ({ name, responsibility: "Try to break the change.", providerId: "claude-code", model: "small", reasoningLevel: "low" });
  const plan = (team: object[] = [], kind: "feature" | "bug-fix" = "feature") => ({ summary: "Swarm", steps: kindTemplate({ kind, mode: "swarm", deliveryTarget: "pr" }).map(({ skills, ...step }) =>
    ({ ...step, ...(step.id === "work" ? { team } : {}), execution: { providerId: "codex", model: "large", reasoningLevel: "high", skills, reason: "Fits." } })) });
  async function swarm(settings: Record<string, string | boolean> = {}, choices: object = {}) {
    const t = await setup(false, { useInitiatingThread: true, mode: "swarm", ...settings });
    t.root.providerId = "codex";
    const ids = [...plan().steps, ...plan([], "bug-fix").steps].flatMap(step => step.execution.skills);
    t.harness.inspection.sdk.stub("skills.list", async () => ({ skills: [...new Set(ids)].map(id => ({ id, name: id, filePath: `/skills/${id}/SKILL.md`,
      description: "Shipped", manageable: false, pluginId: "treelanes", provider: null, registrySkillId: null, scope: "plugin" })) }) as never);
    t.harness.inspection.sdk.stub("providers.list", async () => [{ id: "codex", displayName: "Codex", available: true }, { id: "claude-code", displayName: "Claude", available: true }] as never);
    await t.harness.behavior.callRpc("saveTaskMap", { choices });
    const call = (name: string, input: object, threadId = t.root.id) => t.harness.behavior.callAgentTool(name, input, { ...t.agent, threadId });
    return { ...t, call, apply: (setup: object) => call("treelanes_apply_setup", { setup }),
      deliver: async (task: object = {}, stage = "tdd") => JSON.parse(String(await call("treelanes_deliver", { stage, task: { ...t.task, kind: "feature", deliveryTarget: "pr", ...task } }))) as { requestId?: number; id?: number } };
  }
  const reviewer = { "swarm/reviewer-1": { providerId: "claude-code", model: "small" } };

  it("keeps Workflow as the mode of an install with no setting", async () => {
    const plain = await setup(false, { useInitiatingThread: true });
    await plain.harness.behavior.callAgentTool("treelanes_deliver", { stage: "tdd", task: { ...plain.task, kind: "feature" } }, plain.agent);
    expect((await plain.context()).task.mode).toBe("workflow");
  });

  it.each([
    { setting: "swarm", asked: undefined, mode: "swarm" }, { setting: "swarm", asked: "workflow", mode: "workflow" }, { setting: "workflow", asked: "swarm", mode: "swarm" },
  ])("with the setting $setting and the request $asked runs as $mode, also after the setting changes", async ({ setting, asked, mode }) => {
    const t = await swarm({ mode: setting }, { "swarm/work": { providerId: "codex", model: "large" } });
    const first = await t.deliver(asked ? { mode: asked } : {});
    await t.harness.behavior.setSettings({ mode: setting === "swarm" ? "workflow" : "swarm" });
    expect((await t.deliver(asked ? { mode: asked } : {})).id).toBe(first.requestId);
    expect(await t.context()).toMatchObject({ task: { mode }, stepChoices: mode === "swarm" ? { work: { providerId: "codex", model: "large" } } : {} });
  });

  it("starts the lead and each agent from Settings, and leaves out a harness that cannot run", async () => {
    const t = await swarm({}, { ...reviewer, "swarm/reviewer-2": { providerId: "signed-out" } });
    await t.deliver();
    expect(t.sends.length).toBe(1);
    await expect(t.apply(plan())).rejects.toThrow('Add a reviewer with {"providerId":"claude-code","model":"small"} to the team of step "work"');
    await t.apply(plan([member("reviewer")]));
    await t.idle();
    expect(t.requests.map(row => [row.providerId, row.model])).toEqual([["codex", "large"], ["claude-code", "small"]]);
  });

  it("starts two reviewers on one harness and shows the lead the models for workers", async () => {
    const row = { providerId: "claude-code", model: "small" };
    const workers = [{ providerId: "codex", model: "small" }, { providerId: "codex", model: "large", reasoningLevel: "high" }];
    const t = await swarm({}, { "swarm/reviewer-1": row, "swarm/reviewer-2": row, "swarm/worker-1": workers[0], "swarm/worker-2": workers[1] });
    await t.deliver();
    await expect(t.apply(plan([member("one")]))).rejects.toThrow("one Team Member for each reviewer row");
    await t.apply(plan([member("one"), member("two")]));
    await t.idle();
    expect(t.requests.map(request => request.providerId)).toEqual(["codex", "claude-code", "claude-code"]);
    expect((await t.context()).swarmWorkers).toEqual(workers);
  });

  it("does not need an agent whose harness cannot load its models", async () => {
    const t = await swarm({}, { "swarm/reviewer-1": { providerId: "claude-code" } });
    const models = await t.bb.sdk.providers.models({ providerId: "codex" });
    t.harness.inspection.sdk.stub("providers.models", async (input?: { providerId?: string }) => (input?.providerId === "claude-code" ? { ...models, models: [], modelLoadError: { message: "Sign in" } } : models) as never);
    expect(await t.harness.behavior.callRpc("getTaskMap", {})).toMatchObject({ problems: [{ slot: "swarm/reviewer-1" }] });
    await t.deliver();
    await t.apply(plan());
  });

  it("plans with every agent from Settings when the live catalog does not answer", async () => {
    const t = await swarm({}, reviewer);
    t.harness.inspection.sdk.stub("providers.list", async () => { throw new Error("HTTP 503"); });
    await t.deliver();
    expect(JSON.stringify(t.sends.at(-1))).toContain("claude-code");
    await expect(t.apply(plan())).rejects.toThrow("HTTP 503");
  });

  it("holds the work step to the stage checks of TDD, Quality and Simplify", async () => {
    const t = await swarm();
    await t.deliver({ stageChecks: { quality: ["Full suite passes"], simplify: ["Bundle under 1 MB"] } });
    await t.apply(plan());
    await t.idle();
    expect((await t.context()).requiredChecks).toEqual(expect.arrayContaining(["API regression", "Full suite passes", "Bundle under 1 MB"]));
  });

  it("starts no swarm past TDD: the setting gives a workflow and a request for one fails", async () => {
    const t = await swarm();
    await expect(t.deliver({ mode: "swarm" }, "quality")).rejects.toThrow("A swarm starts at TDD.");
    await t.deliver({}, "pr");
    expect((await t.context()).task.mode).toBe("workflow");
  });

  it("keeps the mode that the task had before delivery", async () => {
    const t = await swarm({ mode: "workflow", startInDesign: true });
    await t.call("treelanes_move_card", { stage: "design" });
    await t.call("treelanes_set_task", { ...t.task, kind: "feature", deliveryTarget: "pr", mode: "swarm" });
    await t.deliver({}, "design");
    expect((await t.context()).task.mode).toBe("swarm");
  });

  it("keeps kind and mode when an update leaves them out, and fixes the mode once a plan is saved", async () => {
    const t = await swarm();
    await t.deliver({ kind: "bug-fix" });
    await t.apply(plan([], "bug-fix"));
    await t.idle();
    const { kind: _kind, mode: _mode, ...rest } = (await t.context()).task;
    await t.call("treelanes_set_task", { ...rest, decisions: ["More"] }, t.threads[1]!.id);
    expect((await t.context()).task).toMatchObject({ kind: "bug-fix", mode: "swarm", decisions: ["More"] });
    await expect(t.call("treelanes_set_task", { ...rest, mode: "workflow" }, t.threads[1]!.id)).rejects.toThrow("The mode is fixed after the plan is saved.");
  });

  it("refuses extra steps in the first plan and asks for the agents from Settings in a manual one", async () => {
    const t = await swarm({}, reviewer);
    await t.deliver();
    const [work, pr] = plan([member("reviewer")]).steps;
    await expect(t.apply({ summary: "x", steps: [work, { ...work, id: "extra" }, pr] })).rejects.toThrow('Remove step "extra". A swarm task has only the steps work, pr');
    const manual = await swarm({}, reviewer);
    await manual.call("treelanes_move_card", { stage: "tdd" });
    await expect(manual.call("treelanes_set_task", { ...manual.task, kind: "feature", deliveryTarget: "pr", mode: "swarm", setup: plan() })).rejects.toThrow("Add a reviewer");
  });

  it("does not order the agents from Settings again in Plan Recovery", async () => {
    const t = await swarm({}, reviewer);
    await t.deliver();
    expect(JSON.stringify(t.sends.at(-1))).toContain("a team with one reviewer for each");
    await t.apply(plan([member("reviewer")]));
    await t.idle();
    const lead = t.threads[1]!;
    await t.call("treelanes_recover", { reason: "The approach failed", nextAction: "Use another approach in src/api.ts" }, lead.id);
    await t.harness.behavior.emitThreadEvent("thread.idle", { thread: lead, lastAssistantText: "x" });
    await t.harness.behavior.runSchedule("reconcile-worktrees");
    const prompt = JSON.stringify(t.sends.at(-1));
    expect(prompt).toContain("Keep the completed steps and the saved team");
    expect(prompt).not.toContain("a team with one reviewer for each");
  });
});
