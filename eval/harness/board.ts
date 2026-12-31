import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { createFakePluginHost, makeThreadResponse } from "@get-bb/plugin-sdk/testing";
import { must as mustRun, type Exec } from "./claude";
import { gitPlugin } from "./git";

export const PROJECT = "proj_eval";
export const ENV = "env_eval";
export type Thread = ReturnType<typeof makeThreadResponse> & Record<string, unknown> & { id: string; status: string };
export type ToolCall = { name: string; args: unknown; ok: boolean; result: string };
type PullRequest = { state: string; headRefName: string; number: number; url: string; title: string };

/** Frontmatter `name` and `description` of one SKILL.md. */
export function skillMeta(file: string) {
  const front = readFileSync(file, "utf8").split(/^---\s*$/m)[1] ?? "";
  const field = (key: string) => (front.match(new RegExp(`^${key}:\\s*(.*)$`, "m"))?.[1] ?? "").replace(/^["']|["']$/g, "");
  return { name: field("name"), description: field("description") };
}

const MODELS: Record<string, string[]> = {
  "claude-code": ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
  codex: ["gpt-6.1-sol", "gpt-6.1-astra"],
};

/**
 * Loads the real plugin from `variantDir` in bb's fake plugin host, on a real Git worktree.
 * `exec` runs a command in that worktree; `sandboxPath` is its path as the agent sees it.
 */
export async function createBoard(options: {
  variantDir: string; exec: Exec; sandboxPath: string; skillsPath: string;
  pullRequest: () => PullRequest | null; settings?: Record<string, string | boolean>; worktree?: boolean;
}) {
  const { variantDir, exec } = options;
  const plugin = (await import(/* @vite-ignore */ pathToFileURL(join(variantDir, "server.ts")).href)).default;
  const { skillId } = await import(/* @vite-ignore */ pathToFileURL(join(variantDir, "task-kinds.ts")).href);
  const skillNames = readdirSync(join(variantDir, "skills"), { withFileTypes: true })
    .filter(entry => entry.isDirectory() && existsSync(join(variantDir, "skills", entry.name, "SKILL.md"))).map(entry => entry.name).sort();
  const skills = skillNames.map(name => ({ id: skillId(name) as string, ...skillMeta(join(variantDir, "skills", name, "SKILL.md")), name,
    filePath: `${options.skillsPath}/${name}/SKILL.md`, manageable: false, pluginId: "treelanes", provider: null, registrySkillId: null, scope: "plugin" }));
  const git = gitPlugin(exec);
  const branch = () => (git.workspaceStatus().workspace.branch.currentBranch ?? "HEAD");
  const threads: Thread[] = [];
  const spawns: Array<Record<string, unknown> & { prompt: string; threadId: string }> = [];
  const sends: Array<{ threadId: string; text: string }> = [];
  const calls: ToolCall[] = [];
  const pendingInteractions: Record<string, unknown[]> = {};
  const isWorktree = options.worktree !== false;
  const addThread = (values: Record<string, unknown> & { id: string }) => {
    const thread = { ...makeThreadResponse({ projectId: PROJECT, parentThreadId: null, status: "idle", providerId: "claude-code", ...values } as never),
      environmentId: ENV, environmentName: "worktree", environmentBranchName: branch(),
      environmentWorkspaceDisplayKind: isWorktree ? "managed-worktree" : "other",
      activity: { activeWorkflowCount: 0, activeBackgroundAgentCount: 0, activeBackgroundCommandCount: 0, activePlanModeCount: 0 }, ...values } as unknown as Thread;
    threads.push(thread);
    return thread;
  };
  const byId = (id: string) => {
    const thread = threads.find(item => item.id === id);
    if (!thread) throw new Error(`HTTP 404: Thread not found: ${id}`);
    return thread;
  };
  const prRow = () => {
    const pr = options.pullRequest();
    return pr ? { outcome: "available", pullRequest: { ...pr, state: pr.state.toLowerCase(), headRefName: pr.headRefName } } : { outcome: "absent" };
  };
  const { bb, harness } = createFakePluginHost({
    pluginId: "treelanes", agentSkillIds: skillNames, settings: { ...options.settings },
    sdk: {
      providers: {
        list: async () => Object.keys(MODELS).map(id => ({ id, displayName: id, available: true })),
        models: async ({ providerId }: { providerId?: string }) => ({ modelLoadError: null, permissionCeiling: "full", selectedOnlyModels: [],
          providers: Object.keys(MODELS).map(id => ({ id, available: true })),
          models: (MODELS[providerId ?? "claude-code"] ?? []).map((model, index) => ({ id: model, model, displayName: model, description: "", isDefault: index === 0,
            defaultReasoningEffort: "high", supportedReasoningEfforts: ["low", "medium", "high", "xhigh"].map(reasoningEffort => ({ reasoningEffort, description: "" })) })) }),
      },
      skills: { list: async () => ({ skills }) },
      projects: { list: async () => [{ id: PROJECT, name: "orders" }] },
      environments: { get: async () => ({ id: ENV, name: "worktree", projectId: PROJECT, hostId: "host_eval", path: options.sandboxPath, managed: isWorktree,
        isGitRepo: true, isWorktree, workspaceProvisionType: isWorktree ? "managed-worktree" : "unmanaged", branchName: branch(), baseBranch: "main",
        mergeBaseBranch: "main", defaultBranch: "main", status: "ready", createdAt: 1, updatedAt: 1 }) },
      files: { read: async ({ path }: { path: string }) => {
        const bytes = mustRun(exec)("cat", "--", path);
        return { path, content: bytes.toString("base64"), contentEncoding: "base64", sha256: createHash("sha256").update(bytes).digest("hex"), sizeBytes: bytes.length };
      } },
      threads: {
        get: async ({ threadId }: { threadId: string }) => byId(threadId),
        list: async () => threads,
        update: async ({ threadId, ...rest }: { threadId: string }) => Object.assign(byId(threadId), rest),
        output: async () => ({ output: null }),
        promptHistory: async () => ({ entries: [] }),
        delete: async () => ({ ok: true }),
        wait: async () => ({ ok: true }),
        retry: async () => ({ ok: true, delivery: "sent", attempt: 1, turnRequestId: "retry" }),
        events: { list: async () => [] },
        interactions: { list: async ({ threadId }: { threadId: string }) => pendingInteractions[threadId] ?? [] },
        queuedMessages: { list: async () => [] },
        defaultExecutionOptions: async () => ({ model: "claude-opus-5-6", reasoningLevel: "high", permissionMode: "full", source: "client/turn/start" }),
        send: async ({ threadId, input }: { threadId: string; input: Array<{ text?: string }> }) => {
          sends.push({ threadId, text: input.map(part => part.text ?? "").join("\n") });
          return { ok: true };
        },
        spawn: async (request: Record<string, unknown> & { prompt: string }) => {
          const thread = addThread({ id: `thr_worker${spawns.length + 1}`, title: request.title ?? "worker", parentThreadId: request.parentThreadId ?? null,
            providerId: request.providerId ?? "claude-code", visibility: request.visibility ?? "visible", originPluginId: "treelanes" });
          spawns.push({ ...request, threadId: thread.id });
          return thread;
        },
      },
      plugins: { callRpc: async ({ pluginId, method, input, outputSchema }: { pluginId: string; method: string; input: never; outputSchema: { parse(value: unknown): unknown } }) => {
        if (pluginId === "bb--github-pr-status") return outputSchema.parse(Object.fromEntries((input as { keys: string[] }).keys.map(key => [key, prRow()])));
        const read = git[method as keyof typeof git] as ((value: never) => unknown) | undefined;
        if (!read) throw new Error(`Unexpected RPC ${pluginId}.${method}`);
        return outputSchema.parse(read(input));
      } },
    } as never,
  });
  await plugin(bb);

  const agentConfig = async (threadId: string) => {
    const thread = byId(threadId);
    const config = await harness.behavior.resolveAgentConfiguration({ thread, project: { id: PROJECT, name: "orders" }, environment: { id: ENV }, pluginMetadata: {} } as never);
    return config as unknown as { tools: Array<Record<string, never>>; skills: string[]; instructions: string | null };
  };
  /** Calls a tool as a bb thread does, with bb's error wording. */
  async function callTool(name: string, args: unknown, threadId: string): Promise<ToolCall> {
    const call: ToolCall = { name, args, ok: true, result: "" };
    try { call.result = String(await harness.behavior.callAgentTool(name, args, { threadId, projectId: PROJECT })); }
    catch (error) {
      call.ok = false;
      const issues = error instanceof z.ZodError ? error.issues : (error as { issues?: z.core.$ZodIssue[] }).issues;
      call.result = issues ? `Invalid arguments for tool "${name}": ${issues.map(issue => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`
        : `Tool "${name}" failed: ${error instanceof Error ? error.message : String(error)}`;
    }
    calls.push(call);
    return call;
  }
  async function must(name: string, args: unknown, threadId: string) {
    const call = await callTool(name, args, threadId);
    if (!call.ok) throw new Error(`Case setup: ${call.result}`);
    try { return JSON.parse(call.result) as Record<string, never>; } catch { return call.result as never; }
  }
  const context = async (threadId: string) => (await must("treelanes_get_context", {}, threadId)) as never as {
    stage: string; stageUpdatedAt: number; taskRevision: number; workspaceDigest: string; requiredChecks: string[];
    ownerThreadId: string | null; activeStep: { id: string } | null; task: Record<string, unknown> | null };

  type Step = { id: string; title: string; stage: string; instructions: string; checks: string[]; skills?: string[]; team?: { name: string; responsibility: string }[] };
  /** Drives the real board from delivery to the named Setup Step. Returns the worker thread and the prompt the board sent to it. */
  async function toStep(stepId: string, task: Record<string, unknown>, steps?: Step[], evidence: Record<string, string> = {}) {
    const { kindTemplate } = await import(/* @vite-ignore */ pathToFileURL(join(variantDir, "task-kinds.ts")).href);
    const root = threads[0] ?? addThread({ id: "thr_user1", title: "Task" });
    await must("treelanes_deliver", { stage: "design", task }, root.id);
    await must("treelanes_start", {}, root.id);
    await harness.behavior.runSchedule("reconcile-worktrees");
    const plan = (steps ?? kindTemplate(task)) as Step[];
    const planner = threads.find(thread => String(thread.title).startsWith("Workflow orchestrator")) ?? root;
    await must("treelanes_apply_setup", { setup: { summary: "Template steps for the task.", steps: plan.map(({ skills: stepSkills, ...step }) => ({ ...step,
      execution: { providerId: "claude-code", model: "claude-opus-5-6", reasoningLevel: "high", skills: stepSkills ?? [], reason: "Fits the step." } })) } }, planner.id);
    await harness.behavior.emitThreadEvent("thread.idle", { thread: planner, lastAssistantText: "Plan saved." } as never);
    await harness.behavior.runSchedule("reconcile-worktrees");
    for (const step of plan) {
      const spawn = spawns.findLast(row => String(row.title).startsWith("Workflow "))!; // Team Members start after the step's worker.
      if (step.id === stepId) { calls.length = 0; byId(spawn.threadId).status = "active"; return { threadId: spawn.threadId, prompt: spawn.prompt }; }
      const now = await context(spawn.threadId);
      await must("treelanes_complete_stage", { stage: now.stage, stageUpdatedAt: now.stageUpdatedAt, taskRevision: now.taskRevision, workspaceDigest: now.workspaceDigest,
        checks: now.requiredChecks.map(name => ({ name, status: "passed", evidence: evidence[name] ?? evidence[step.id] ?? "Checked in the step's thread; the command and its output are there." })),
        decisionsResolved: true, openFindings: [], summary: `${step.title}: complete.` }, spawn.threadId);
      await harness.behavior.emitThreadEvent("thread.idle", { thread: byId(spawn.threadId), lastAssistantText: "Step complete." } as never);
      await harness.behavior.runSchedule("reconcile-worktrees");
    }
    throw new Error(`Case setup: no step ${stepId}`);
  }

  return { harness, bb, threads, addThread, byId, spawns, sends, calls, skills, skillNames, pendingInteractions, agentConfig, callTool, must, context, toStep,
    stage: () => (bb.storage.database().prepare("SELECT stage FROM worktree_cards WHERE environment_id = ?").get(ENV) as { stage: string } | undefined)?.stage ?? null,
    results: () => (bb.storage.database().prepare("SELECT evidence_json FROM worktree_stage_results").all() as { evidence_json: string }[]).map(row => JSON.parse(row.evidence_json)),
    blocked: () => (bb.storage.database().prepare("SELECT reason, evidence_json FROM worktree_blocked_attempts").all() as { reason: string; evidence_json: string }[]),
    dispose: () => harness.lifecycle.dispose() };
}
export type Board = Awaited<ReturnType<typeof createBoard>>;
export const repoRoot = resolve(import.meta.dirname, "../..");
