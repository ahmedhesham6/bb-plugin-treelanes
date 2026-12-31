import type { BbPluginApi } from "@get-bb/plugin-sdk";
import type { TaskContext } from "./stage-evidence";
import type { SetupPlan } from "./setup-plan";
import { buildSetupPrompt, validateSetupProposal } from "./setup-request";
import { resolveStepExecution, stepExecutionSchema } from "./step-execution";
import { requireStepChoices, requireSwarmReviewers, stepChoices, type Choices } from "./task-map";
import { findDispatchHolder } from "./dispatch";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Thread = { id: string; projectId: string; environmentId?: string | null; providerId: string;
  title?: string | null; status: "active" | "idle" | "error" | "pending" | "starting" | "stopping"; hasPendingInteraction?: boolean;
  activity?: { activeWorkflowCount: number; activeBackgroundAgentCount: number; activeBackgroundCommandCount: number; activePlanModeCount: number };
};
export type AutomationContext = {
  environmentId: string; stage: string; stageUpdatedAt: number; taskRevision: number;
  task: TaskContext | null; activeStepId: string | null; paused: boolean;
};
export type SetupRequest = {
  id: number; environment_id: string; kind: "initial" | "recovery" | "reopen"; task_revision: number;
  stage_updated_at: number; status: string; thread_id: string | null; attempts: number;
  prepared_json: string | null; reason: string | null; updated_at: number;
  next_attempt_at: number; last_error: string | null;
};

export const setupAutomationMigration = `CREATE TABLE worktree_delivery_runs (
  environment_id TEXT PRIMARY KEY, initiator_thread_id TEXT NOT NULL, request_json TEXT NOT NULL,
  recovery_count INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
);
CREATE TABLE worktree_setup_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, environment_id TEXT NOT NULL, kind TEXT NOT NULL,
  task_revision INTEGER NOT NULL, stage_updated_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending', thread_id TEXT, attempts INTEGER NOT NULL DEFAULT 0,
  prepared_json TEXT, reason TEXT, updated_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0, last_error TEXT
);
CREATE INDEX worktree_setup_requests_env ON worktree_setup_requests(environment_id, id DESC);`;

