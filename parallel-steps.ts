import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { holdsDispatch, isGone } from "./dispatch";
import { parallelGroup, type SetupPlan, type SetupStep } from "./setup-plan";
import { captureWorkspace, completionEvidenceSchema, type CompletionEvidence, type TaskContext } from "./stage-evidence";
import type { createStageContinuation } from "./stage-continuation";
import type { createTddRepair } from "./tdd-repair";
import type { createThreadRetry } from "./thread-retry";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Thread = { id: string; title?: string | null; environmentId?: string | null; activity?: { activeBackgroundCommandCount: number } };

/**
 * One row for each step of a Parallel Group after the first: its launch claim,
 * then its Completion Receipt, or its Blocked Attempt when blocked_reason is set.
 * The first step keeps the card's own launch, owner, receipt and blocker rows.
 */
export const parallelStepsMigration = `CREATE TABLE worktree_parallel_steps (
  environment_id TEXT NOT NULL, stage_updated_at INTEGER NOT NULL, step_id TEXT NOT NULL, stage TEXT NOT NULL,
  status TEXT NOT NULL, thread_id TEXT, execution_json TEXT, attempt_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL, next_attempt_at INTEGER NOT NULL DEFAULT 0, last_error TEXT,
  task_revision INTEGER, evidence_json TEXT, blocked_reason TEXT, recorded_at INTEGER,
  PRIMARY KEY(environment_id, stage_updated_at, step_id)
);`;
type Row = {
  step_id: string; stage: string; status: "starting" | "started" | "failed" | "blocked"; thread_id: string | null;
  execution_json: string | null; attempt_count: number; updated_at: number; next_attempt_at: number; last_error: string | null;
  task_revision: number | null; evidence_json: string | null; blocked_reason: string | null; recorded_at: number | null;
};
type Card = {
  stage: string; updatedAt: number; ownerThreadId: string | null; activeStepId: string | null; revision: number; task: TaskContext | null;
  /** The first step runs: the board started its worker, or its owner already reported a result. */
  ownerRuns: boolean;
  ownerReceipt: { taskRevision: number; evidence: CompletionEvidence } | null;
};
export type ParallelLaunch = { step: SetupStep; taskRevision: number; title: string; execution: string | null; saveExecution(json: string): void };

const hasReceipt = (row: Row | undefined): row is Row & { task_revision: number; evidence_json: string } =>
  Boolean(row?.evidence_json && row.task_revision !== null && !row.blocked_reason);

const START_LEASE_MS = 120_000;
const MAX_ATTEMPTS = 3;
// Workers that keep changing files after each other's receipts must stop at some point.
/** How often the board wakes the worker of one step visit for the same reason. */
export const MAX_WAKES = 10;