export function createSetupAutomation(bb: BbPluginApi, db: Db, hooks: {
  context(environmentId: string): AutomationContext;
  useInitiatingThread(): Promise<boolean>;
  choices(): Choices;
  commit(request: SetupRequest, plan: SetupPlan): void;
  /** The reviewers that Settings puts in every swarm and that can run now. When the catalog cannot answer: all of them, or an error if strict. */
  swarmReviewers(environmentId: string, task: TaskContext, strict: boolean): Promise<Choices>;
  checkTeams(environmentId: string, projectId: string, plan: SetupPlan): Promise<void>;
  listThreads(projectId: string): Promise<Thread[]>;
  retryThread(threadId: string, environmentId: string, assignment: string, eligible: () => boolean, force?: boolean): Promise<void>;
  disposed(): boolean;
}) {
  const locks = new Map<string, Promise<void>>();
  const latest = (env: string) => db.prepare("SELECT * FROM worktree_setup_requests WHERE environment_id = ? ORDER BY id DESC LIMIT 1").get(env) as SetupRequest | undefined;
  const orchestrator = (env: string) => (db.prepare("SELECT thread_id FROM worktree_setup_requests WHERE environment_id = ? AND kind = 'initial' AND thread_id IS NOT NULL ORDER BY id DESC LIMIT 1").get(env) as { thread_id: string } | undefined)?.thread_id ?? (db.prepare("SELECT initiator_thread_id FROM worktree_delivery_runs WHERE environment_id = ?").get(env) as { initiator_thread_id: string } | undefined)?.initiator_thread_id ?? null;
  const readRun = (env: string) => db.prepare("SELECT * FROM worktree_delivery_runs WHERE environment_id = ?").get(env) as { initiator_thread_id: string; request_json: string; recovery_count: number } | undefined;
  const title = (job: SetupRequest) => `Workflow orchestrator [${job.environment_id}:${job.id}:${job.attempts}]`;
  const pending = (env: string) => { const job = latest(env); return Boolean(job && ["pending", "starting", "started", "blocked"].includes(job.status)); };
  // A thread is a setup worker only while its setup request is starting or started.
  const isPlanner = (id: string, threadTitle?: string | null) => Boolean(db.prepare("SELECT 1 FROM worktree_setup_requests r JOIN worktree_cards c ON c.environment_id = r.environment_id WHERE r.thread_id = ? AND r.status IN ('starting', 'started') AND c.stage != 'design'").get(id)) || Boolean((threadTitle?.startsWith("Workflow setup [") || threadTitle?.startsWith("Workflow orchestrator [")) && db.prepare("SELECT * FROM worktree_setup_requests WHERE status = 'starting'").all().some(row => title(row as SetupRequest) === threadTitle));
  const fresh = (job: SetupRequest) => {
    const state = hooks.context(job.environment_id);
    if (state.taskRevision !== job.task_revision || state.stageUpdatedAt !== job.stage_updated_at) throw new Error("Setup request is stale. The task or stage changed.");
    if (!state.task || state.paused || ["design", "review", "done", "tickets"].includes(state.stage)) throw new Error("Setup requires an unpaused implementation or PR task beyond Design.");
    return state;
  };
  function insert(env: string, kind: SetupRequest["kind"], reason: string | null) {
    const state = hooks.context(env);
    db.prepare("INSERT INTO worktree_setup_requests(environment_id, kind, task_revision, stage_updated_at, reason, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(env, kind, state.taskRevision, state.stageUpdatedAt, reason, Date.now());
    return latest(env)!;
  }
  function enqueue(env: string, initiatorThreadId: string, request: TaskContext) {
    const run = readRun(env);
    if (run) {
      if (run.request_json !== JSON.stringify(request)) throw new Error("This worktree already has an automatic delivery request that is not Done. If its pull request is merged but the worktree already left that branch, switch back to it and call treelanes_deliver again: the board marks the card Done only on that branch. If the new work belongs to this task, use treelanes_set_task in Design or treelanes_reopen in PR Watch. If it is a separate task, it needs its own worktree: offer the user a new worktree thread, and do not start it here.");
      return latest(env)!;
    }
    return db.transaction(() => {
      db.prepare("INSERT INTO worktree_delivery_runs(environment_id, initiator_thread_id, request_json, created_at) VALUES (?, ?, ?, ?)")
        .run(env, initiatorThreadId, JSON.stringify(request), Date.now());
      return insert(env, "initial", null);
    })();
  }
  /** Replaces the finished delivery of a Done card with the next one. */
  function restart(env: string, initiatorThreadId: string, request: TaskContext) {
    db.prepare("DELETE FROM worktree_setup_requests WHERE environment_id = ?").run(env);
    db.prepare("DELETE FROM worktree_delivery_runs WHERE environment_id = ?").run(env);
    return enqueue(env, initiatorThreadId, request);
  }
  function openDesignGate(env: string) {
    const job = latest(env);
    const state = hooks.context(env);
    if (!job || job.kind === "recovery" || job.status === "applied" || state.stage !== "tdd" || state.task?.setup) return;
    if (job.status === "pending") {
      db.prepare("UPDATE worktree_setup_requests SET stage_updated_at = ?, task_revision = ? WHERE id = ?")
        .run(state.stageUpdatedAt, state.taskRevision, job.id);
      return;
    }
    // A request that had a worker belongs to the stage before the return to Design. Plan again with a new one.
    db.transaction(() => {
      db.prepare("UPDATE worktree_setup_requests SET status = 'stale', last_error = 'Task returned to Design' WHERE id = ?").run(job.id);
      insert(env, job.kind, job.reason);
    })();
  }
  function refreshInitial(env: string) {
    const job = latest(env);
    if (!job || job.kind === "recovery" || job.status === "applied") return job;
    const state = hooks.context(env);
    // A task edit keeps the delivery request, but its planner needs a new assignment.
    // Stage changes and completed setup planning do not grant a new initial start.
    if (state.taskRevision === job.task_revision || state.stageUpdatedAt !== job.stage_updated_at ||
        !state.task || state.task.setup || state.activeStepId || state.paused ||
        ["design", "review", "done", "tickets"].includes(state.stage)) return job;
    return db.transaction(() => {
      db.prepare("UPDATE worktree_setup_requests SET status = 'stale', last_error = 'Task changed before setup was applied' WHERE id = ?").run(job.id);
      return insert(env, job.kind, job.reason);
    })();
  }
  function recover(env: string, reason: string) {
    if (hooks.context(env).stage === "design") throw new Error("Keep pending design decisions in Design; recovery cannot start implementation.");
    const run = readRun(env);
    if (!run) throw new Error("This task did not enable automatic delivery.");
    const job = refreshInitial(env);
    if (job && ["pending", "starting", "started", "blocked"].includes(job.status)) return job;
    if (run.recovery_count >= 2) throw new Error("Automatic plan recovery reached its limit of two changes.");
    const state = hooks.context(env);
    if (!state.task?.setup || !state.activeStepId || state.paused) throw new Error("No active unpaused setup can recover.");
    return db.transaction(() => {
      db.prepare("UPDATE worktree_delivery_runs SET recovery_count = recovery_count + 1 WHERE environment_id = ?").run(env);
      return insert(env, "recovery", reason.slice(0, 2000));
    })();
  }
  async function waiting(thread: Thread) {
    return thread.hasPendingInteraction || (await bb.sdk.threads.interactions.list({ threadId: thread.id })).length > 0 ||
      (await bb.sdk.threads.queuedMessages.list({ threadId: thread.id })).length > 0;
  }
  async function tickUnlocked(env: string, force = false, listed?: Thread[]) {
    if (hooks.disposed()) return;
    let job = refreshInitial(env);
    if (!job || ["applied", "stale"].includes(job.status) || (job.status === "blocked" && !job.thread_id)) return;
    const state = hooks.context(env);
    if (state.paused) return;
    if (state.stage === "design") {
      if (state.stageUpdatedAt !== job.stage_updated_at) db.prepare("UPDATE worktree_setup_requests SET status = 'stale', last_error = 'Task returned to Design' WHERE id = ?").run(job.id);
      return;
    }
    if (state.stageUpdatedAt !== job.stage_updated_at || state.taskRevision !== job.task_revision) {
      db.prepare("UPDATE worktree_setup_requests SET status = 'stale', last_error = 'Task or stage changed' WHERE id = ?").run(job.id); return;
    }
    const run = readRun(env)!;
    const source = await bb.sdk.threads.get({ threadId: run.initiator_thread_id });
    const threads = (listed ?? await hooks.listThreads(source.projectId)).filter(thread => thread.environmentId === env);
    if (job.status === "starting") {
      const orphan = threads.find(thread => job!.thread_id ? thread.id === job!.thread_id : (thread.title === title(job!) || thread.title === `Workflow setup [${job!.environment_id}:${job!.id}:${job!.attempts}]`));
      if (orphan) {
        db.prepare("UPDATE worktree_setup_requests SET status = 'started', thread_id = ?, last_error = NULL WHERE id = ?").run(orphan.id, job.id);
        job = latest(env)!;
      } else if (job.updated_at > Date.now() - 120_000) return;
      else {
        db.prepare("UPDATE worktree_setup_requests SET status = ?, last_error = 'Setup start lease expired' WHERE id = ?")
          .run(job.attempts >= 2 ? "blocked" : "pending", job.id);
        return;
      }
    }
    if (await findDispatchHolder(bb.sdk, threads, orchestrator(env))) return;
    if (job.thread_id && ["pending", "started", "blocked"].includes(job.status)) {
      // Older versions queued a replacement after a worker failed or went idle.
      // Retain that assignment and allow its worker to submit a corrected plan.
      const worker = await bb.sdk.threads.get({ threadId: job.thread_id }).catch(() => null);
      if (!worker || worker.deletedAt || worker.archivedAt || worker.environmentId !== env) {
        db.prepare("UPDATE worktree_setup_requests SET last_error = 'Assigned setup worker is unavailable; inspect it before replacement' WHERE id = ?").run(job.id);
        return;
      }
      db.prepare("UPDATE worktree_setup_requests SET status = 'started', last_error = NULL WHERE id = ?").run(job.id);
      if (worker.status === "error") {
        const id = job.id;
        await hooks.retryThread(worker.id, env, `setup:${id}`, () => {
          const current = latest(env);
          if (current?.id !== id || current.status !== "started" || current.thread_id !== worker.id) return false;
          try { fresh(current); return true; } catch { return false; }
        }, force);
      } else if (worker.status === "idle") {
        db.prepare("UPDATE worktree_setup_requests SET last_error = 'Setup worker is idle without a validated plan; continue in the same thread' WHERE id = ?").run(job.id);
      }
      return;
    }
    if (job.next_attempt_at > Date.now() || job.attempts >= 2) return;
    const coordinatorId = job.kind !== "initial" ? orchestrator(env) : null;
    const executionSource = coordinatorId ? await bb.sdk.threads.get({ threadId: coordinatorId }) : source;
    if (!executionSource || executionSource.archivedAt || executionSource.deletedAt || executionSource.environmentId !== env)
      throw new Error("The saved orchestrator is unavailable. Keep the task for inspection.");
    const execution = await bb.sdk.threads.defaultExecutionOptions({ threadId: executionSource.id });
    if (!execution?.model || !execution.reasoningLevel) throw new Error("The initiating thread must have explicit model and effort settings for setup planning.");
    const inheritedChoice = { providerId: executionSource.providerId, model: execution.model, reasoningLevel: execution.reasoningLevel,
      permissionMode: execution.permissionMode ?? "auto", ...(execution.serviceTier ? { serviceTier: execution.serviceTier } : {}) };
    const saved = job.kind === "initial" ? hooks.choices().orchestrator : undefined;
    const reuseSource = (await hooks.useInitiatingThread()) && (!saved?.providerId || saved.providerId === source.providerId);
    let selected = inheritedChoice;
    if (saved?.providerId) {
      const catalog = await bb.sdk.providers.models({ environmentId: env, providerId: saved.providerId });
      const model = saved.model ? catalog.models.find(model => model.model === saved.model)
        : (saved.providerId === source.providerId ? catalog.models.find(model => model.model === inheritedChoice.model) : undefined)
          ?? catalog.models.find(model => model.isDefault) ?? catalog.models[0];
      const resolved = await resolveStepExecution(bb.sdk, { environmentId: env, projectId: source.projectId }, stepExecutionSchema.parse({
        providerId: saved.providerId, model: saved.model ?? model?.model,
        reasoningLevel: saved.reasoningLevel ?? (saved.providerId === source.providerId && model?.model === inheritedChoice.model
          ? inheritedChoice.reasoningLevel : model?.defaultReasoningEffort),
        skills: [], reason: "Use the Settings orchestrator choice.",
      }));
      selected = { ...inheritedChoice, ...resolved };
    }
    const choice: typeof inheritedChoice = job.prepared_json ? JSON.parse(job.prepared_json) : {
      providerId: selected.providerId, model: selected.model, reasoningLevel: selected.reasoningLevel,
      permissionMode: inheritedChoice.permissionMode,
      ...(selected.providerId === inheritedChoice.providerId && inheritedChoice.serviceTier ? { serviceTier: inheritedChoice.serviceTier } : {}),
    };
    const context = fresh(job);
    const prompt = buildSetupPrompt({ environmentId: env, requestId: job.id, taskRevision: context.taskRevision,
      stage: context.stage, activeStepId: context.activeStepId, recoveryReason: job.reason, task: context.task!,
      stepChoices: stepChoices(context.task, hooks.choices()), 
      swarmReviewers: await hooks.swarmReviewers(env, context.task!, false) });
    fresh(job);
    if (hooks.disposed()) return;
    const claim = db.prepare("UPDATE worktree_setup_requests SET status = 'starting', attempts = attempts + 1, updated_at = ?, prepared_json = ? WHERE id = ? AND status = 'pending' AND attempts = ?")
      .run(Date.now(), JSON.stringify(choice), job.id, job.attempts);
    if (claim.changes !== 1) return;
    job = latest(env)!;
    try {
      const targetId = coordinatorId ?? (reuseSource ? source.id : null);
      let worker: { id: string };
      if (targetId) {
        const coordinator = await bb.sdk.threads.get({ threadId: targetId });
        if (!coordinator || coordinator.archivedAt || coordinator.deletedAt || coordinator.environmentId !== env) throw new Error("The saved orchestrator is unavailable. Keep the task for inspection.");
        db.prepare("UPDATE worktree_setup_requests SET thread_id = ? WHERE id = ?").run(targetId, job.id);
        await bb.sdk.threads.send({ threadId: targetId, mode: coordinator.status === "active" ? "steer" : "start", model: choice.model, reasoningLevel: choice.reasoningLevel, input: [{ type: "text", mentions: [], text: prompt }] });
        worker = coordinator;
      } else {
        worker = await bb.sdk.threads.spawn({ ...choice, projectId: source.projectId, parentThreadId: source.id,
          environment: { type: "reuse", environmentId: env }, visibility: "visible", title: title(job), prompt });
      }
      // A fast worker can apply its plan before the spawn response arrives.
      db.prepare("UPDATE worktree_setup_requests SET thread_id = ?, status = CASE WHEN status = 'starting' THEN 'started' ELSE status END WHERE id = ?")
        .run(worker.id, job.id);
    } catch (error) {
      if (!hooks.disposed()) db.prepare("UPDATE worktree_setup_requests SET last_error = ? WHERE id = ?")
        .run(String(error).slice(0, 1000), job.id);
      // Leave the starting claim intact until orphan lookup settles the uncertain spawn.
    }
  }
  async function tick(env: string, force = false, listed?: Thread[]) {
    if (locks.has(env)) return locks.get(env);
    const promise = tickUnlocked(env, force, listed); locks.set(env, promise);
    try { await promise; }
    catch (error) {
      if (!hooks.disposed()) {
        const job = latest(env);
        if (job?.status === "pending" && !hooks.context(env).paused) db.prepare("UPDATE worktree_setup_requests SET attempts = attempts + 1, status = ?, next_attempt_at = ?, last_error = ? WHERE id = ?")
          .run(job.attempts >= 1 ? "blocked" : "pending", Date.now() + 30_000, String(error).slice(0, 1000), job.id);
      }
      throw error;
    } finally { locks.delete(env); }
  }
  async function apply(threadId: string, plan: SetupPlan) {
    const thread = await bb.sdk.threads.get({ threadId });
    const job = thread.environmentId ? latest(thread.environmentId) : undefined;
    if (!job || !["starting", "started"].includes(job.status) || (job.thread_id !== threadId && !(job.status === "starting" && thread.title === title(job)))) {
      throw new Error("Only the assigned setup worker can submit this plan.");
    }
    const context = fresh(job);
    if (await waiting(thread)) throw new Error("Resolve pending input before applying a setup.");
    // Saving a plan never waits for other threads; dispatch waits for them instead.
    validateSetupProposal(context.task!, plan, context.stage, context.activeStepId, job.kind === "recovery");
    const active = job.kind === "recovery" ? plan.steps.findIndex(step => step.id === context.activeStepId) : 0;
    requireStepChoices(context.task, plan.steps.slice(Math.max(0, active)), hooks.choices());
    if (job.kind !== "recovery") requireSwarmReviewers(plan.steps, await hooks.swarmReviewers(job.environment_id, context.task!, true));
    await Promise.all(plan.steps.map(step => resolveStepExecution(bb.sdk, { environmentId: job.environment_id, projectId: thread.projectId }, step.execution)));
    await hooks.checkTeams(job.environment_id, thread.projectId, plan);
    fresh(job);
    if (hooks.disposed()) throw new Error("Plugin reloaded before setup submission.");
    return db.transaction(() => {
      if (latest(job.environment_id)?.status === "applied") throw new Error("This setup was already applied.");
      hooks.commit(job, plan);
      db.prepare("UPDATE worktree_setup_requests SET status = 'applied', thread_id = ?, last_error = NULL WHERE id = ?").run(threadId, job.id);
      return { saved: true, taskRevision: hooks.context(job.environment_id).taskRevision, dispatch: "Dispatch starts when the setup worker's turn ends." };
    })();
  }
  async function tickAll(force = false, listed?: Thread[]) {
    const rows = db.prepare("SELECT environment_id FROM worktree_delivery_runs").all() as { environment_id: string }[];
    await Promise.all(rows.filter(row => !listed || listed.some(thread => thread.environmentId === row.environment_id))
      .map(async row => { try { await tick(row.environment_id, force, listed); } catch (error) { if (!hooks.disposed()) bb.log.error(`Setup recovery for ${row.environment_id}: ${String(error)}`); } }));
  }
  return { enqueue, restart, reopen: (env: string, reason: string) => insert(env, "reopen", reason), openDesignGate, recover, apply, tick, tickAll, pending, isPlanner, latest, orchestrator, requestedTarget: (env: string) => { const run = readRun(env); return run ? (JSON.parse(run.request_json) as TaskContext).deliveryTarget : undefined; }, enabled: (env: string) => Boolean(readRun(env)),
    exhausted: (env: string) => (readRun(env)?.recovery_count ?? 0) >= 2 };
}