export function createParallelSteps(bb: BbPluginApi, db: Db, hooks: {
  card(environmentId: string): Card | null;
  /** False while the card is paused or its setup is being planned. */
  ready(environmentId: string): boolean;
  disposed(): boolean;
  title(environmentId: string, stage: string, revision: number, stepId: string): string;
  listThreads(environmentId: string, archived: boolean): Promise<Thread[]>;
  /** Fails when the card left this stage version or task revision, or paused. */
  spawn(environmentId: string, card: Card, launch: ParallelLaunch, open: Thread[]): Promise<{ id: string }>;
  waitingForUser(card: Card, stepId: string, evidence: CompletionEvidence): boolean;
  ownerProblem(environmentId: string, card: Card, message: string | null): void;
  asksOrchestrator(card: Card): boolean;
  /** Tells the board which threads run the steps after the first. */
  joined(environmentId: string, workers: { name: string; responsibility: string; threadId: string }[]): Promise<void>;
  retry: ReturnType<typeof createThreadRetry>;
  continuation: ReturnType<typeof createStageContinuation>;
  repair: ReturnType<typeof createTddRepair>;
}) {
  const inFlight = new Set<string>();
  const readRows = db.prepare("SELECT * FROM worktree_parallel_steps WHERE environment_id = ? AND stage_updated_at = ?");
  const update = (environmentId: string, revision: number, stepId: string, values: Partial<Row>) => {
    const names = Object.keys(values);
    return db.prepare(`UPDATE worktree_parallel_steps SET ${names.map(name => `${name} = ?`).join(", ")} WHERE environment_id = ? AND stage_updated_at = ? AND step_id = ?`)
      .run(...Object.values(values), environmentId, revision, stepId);
  };

  /** The card's current Parallel Group, or null when its active step runs alone. */
  function group(environmentId: string) {
    const card = hooks.card(environmentId);
    const steps = card ? parallelGroup(card.task?.setup, card.activeStepId) : [];
    if (!card || steps.length < 2) return null;
    const rows = readRows.all(environmentId, card.updatedAt) as Row[];
    return { card, first: steps[0]!, members: steps.slice(1).map(step => ({ step, row: rows.find(row => row.step_id === step.id) })) };
  }
  const memberOf = (environmentId: string, threadId: string) =>
    group(environmentId)?.members.find(member => member.row?.thread_id === threadId) ?? null;

  /** Threads that run the group. They never hold each other's start, retry or continuation. */
  function workers(environmentId: string): ReadonlySet<string> {
    const current = group(environmentId);
    return new Set(current ? [current.card.ownerThreadId, ...current.members.map(member => member.row?.thread_id)].filter(id => typeof id === "string") : []);
  }

  const join = (environmentId: string) => hooks.joined(environmentId, (group(environmentId)?.members ?? []).flatMap(({ step, row }) =>
    row?.thread_id ? [{ name: step.id, responsibility: `Runs its own step beside the lead: ${step.title}`, threadId: row.thread_id }] : []));
  async function started(environmentId: string, card: Card, stepId: string, threadId: string) {
    update(environmentId, card.updatedAt, stepId, { status: "started", thread_id: threadId, last_error: null });
    await join(environmentId);
  }

  /** The step this thread runs. A worker can read context before its spawn response arrives. */
  async function claim(environmentId: string, threadId: string) {
    const known = memberOf(environmentId, threadId);
    const current = known ? null : group(environmentId);
    const open = current?.members.filter(member => member.row && !member.row.thread_id);
    if (!current || !open?.length) return known;
    const thread = await bb.sdk.threads.get({ threadId });
    const mine = open.find(member => hooks.title(environmentId, current.card.stage, current.card.updatedAt, member.step.id) === thread.title);
    if (!mine) return null;
    await started(environmentId, current.card, mine.step.id, threadId);
    return memberOf(environmentId, threadId);
  }

  /** Attaches workers whose spawn response was lost, also while they run. */
  async function adopt(environmentId: string, threads: Thread[]) {
    const current = group(environmentId);
    for (const { step, row } of current?.members ?? []) {
      if (!row || row.thread_id || inFlight.has(`${environmentId}:${current!.card.updatedAt}:${step.id}`)) continue;
      const title = hooks.title(environmentId, current!.card.stage, current!.card.updatedAt, step.id);
      const orphan = threads.find(thread => thread.environmentId === environmentId && thread.title === title);
      if (orphan) await started(environmentId, current!.card, step.id, orphan.id);
    }
    await join(environmentId);
  }

  async function launch(environmentId: string, card: Card, step: SetupStep, explicit: boolean, open: Thread[]) {
    const key = `${environmentId}:${card.updatedAt}:${step.id}`;
    if (inFlight.has(key)) return;
    inFlight.add(key);
    try {
      const title = hooks.title(environmentId, card.stage, card.updatedAt, step.id);
      const mine = (thread: Thread) => thread.environmentId === environmentId && thread.title === title;
      const read = () => (readRows.all(environmentId, card.updatedAt) as Row[]).find(row => row.step_id === step.id);
      let row = read();
      if (row?.status === "started") return;
      if (row?.status === "starting") {
        if (row.updated_at > Date.now() - START_LEASE_MS) return;
        update(environmentId, card.updatedAt, step.id, { status: row.attempt_count >= MAX_ATTEMPTS ? "blocked" : "failed", next_attempt_at: 0,
          last_error: "Start lease expired; no matching worker exists" });
        row = read();
      }
      if (row?.status === "blocked" || (!explicit && row && row.next_attempt_at > Date.now())) return;
      const earlierAttempt = Boolean(row);
      db.prepare(`INSERT INTO worktree_parallel_steps (environment_id, stage_updated_at, step_id, stage, status, attempt_count, updated_at)
        VALUES (?, ?, ?, ?, 'starting', 1, ?) ON CONFLICT(environment_id, stage_updated_at, step_id) DO UPDATE SET
        status = 'starting', attempt_count = attempt_count + 1, updated_at = excluded.updated_at, last_error = NULL`)
        .run(environmentId, card.updatedAt, step.id, card.stage, Date.now());
      try {
        // Only an earlier attempt can leave an orphan worker, which may since be archived.
        const thread = (earlierAttempt ? open.find(mine) ?? (await hooks.listThreads(environmentId, true)).find(mine) : undefined) ??
          await hooks.spawn(environmentId, card, { step, taskRevision: card.revision, title, execution: row?.execution_json ?? null,
            saveExecution: json => update(environmentId, card.updatedAt, step.id, { execution_json: json }) }, open);
        if (!hooks.disposed()) await started(environmentId, card, step.id, thread.id);
      } catch (error) {
        if (hooks.disposed()) return;
        const message = (error instanceof Error ? error.message : String(error)).slice(0, 1000);
        // The worker can have claimed its row by title while the response was lost.
        if (read()?.status === "starting") update(environmentId, card.updatedAt, step.id, { last_error: message, updated_at: Date.now(),
          next_attempt_at: Date.now() + 30_000, status: (row?.attempt_count ?? 0) + 1 >= MAX_ATTEMPTS ? "blocked" : "failed" });
        bb.log.error(`Parallel step launch failed for ${environmentId}/${step.id}: ${message}`);
      }
    } finally { inFlight.delete(key); }
  }

  /** Starts each other step of the group whose first step runs. A failed start stays in health and never fails the caller. */
  async function start(environmentId: string, options: { explicit?: boolean; open?: Thread[] } = {}) {
    try {
      const current = group(environmentId);
      if (!current?.card.ownerRuns || !hooks.ready(environmentId) || hooks.disposed()) return;
      const missing = current.members.filter(member => member.row?.status !== "started");
      if (!missing.length) return;
      const open = options.open ?? await hooks.listThreads(environmentId, false);
      await Promise.all(missing.map(member => launch(environmentId, current.card, member.step, options.explicit ?? false, open)));
    } catch (error) {
      if (!hooks.disposed()) bb.log.error(`Parallel steps of ${environmentId} did not start: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  function assignment(environmentId: string, card: Card, stepId: string) {
    return `${environmentId}:${card.updatedAt}:${card.revision}:${stepId}`;
  }

  /** A saved failed result of this group worker for the current task, if it still stands. */
  function blockerOf(environmentId: string, stepId: string) {
    const current = group(environmentId);
    const member = current?.members.find(member => member.step.id === stepId);
    if (!current || !member?.row?.blocked_reason || !member.row.evidence_json || member.row.task_revision !== current.card.revision) return null;
    const evidence = completionEvidenceSchema.parse(JSON.parse(member.row.evidence_json));
    return { reason: member.row.blocked_reason, recordedAt: member.row.recorded_at!, evidence,
      waitingForUser: hooks.waitingForUser(current.card, stepId, evidence), stepId, title: member.step.title, threadId: member.row.thread_id! };
  }
  const blockers = (environmentId: string) =>
    (group(environmentId)?.members ?? []).flatMap(member => blockerOf(environmentId, member.step.id) ?? []);

  function record(environmentId: string, stepId: string, threadId: string, evidence: CompletionEvidence, blockedReason: string | null) {
    db.prepare(`UPDATE worktree_parallel_steps SET task_revision = ?, evidence_json = ?, blocked_reason = ?, recorded_at = ?, last_error = NULL
      WHERE environment_id = ? AND stage_updated_at = ? AND step_id = ? AND thread_id = ?`)
      .run(evidence.taskRevision, JSON.stringify(evidence), blockedReason, Date.now(), environmentId, evidence.stageUpdatedAt, stepId, threadId);
  }

  /** Moves each group worker after the first on: start, failed turn, repair, or a turn that ended without a receipt. */
  async function tick(environmentId: string, options: { force: boolean; auto: boolean; orchestratorId: string | null; threads: Thread[];
    /** Team helpers still work, so only starts and failed turns are due. */
    waits?: boolean }) {
    if (options.auto) await start(environmentId, { explicit: options.force, open: options.threads });
    const current = group(environmentId);
    for (const { step, row } of current?.members ?? []) {
      if (row?.status !== "started" || !row.thread_id) continue;
      const card = current!.card, threadId = row.thread_id, id = assignment(environmentId, card, step.id);
      const same = () => {
        const latest = hooks.card(environmentId);
        return !hooks.disposed() && hooks.ready(environmentId) && latest?.updatedAt === card.updatedAt && latest.revision === card.revision &&
          memberOf(environmentId, threadId)?.step.id === step.id;
      };
      try {
        const blocker = blockerOf(environmentId, step.id);
        if (blocker) {
          if (options.waits || !options.auto || blocker.waitingForUser || !blocker.evidence.decisionsResolved) continue;
          const stands = () => same() && blockerOf(environmentId, step.id)?.recordedAt === blocker.recordedAt;
          if (blocker.evidence.nextAction) await hooks.repair.continueRepair(environmentId, blocker.evidence, step.id, stands);
          else if (options.orchestratorId && hooks.asksOrchestrator(card)) await hooks.continuation.help(options.orchestratorId, threadId, environmentId, id, blocker.reason, stands);
          continue;
        }
        const worker = await bb.sdk.threads.get({ threadId });
        if (worker?.status === "error") {
          if (options.force || options.auto) await hooks.retry.retry(threadId, environmentId, `stage:${id}`, () => same() && !blockerOf(environmentId, step.id), options.force);
        } else if (!hasReceipt(row) && options.auto && !options.waits) {
          await hooks.continuation.resume(threadId, environmentId, card.stage, id, () => same() && !blockerOf(environmentId, step.id) && !hasReceipt(memberOf(environmentId, threadId)?.row),
            (options.threads.find(thread => thread.id === threadId)?.activity?.activeBackgroundCommandCount ?? 0) > 0);
        }
      } catch (error) {
        bb.log.error(`Parallel step ${step.id} of ${environmentId} did not continue: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  }

  /** True while the worker runs, has input that waits, or has a failed turn that needs a retry. A deleted thread does none of these. */
  async function busy(threadId: string) {
    const worker = await bb.sdk.threads.get({ threadId }).catch(error => {
      if (isGone(error)) return null;
      throw error;
    });
    if (!worker) return false;
    return holdsDispatch(worker) || worker.status === "error" || (await bb.sdk.threads.interactions.list({ threadId })).length > 0 ||
      (await bb.sdk.threads.queuedMessages.list({ threadId })).length > 0;
  }

  /**
   * Checks the whole group at once. Returns the file digest and summary when
   * every step has a receipt for the current files and task. When every worker
   * is finished but a receipt is stale, it wakes that worker to check the change.
   */
  async function settle(environmentId: string): Promise<{ digest: string; summary: string } | null> {
    const current = group(environmentId);
    if (!current?.card.ownerThreadId || !current.card.ownerReceipt || blockers(environmentId).length) return null;
    const { card } = current;
    const reports = [{ step: current.first, threadId: card.ownerThreadId!, ...card.ownerReceipt!, owner: true }];
    for (const { step, row } of current.members) {
      if (!row?.thread_id || !hasReceipt(row)) return null;
      reports.push({ step, threadId: row.thread_id, taskRevision: row.task_revision, evidence: completionEvidenceSchema.parse(JSON.parse(row.evidence_json)), owner: false });
    }
    // A worker that still runs can change files again, so nobody checks a change before all are finished.
    for (const report of reports) if (await busy(report.threadId)) return null;
    const digest = await captureWorkspace(bb.sdk, environmentId);
    const stamp = () => { const latest = group(environmentId); return JSON.stringify([latest?.card.updatedAt, latest?.card.revision, latest?.card.ownerReceipt,
      latest?.members.map(member => [member.step.id, member.row?.recorded_at, member.row?.evidence_json])]); };
    const before = JSON.stringify([card.updatedAt, card.revision, card.ownerReceipt, current.members.map(member => [member.step.id, member.row?.recorded_at, member.row?.evidence_json])]);
    const same = () => !hooks.disposed() && hooks.ready(environmentId) && stamp() === before;
    if (!same()) return null;
    let fresh = true;
    for (const { step, threadId, taskRevision, evidence, owner } of reports) {
      const problem = (message: string | null) => owner ? hooks.ownerProblem(environmentId, card, message)
        : void update(environmentId, card.updatedAt, step.id, { last_error: message });
      if (taskRevision === card.revision && evidence.workspaceDigest === digest) { problem(null); continue; }
      fresh = false;
      const prefix = `stale:${environmentId}:${card.updatedAt}:${step.id}:`;
      const change = taskRevision === card.revision ? "Files changed" : "The Saved Task changed";
      if (hooks.continuation.count(prefix) >= MAX_WAKES) {
        problem(`${change} after this step's receipt. The board already woke this worker ${MAX_WAKES} times; agree who edits, then submit again.`);
        continue;
      }
      problem(`${change} after this step's receipt. Its worker must check the change and submit again.`);
      const wake = `${prefix}${card.revision}:${digest}`;
      await hooks.continuation.resume(threadId, environmentId, card.stage, wake, same, false,
        `${change} after your receipt for step ${JSON.stringify(step.id)}, so that receipt is stale. Read fresh treelanes_get_context, check what changed against your step, rerun the affected checks, and submit a new receipt with their actual results.`)
        .catch(error => { if (!isGone(error)) throw error; });
      // The board never sends twice for one change, so a send with an unknown result needs a person.
      const sent = hooks.continuation.read(wake);
      if (sent?.status === "uncertain" && same()) problem(`${change} after this step's receipt. The message to its worker has an unknown result, so ask it to check the change: ${sent.error}`);
    }
    return fresh ? { digest, summary: reports.map(report => `${report.step.title}: ${report.evidence.summary}`).join("\n") } : null;
  }

  /** The steps that run beside the caller's step, for fresh context. Undefined outside a group. */
  async function describe(environmentId: string, ownStepId: string | null, digest: string | null) {
    const current = group(environmentId);
    if (!current) return undefined;
    const { card } = current;
    const state = async (threadId: string | null, receipt: { taskRevision: number; digest: string } | null, blocked: boolean, launchStatus: string) => {
      if (!threadId) return launchStatus;
      const worker = await bb.sdk.threads.get({ threadId }).catch(() => null);
      if (!worker) return "unavailable";
      if (holdsDispatch(worker)) return "working";
      if (blocked) return "checks-blocked";
      if (receipt) return receipt.taskRevision === card.revision && (!digest || receipt.digest === digest) ? "receipt-recorded" : "receipt-stale";
      return worker.status === "error" ? "failed" : "idle";
    };
    const rows = [
      { step: current.first, threadId: card.ownerThreadId, stageOwner: true, status: "not-started", blocked: false,
        receipt: card.ownerReceipt && { taskRevision: card.ownerReceipt.taskRevision, digest: card.ownerReceipt.evidence.workspaceDigest } },
      ...current.members.map(({ step, row }) => ({ step, threadId: row?.thread_id ?? null, stageOwner: false,
        status: row ? `start-${row.status}` : "not-started", blocked: Boolean(blockerOf(environmentId, step.id)),
        receipt: hasReceipt(row)
          ? { taskRevision: row.task_revision, digest: (JSON.parse(row.evidence_json) as CompletionEvidence).workspaceDigest } : null })),
    ];
    return Promise.all(rows.filter(row => row.step.id !== ownStepId).map(async row => ({ stepId: row.step.id, title: row.step.title,
      threadId: row.threadId, stageOwner: row.stageOwner, state: await state(row.threadId, row.receipt, row.blocked, row.status) })));
  }

  /** Steps whose start or worker needs attention. A worker that is idle with a receipt while others work does not. */
  async function health(environmentId: string, auto: boolean) {
    const current = group(environmentId);
    if (!current?.card.ownerRuns) return [];
    return (await Promise.all(current.members.map(async ({ step, row }) => {
      const base = { stepId: step.id, threadId: row?.thread_id ?? null, attempts: row?.attempt_count ?? 0 };
      if (!row) return [{ ...base, status: "pending", error: "This parallel step has no worker yet." }];
      if (blockerOf(environmentId, step.id)) return [];
      if (row.status !== "started" || !row.thread_id) return [{ ...base, status: row.status, error: row.last_error }];
      const worker = await bb.sdk.threads.get({ threadId: row.thread_id }).catch(() => null);
      if (!worker || worker.deletedAt || worker.archivedAt || worker.environmentId !== environmentId) {
        return hasReceipt(row) && !row.last_error ? [] : [{ ...base, status: "worker-unavailable", error: "The assigned worker is unavailable. Inspect it before resuming work." }];
      }
      if (worker.status === "error") {
        const retry = hooks.retry.read(row.thread_id, `stage:${assignment(environmentId, current.card, step.id)}`);
        if (retry && ["blocked", "uncertain", "claimed"].includes(retry.status)) return [{ ...base, status: `retry-${retry.status}`,
          error: retry.error ?? "Retry dispatch has an uncertain result. Keep the assigned thread." }];
        return [{ ...base, status: "worker-failed", error: auto ? "The step's worker failed. Inspect this thread or run bb treelanes resume to check its retry state."
          : "The step's worker failed. Automatic retry is off; retry the thread or run bb treelanes resume." }];
      }
      if ((await bb.sdk.threads.interactions.list({ threadId: row.thread_id })).length) return [{ ...base, status: "waiting-for-decision", error: "The step's worker has a pending question or approval." }];
      if (await busy(row.thread_id)) return [];
      if (row.last_error) return [{ ...base, status: "evidence-stale", error: row.last_error }];
      return hasReceipt(row) ? [] : [{ ...base, status: "evidence-needed", error: "The step's worker is idle without completion evidence." }];
    }))).flat();
  }

  /** Steps after the first that have a worker or may have one, so a plan change must keep them. */
  function startedSteps(environmentId: string): Set<string> {
    return new Set(group(environmentId)?.members.flatMap(({ step, row }) =>
      row && (["starting", "started"].includes(row.status) || row.execution_json) ? [step.id] : []));
  }
  /** Forgets failed starts of steps whose execution choice the plan corrected, so the board tries again. */
  function forgetFailedStarts(environmentId: string, revision: number, previous: SetupPlan | undefined, next: SetupPlan | undefined) {
    for (const row of readRows.all(environmentId, revision) as Row[]) {
      const execution = (plan: SetupPlan | undefined) => JSON.stringify(plan?.steps.find(step => step.id === row.step_id)?.execution);
      if (!["starting", "started"].includes(row.status) && !row.execution_json && execution(previous) !== execution(next)) {
        db.prepare("DELETE FROM worktree_parallel_steps WHERE environment_id = ? AND stage_updated_at = ? AND step_id = ?").run(environmentId, revision, row.step_id);
      }
    }
  }
  const starting = (environmentId: string) => [...inFlight].some(key => key.startsWith(`${environmentId}:`));
  async function liveWorker(environmentId: string) {
    for (const { row } of group(environmentId)?.members ?? []) {
      const worker = row?.thread_id ? await bb.sdk.threads.get({ threadId: row.thread_id }).catch(() => null) : null;
      if (worker && holdsDispatch(worker)) return worker;
    }
    return null;
  }

  return { active: (environmentId: string) => Boolean(group(environmentId)), memberOf, workers, claim, adopt, start, tick, settle, describe, health,
    blockerOf, blockers, record, startedSteps, forgetFailedStarts, starting, liveWorker };
}
