import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { RUNNING_STATES, type CrewRef, type CrewState, type NewCrewItem, type PullRequestView } from "./captain-contract";
import { holdsDispatch, isGone } from "./dispatch";
import { errorText, type createTeams } from "./team";
import { CAPTAIN } from "./team-contract";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type Listed = { id: string; title?: string | null };
export type CaptainRow = { id: number; thread_id: string | null; project_id: string; name: string; purpose: string; max_running: number; paused: number;
  /** When its last good turn ended. Two retries belong to each failure after it. */
  idle_at: number; created_at: number; ended_at: number | null };
export type CrewRow = { id: number; captain_id: number; name: string; title: string; kind: "card" | "thread"; project_id: string; request_json: string; needs_json: string;
  state: CrewState; state_at: number; detail: string | null; thread_id: string | null; environment_id: string | null; asks_thread_id: string | null; pull_request_json: string | null; design_json: string | null;
  attempts: number; claimed_at: number; heard_at: number; woken_at: number; joined_at: number; left_at: number | null };
export type CrewRequest = Pick<NewCrewItem, "brief" | "mode" | "baseBranch"> & { providerId: string; model: string; reasoningLevel: string };
/** What the board sees of a card now. */
export type CardLook = Look & { ownerThreadId: string | null };
/** asksThreadId: the thread with an open question or approval of bb, which only the user can answer. */
type Look = { state: CrewState; detail: string | null; asksThreadId?: string; pullRequest?: PullRequestView | null };

export const crewMigration = `CREATE TABLE captain_crew (
  id INTEGER PRIMARY KEY AUTOINCREMENT, captain_id INTEGER NOT NULL, name TEXT NOT NULL, title TEXT NOT NULL, kind TEXT NOT NULL,
  project_id TEXT NOT NULL, request_json TEXT NOT NULL, needs_json TEXT NOT NULL, state TEXT NOT NULL, state_at INTEGER NOT NULL, detail TEXT,
  thread_id TEXT, environment_id TEXT, asks_thread_id TEXT, pull_request_json TEXT, design_json TEXT,
  attempts INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0, heard_at INTEGER NOT NULL DEFAULT 0, woken_at INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, left_at INTEGER
);
CREATE UNIQUE INDEX captain_crew_name_idx ON captain_crew(captain_id, name) WHERE left_at IS NULL;
CREATE UNIQUE INDEX captain_crew_thread_idx ON captain_crew(thread_id) WHERE left_at IS NULL;
CREATE UNIQUE INDEX captain_crew_card_idx ON captain_crew(environment_id) WHERE left_at IS NULL AND kind = 'card';
CREATE TABLE captain_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT, captain_id INTEGER NOT NULL, crew_id INTEGER NOT NULL, state TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL
);
CREATE INDEX captain_events_idx ON captain_events(captain_id, at);`;

const START_ATTEMPTS = 3;
const START_LEASE_MS = 120_000;
const START_PAUSE_MS = 30_000;
/** Ordinary finishes this close together wake the Captain once. */
const GROUP_MS = 20_000;
const DETAIL_LENGTH = 600;
const RUNNING = RUNNING_STATES.map(state => `'${state}'`).join(", ");
/** The states that the Captain hears of, and whether the news can wait for others. */
const NEWS: Partial<Record<CrewState, { text: string; canWait: boolean }>> = {
  finished: { text: "finished", canWait: true }, merged: { text: "is merged", canWait: true }, ready: { text: "has a pull request ready for the user's merge", canWait: true },
  failed: { text: "failed", canWait: false }, stopped: { text: "was stopped by the user", canWait: false }, asking: { text: "waits for an answer", canWait: false },
};
export const ASKS_USER = "It has an open question or approval for the user in its thread.";
const short = (text: string | null | undefined) => text?.trim().replace(/\s+/g, " ").slice(0, DETAIL_LENGTH) || null;
/** bb needs the machine of a project to open its checkout or to make a worktree of it. Only a project without files has none. */
export async function workspace(bb: BbPluginApi, projectId: string, baseBranch?: string | null) {
  const { sources } = await bb.sdk.projects.get({ projectId });
  const hostId = (sources.find(source => source.isDefault) ?? sources[0])?.hostId;
  if (!hostId) return { type: "project-default" as const };
  return { type: "host" as const, hostId, workspace: baseBranch === undefined ? { type: "unmanaged" as const, path: null }
    : { type: "managed-worktree" as const, baseBranch: baseBranch ? { kind: "named" as const, name: baseBranch } : { kind: "default" as const } } };
}
export const lastWords = async (bb: BbPluginApi, threadId: string) => short((await bb.sdk.threads.output({ threadId })).output);
export const pullRequestSchema = z.object({ number: z.number(), url: z.string(), title: z.string(), state: z.enum(["draft", "open", "merged", "closed"]), checks: z.object({ state: z.string() }), mergeability: z.object({ state: z.string() }) });
/** A row of bb--github-pr-status. A failed read is unknown, never "no pull request". */
export function pullRequestView(row: { outcome: "available"; pullRequest: Record<string, unknown> } | { outcome: "absent" } | { outcome: "unavailable" }): PullRequestView | null {
  if (row.outcome === "absent") return null;
  const pr = row.outcome === "available" ? pullRequestSchema.safeParse(row.pullRequest).data : undefined;
  return pr ? { outcome: "available", number: pr.number, url: pr.url, title: pr.title, state: pr.state, checks: pr.checks.state, mergeable: pr.mergeability.state } : { outcome: "unknown" };
}

/** Health states that no later pass of the board changes. */
const STUCK = ["checks-blocked", "retry-blocked", "retry-uncertain", "setup-blocked", "blocked", "worker-unavailable", "repair-claimed", "repair-uncertain"];
const IDLE = ["evidence-needed", "evidence-stale", "worker-failed"];
type CardHealth = { status: string; error?: string | null; waitingForInput?: boolean };
/** What the pull request of an idle card says by itself. */
export function pullRequestLook(pr: PullRequestView | null | undefined): Look | null {
  if (pr?.outcome !== "available") return null;
  if (pr.state === "closed") return { state: "failed", detail: "Its pull request was closed without a merge." };
  if (pr.state !== "open" || !["passing", "no_checks"].includes(pr.checks) || !["mergeable", "blocked"].includes(pr.mergeable)) return null;
  return { state: "ready", detail: pr.mergeable === "blocked" ? "GitHub blocks the merge until a rule of the repository is met, for example a review." : null };
}
/** What the board's health says of a card that only a person or its Captain can move. */
export function stuckLook(health: CardHealth[]): Look | null {
  const stuck = health.find(row => STUCK.includes(row.status) || row.waitingForInput);
  return stuck ? { state: stuck.waitingForInput ? "asking" : "failed", detail: stuck.error?.slice(0, DETAIL_LENGTH) ?? null } : null;
}
/** An idle worker of a step works on when the board still wakes or retries it. */
export function idleLook(stage: string, health: CardHealth[], wakes: { retry: boolean; resume: boolean }, pr: PullRequestView | null | undefined): Look {
  const idle = health.find(row => IDLE.includes(row.status));
  if (idle && !(idle.status === "worker-failed" ? wakes.retry : wakes.resume)) return { state: "failed", detail: idle.error ?? null };
  if (stage === "pr" && !health.length) {
    if (!pr) return { state: "failed", detail: "Its worker is idle and the branch has no pull request." };
    const fault = pr.outcome !== "available" ? null : pr.checks === "failing" ? "failing checks" : pr.mergeable === "conflicts" ? "conflicts" : null;
    if (fault) return { state: "failed", detail: `Its worker is idle and its pull request has ${fault}.` };
  }
  return { state: "working", detail: null };
}
export const talkId = (captainId: number) => `captain:${captainId}`;
export const startTitle = (captainId: number, itemId?: number) => `[${talkId(captainId)}${itemId ? `:${itemId}` : ""}]`;

export function createCrew(bb: BbPluginApi, db: Db, hooks: {
  teams: ReturnType<typeof createTeams>;
  captain(id: number): CaptainRow | null;
  crewRules(captainId: number): string;
  changed(captainId: number): void;
  listThreads(projectId: string, archived?: boolean): Promise<Listed[]>;
  /** The state of a Worktree Card, or null when its thread has registered no task yet. */
  lookAtCard(environmentId: string, projectId: string): Promise<CardLook | null>;
  retryThread(threadId: string, environmentId: string, assignment: string, eligible: () => boolean): Promise<void>;
  autoRetry(): Promise<boolean>;
  /** An item could not start. The user sees it in Needs you. */
  problem(captainId: number, key: string, title: string, body: string, itemId: number): void;
  solved(captainId: number, key: string): void;
  left(itemId: number): void;
  disposed(): boolean;
}) {
  const active = (captainId: number) => db.prepare("SELECT * FROM captain_crew WHERE captain_id = ? AND left_at IS NULL ORDER BY id").all(captainId) as CrewRow[];
  const readItem = (id: number) => db.prepare("SELECT * FROM captain_crew WHERE id = ?").get(id) as CrewRow | undefined;
  const stillIn = (id: number) => db.prepare("SELECT 1 FROM captain_crew WHERE id = ? AND left_at IS NULL").get(id) !== undefined;
  const ref = (row: CrewRow): CrewRef => ({ id: row.id, name: row.name, title: row.title, kind: row.kind, threadId: row.thread_id });
  const request = (row: CrewRow) => JSON.parse(row.request_json) as CrewRequest;
  const needsOf = (row: CrewRow) => JSON.parse(row.needs_json) as number[];
  const running = (captainId: number) => (db.prepare(`SELECT COUNT(*) AS count FROM captain_crew WHERE captain_id = ? AND left_at IS NULL AND state IN (${RUNNING})`).get(captainId) as { count: number }).count;
  /** A message to an item that does not run puts it back to work, so it needs a place as a start does. */
  function wake(captain: CaptainRow, items: CrewRow[]) {
    const idle = items.filter(row => !RUNNING_STATES.includes(row.state));
    db.transaction(() => {
      for (const row of items) db.prepare("UPDATE captain_crew SET woken_at = ? WHERE id = ?").run(Date.now(), row.id);
      if (!idle.length) return;
      const [now, count] = [hooks.captain(captain.id), running(captain.id)];
      const why = !now ? "This Captain ended." : now.paused ? "You are paused." : count + idle.length > now.max_running ? `${count} Crew items run now, and at most ${now.max_running} run at once.` : null;
      if (why) throw new Error(`${why} ${idle.map(row => row.name).join(", ")} would start to work again, so nobody got this message.`);
      for (const row of idle) db.prepare("UPDATE captain_crew SET state = 'working', state_at = ? WHERE id = ?").run(Date.now(), row.id);
    })();
    if (idle.length) hooks.changed(captain.id);
  }
  function item(captainId: number, name: string) {
    const rows = active(captainId);
    const row = rows.find(row => row.name === name);
    if (!row) throw new Error(`The Crew has no item ${name}. Items: ${rows.map(row => row.name).join(", ") || "none"}.`);
    return row;
  }
  /** The open Crew item that a thread started as, or the card whose worktree it is in. A fast worker can ask before the spawn response came. */
  function itemOf(thread: { id: string; title?: string | null; projectId?: string; environmentId?: string | null }): CrewRow | null {
    const own = db.prepare("SELECT * FROM captain_crew WHERE thread_id = ? AND left_at IS NULL").get(thread.id) as CrewRow | undefined;
    if (own) return own;
    const id = Number(/\[captain:\d+:(\d+)\]$/.exec(thread.title ?? "")?.[1]);
    const starting = id ? readItem(id) : undefined;
    if (starting && !starting.left_at && !starting.thread_id && starting.attempts && thread.title === firstTitle(starting) && thread.projectId === starting.project_id) { attach(starting, thread.id, thread.environmentId ?? null); return readItem(id)!; }
    return thread.environmentId ? cardItem(thread.environmentId) : null;
  }
  /** Names the start attempt of an item, so that the board finds its thread after a lost reply. */
  const firstTitle = (row: CrewRow) => `${row.title.slice(0, 60)} ${startTitle(row.captain_id, row.id)}`;
  const cardItem = (environmentId: string) => (db.prepare("SELECT * FROM captain_crew WHERE environment_id = ? AND kind = 'card' AND left_at IS NULL").get(environmentId) as CrewRow | undefined) ?? null;

  // ---- Start

  async function plan(captain: CaptainRow, added: NewCrewItem[]) {
    const own = await bb.sdk.threads.get({ threadId: captain.thread_id! });
    const options = await bb.sdk.threads.defaultExecutionOptions({ threadId: captain.thread_id! });
    const projects = new Set((await bb.sdk.projects.list({ includePersonal: true })).map(project => project.id));
    const defaults = options?.model ? { providerId: own.providerId, model: options.model, reasoningLevel: options.reasoningLevel as never } : undefined;
    const prepared: { added: NewCrewItem; projectId: string; request: CrewRequest }[] = [];
    for (const added_ of added) {
      const projectId = added_.projectId ?? captain.project_id;
      if (!projects.has(projectId)) throw new Error(`There is no project ${projectId}. Nothing was started. Read the IDs with bb project list.`);
      if (added_.kind === "thread" && (added_.mode || added_.baseBranch)) throw new Error(`${added_.name}: mode and baseBranch are for cards only. Nothing was started.`);
      const { providerId, model, reasoningLevel } = await hooks.teams.resolveExecution(own.environmentId!, captain.project_id, added_, defaults);
      prepared.push({ added: added_, projectId, request: { brief: added_.brief, mode: added_.mode, baseBranch: added_.baseBranch, providerId, model, reasoningLevel } });
    }
    db.transaction(() => {
      if (!hooks.captain(captain.id)) throw new Error("This Captain ended.");
      const ids = new Map(active(captain.id).map(row => [row.name, row.id]));
      const now = Date.now();
      for (const { added, projectId, request } of prepared) {
        if (ids.has(added.name) || added.name === CAPTAIN) throw new Error(`The Crew already has an item ${added.name}. Nothing was started. Choose another name.`);
        ids.set(added.name, Number(db.prepare("INSERT INTO captain_crew(captain_id, name, title, kind, project_id, request_json, needs_json, state, state_at, joined_at) VALUES (?, ?, ?, ?, ?, ?, '[]', 'planned', ?, ?)")
          .run(captain.id, added.name, added.title, added.kind, projectId, JSON.stringify(request), now, now).lastInsertRowid));
      }
      const needs = new Map(prepared.map(({ added }) => [added.name, added.needs ?? []]));
      for (const [name, list] of needs) {
        const missing = list.find(need => !ids.has(need));
        if (missing) throw new Error(`${name} needs ${missing}, which is not in the Crew. Nothing was started.`);
        // Only items of this call can need each other in a circle.
        const seen = new Set<string>();
        const visit = (next: string): boolean => next === name || (!seen.has(next) && Boolean(seen.add(next)) && (needs.get(next) ?? []).some(visit));
        if (list.some(visit)) throw new Error(`${name} waits for itself through its needs. Nothing was started.`);
        db.prepare("UPDATE captain_crew SET needs_json = ? WHERE id = ?").run(JSON.stringify(list.map(need => ids.get(need)!)), ids.get(name)!);
      }
    })();
    hooks.changed(captain.id);
    await startDue(captain.id);
    return active(captain.id).filter(row => added.some(item => item.name === row.name)).map(row => ({ item: row.name, state: row.state, threadId: row.thread_id, ...(waitsFor(row) ? { note: waitsFor(row) } : {}) }));
  }

  const done = (row: CrewRow | undefined) => row?.state === "finished" || row?.state === "merged";
  /** Why a planned item has not started. */
  function waitsFor(row: CrewRow) {
    if (row.state !== "planned" && row.state !== "starting") return null;
    if (row.state === "starting" || row.detail) return row.detail && `Its start failed and is tried again: ${row.detail}`;
    const captain = hooks.captain(row.captain_id);
    const open = needsOf(row).map(readItem).filter(need => !done(need));
    const gone = open.filter(need => need?.left_at);
    if (gone.length) return `${gone.map(need => need!.title).join(", ")} left the Crew before it finished.`;
    if (open.length) return `Waits for ${open.map(need => need!.title).join(", ")}.`;
    if (captain?.paused) return "Starts when the Captain is resumed.";
    return captain ? `Waits for a free place. At most ${captain.max_running} run at once.` : null;
  }

  function prompt(row: CrewRow, captain: CaptainRow) {
    const { brief } = request(row);
    const rules = hooks.crewRules(captain.id);
    return [
      row.kind === "card"
        ? `You are the orchestrator of the card **${row.title}**. It is the item ${row.name} in the Crew of the Captain **${captain.name}**, who directs this work for the user.`
        : `You do **${row.title}**. It is the item ${row.name} in the Crew of the Captain **${captain.name}**, who directs this work for the user.`,
      `Request:\n${brief}`,
      rules ? `Rules of the Captain for each worker in its Crew:\n${rules}` : "",
      "Write to the Captain with treelanes_message to [\"captain\"]. It reaches the Captain also when it is idle. Without that tool, use the shell: bb treelanes message with the same JSON.",
      row.kind === "card"
        ? "Use /delivery and read its references/captain.md, In a Crew. Register this request once with treelanes_deliver. In Design the Captain answers in place of the user: send it the design with each open choice and your recommendation, then end your turn. Only the user merges."
        : `Change no code and open no pull request. End your turn with a short report: the outcome, where the details are, and what you need. Start it with the outcome: the news to the Captain holds its first ${DETAIL_LENGTH} characters. Its next message wakes you.`,
    ].filter(Boolean).join("\n\n");
  }

  function attach(row: CrewRow, threadId: string, environmentId: string | null) {
    const joined = db.transaction(() => {
      if (db.prepare("UPDATE captain_crew SET state = 'working', state_at = ?, heard_at = ?, detail = NULL, thread_id = ?, environment_id = ? WHERE id = ? AND thread_id IS NULL AND left_at IS NULL")
        .run(Date.now(), Date.now(), threadId, environmentId, row.id).changes !== 1) return false;
      hooks.teams.joinCaptain(talkId(row.captain_id), row.name, threadId, row.title);
      hooks.solved(row.captain_id, `start:${row.id}`);
      return true;
    })();
    if (joined) void bb.sdk.threads.update({ threadId, title: row.title }).catch(error => bb.log.warn(`Title of ${threadId}: ${errorText(error)}`));
    else if (readItem(row.id)?.thread_id !== threadId) hooks.teams.tellCaptain(talkId(row.captain_id), "board", `${row.name} left the Crew while its thread started. Thread ${threadId} works on. Stop it if its work must end now.`);
    hooks.changed(row.captain_id);
  }

  const starts = new Map<number, Promise<void>>();
  /** Starts each planned item that has a place and waits for nothing. Every path to a start goes through the claim below. */
  function startDue(captainId: number): Promise<void> {
    const run = (starts.get(captainId) ?? Promise.resolve()).then(() => startOnce(captainId)).finally(() => { if (starts.get(captainId) === run) starts.delete(captainId); });
    starts.set(captainId, run);
    return run;
  }
  async function startOnce(captainId: number) {
    if (hooks.disposed()) return;
    const now = Date.now();
    const due = active(captainId).filter(row => !row.thread_id && (row.state === "planned" ? row.claimed_at <= now - START_PAUSE_MS && needsOf(row).every(need => done(readItem(need))) : row.state === "starting" && row.claimed_at <= now - START_LEASE_MS));
    for (const row of due) {
      const captain = hooks.captain(captainId);
      if (!captain || hooks.disposed()) return;
      const title = firstTitle(row);
      let options: Parameters<typeof bb.sdk.threads.spawn>[0], looked = false;
      try {
        // Only an earlier spawn can leave a thread the board does not know. An item whose preparation failed had none. A deleted project has no threads.
        const spawned = row.state === "starting" || (row.attempts && !row.detail);
        const orphan = spawned ? (await Promise.all([false, true].map(archived => hooks.listThreads(row.project_id, archived)))
          .catch(error => { if (isGone(error)) return []; throw error; })).flat().find(thread => thread.title === title) : undefined;
        if (orphan) { attach(row, orphan.id, (await bb.sdk.threads.get({ threadId: orphan.id })).environmentId ?? null); continue; }
        looked = true;
        if (captain.paused) continue;
        if (row.attempts >= START_ATTEMPTS) { giveUp(row); continue; }
        const { providerId, model, reasoningLevel, baseBranch } = request(row);
        const [environment, source] = await Promise.all([workspace(bb, row.project_id, row.kind === "card" ? baseBranch ?? null : undefined), bb.sdk.threads.defaultExecutionOptions({ threadId: captain.thread_id! })]);
        // No parent thread: bb deletes the children of a deleted thread, and the Crew outlives its Captain.
        options = { visibility: "visible", title, prompt: prompt(row, captain), projectId: row.project_id, environment,
          providerId, model, reasoningLevel: reasoningLevel as never, permissionMode: source?.permissionMode ?? "auto",
          executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit", permissionMode: "explicit" } };
      } catch (error) {
        // A failed lookup proves nothing about the last attempt. After a good one, no thread exists: a failed preparation is an attempt of its own and holds no place.
        bb.log.warn(`Crew item ${row.id}: ${errorText(error)}`);
        if (looked) db.prepare("UPDATE captain_crew SET state = 'planned', attempts = attempts + 1, claimed_at = ?, detail = ? WHERE id = ? AND state = ? AND attempts = ? AND thread_id IS NULL").run(Date.now(), errorText(error), row.id, row.state, row.attempts);
        continue;
      }
      if (hooks.disposed()) return;
      // One statement checks the item, the limit and the pause, so a tool call, the CLI, the schedule and a reload cannot start it twice or go over the limit.
      const claimed = db.prepare(`UPDATE captain_crew SET state = 'starting', state_at = CASE WHEN state = 'starting' THEN state_at ELSE @now END, attempts = attempts + 1, claimed_at = @now
        WHERE id = @id AND state = @state AND attempts = @attempts AND thread_id IS NULL AND left_at IS NULL
        AND (SELECT COUNT(*) FROM captain_crew WHERE captain_id = @captain AND left_at IS NULL AND id != @id AND state IN (${RUNNING})) < (SELECT max_running FROM captains WHERE id = @captain AND ended_at IS NULL AND paused = 0)`)
        .run({ now: Date.now(), id: row.id, state: row.state, attempts: row.attempts, captain: captainId }).changes === 1;
      if (!claimed) continue;
      hooks.changed(captainId);
      try {
        const thread = await bb.sdk.threads.spawn(options);
        if (!hooks.disposed()) attach(row, thread.id, thread.environmentId ?? null);
      } catch (error) {
        if (hooks.disposed()) return;
        // The response can be lost after the spawn. The item keeps its place until the next attempt has looked for the thread.
        db.prepare("UPDATE captain_crew SET claimed_at = ?, detail = ? WHERE id = ? AND state = 'starting' AND thread_id IS NULL").run(Date.now() - START_LEASE_MS + START_PAUSE_MS, errorText(error), row.id);
        hooks.changed(captainId);
        later(captainId, START_PAUSE_MS);
      }
    }
  }
  const later = (captainId: number, pause: number) => setTimeout(() => void startDue(captainId).catch(error => bb.log.warn(`Crew of ${captainId}: ${errorText(error)}`)), pause + 100).unref();
  function giveUp(row: CrewRow) {
    const reason = row.detail ?? "Its thread did not start.";
    db.transaction(() => {
      if (!settle(row, { state: "failed", detail: `It did not start after ${START_ATTEMPTS} attempts: ${reason}` })) return;
      hooks.problem(row.captain_id, `start:${row.id}`, `${row.title} did not start`, `The board tried ${START_ATTEMPTS} times. The last error was:\n\n${reason}`, row.id);
    })();
    hooks.changed(row.captain_id);
  }
  function retry(captainId: number, name: string) {
    const row = item(captainId, name);
    if (row.thread_id) throw new Error(`${name} has the thread ${row.thread_id}. Write to it with the action message to let it go on.`);
    if (row.state !== "failed") throw new Error(`${name} has not failed. ${waitsFor(row) ?? ""}`.trim());
    db.prepare("UPDATE captain_crew SET state = 'planned', state_at = ?, attempts = 1, claimed_at = 0, detail = NULL WHERE id = ? AND state = 'failed' AND thread_id IS NULL").run(Date.now(), row.id);
    hooks.solved(captainId, `start:${row.id}`);
    hooks.changed(captainId);
    return startDue(captainId);
  }

  // ---- Members

  function join(captain: CaptainRow, name: string, title: string, kind: "card" | "thread", thread: Thread) {
    db.transaction(() => {
      if (!hooks.captain(captain.id)) throw new Error("This Captain ended.");
      if (name === CAPTAIN || active(captain.id).some(row => row.name === name)) throw new Error(`The Crew already has an item ${name}. Choose another name.`);
      const other = db.prepare("SELECT c.name AS captain FROM captain_crew w JOIN captains c ON c.id = w.captain_id WHERE w.left_at IS NULL AND (w.thread_id = ? OR (w.kind = 'card' AND ? = 'card' AND w.environment_id = ?))")
        .get(thread.id, kind, thread.environmentId ?? null) as { captain: string } | undefined;
      if (other) throw new Error(`This ${kind} is already in the Crew of the Captain ${other.captain}. It must leave that Crew first.`);
      const now = Date.now();
      db.prepare("INSERT INTO captain_crew(captain_id, name, title, kind, project_id, request_json, needs_json, state, state_at, heard_at, thread_id, environment_id, joined_at) VALUES (?, ?, ?, ?, ?, '{}', '[]', 'working', ?, ?, ?, ?, ?)")
        .run(captain.id, name, title, kind, thread.projectId, now, now, thread.id, thread.environmentId ?? null, now);
      hooks.teams.joinCaptain(talkId(captain.id), name, thread.id, title);
    })();
    hooks.changed(captain.id);
  }

  /** The item leaves and its work goes on. A planned item is cancelled. */
  function release(row: CrewRow) {
    db.transaction(() => {
      if (db.prepare("UPDATE captain_crew SET left_at = ? WHERE id = ? AND left_at IS NULL").run(Date.now(), row.id).changes !== 1) return;
      hooks.teams.leaveCaptain(talkId(row.captain_id), row.name, row.kind === "card" ? row.environment_id : null);
      hooks.left(row.id);
    })();
    hooks.changed(row.captain_id);
  }

  // ---- What the Captain hears

  /** Saves a new state once. The Captain hears of it in the same transaction, so a restart loses no news. */
  function settle(row: CrewRow, next: Look, said: string[] = []) {
    const now = Date.now();
    const pullRequest = next.pullRequest === undefined ? row.pull_request_json : next.pullRequest && JSON.stringify(next.pullRequest);
    const moved = next.state !== row.state;
    const asks = next.asksThreadId ?? null;
    if (!moved && next.detail === row.detail && asks === row.asks_thread_id && pullRequest === row.pull_request_json) return false;
    const saved = db.transaction(() => {
      if (db.prepare("UPDATE captain_crew SET state = ?, detail = ?, asks_thread_id = ?, pull_request_json = ?, state_at = CASE WHEN state = ? THEN state_at ELSE ? END WHERE id = ? AND state = ? AND left_at IS NULL")
        .run(next.state, next.detail, asks, pullRequest, next.state, now, row.id, row.state).changes !== 1) return false;
      const last = db.prepare("SELECT state, detail, at FROM captain_events WHERE crew_id = ? ORDER BY id DESC LIMIT 1").get(row.id) as { state: CrewState; detail: string | null; at: number } | undefined;
      // An item that ended its turn with a message to the Captain has told it already.
      const wrote = (since: number) => hooks.teams.wroteSince(talkId(row.captain_id), row.name, since);
      // A thread of a card can wake for a moment, such as an orchestrator that reads how its worker ended. That changes nothing for the Captain.
      // A question of bb has no text here, so each one is news.
      const same = last?.state === next.state && last.detail === next.detail && !said.length && (last.at > row.woken_at || (next.state === "finished" && wrote(row.woken_at)));
      const told = !asks && (same || (next.state === "asking" && wrote(row.state_at)));
      const news = moved && !told ? NEWS[next.state] : undefined;
      if (!news) return true;
      db.prepare("UPDATE captain_crew SET heard_at = ? WHERE id = ?").run(now, row.id);
      db.prepare("INSERT INTO captain_events(captain_id, crew_id, state, detail, at) VALUES (?, ?, ?, ?, ?)").run(row.captain_id, row.id, next.state, next.detail, now);
      const pr = next.pullRequest?.outcome === "available" ? next.pullRequest : null;
      hooks.teams.tellCaptain(talkId(row.captain_id), "board", [
        `${row.name} (${row.kind}, "${row.title}") ${news.text}.${pr ? ` Pull request #${pr.number}: ${pr.url} (checks: ${pr.checks}).` : ""}`,
        next.detail ? `Last words: ${next.detail}` : "",
        said.length ? `The user wrote there: ${said.map(text => JSON.stringify(text.slice(0, 500))).join("; ")}` : "",
        row.thread_id ? `More: bb thread output ${row.thread_id}` : "",
      ].filter(Boolean).join("\n"), news.canWait ? GROUP_MS : 0);
      return true;
    })();
    if (saved) hooks.changed(row.captain_id);
    return saved;
  }

  /** What the user wrote in the thread since the Captain last heard of the item. */
  async function userSaid(threadId: string, since: number) {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "20" });
    return events.filter(event => event.createdAt > since).flatMap(event => {
      if (event.type !== "client/turn/requested" || event.data.initiator !== "user" || event.data.originPluginId) return [];
      const text = event.data.input.map(part => part.type === "text" ? part.text : "").join("").trim();
      return text && !text.startsWith("[Treelanes ") ? [text] : [];
    }).reverse();
  }

  async function lookAtThread(row: CrewRow, thread: Thread | null, lastText?: string | null): Promise<Look> {
    if (!thread || thread.deletedAt) return { state: "failed", detail: "Its thread was deleted." };
    if (thread.archivedAt) return done(row) ? { state: row.state, detail: row.detail } : { state: "failed", detail: "Its thread was archived before it finished." };
    if ((thread as { hasPendingInteraction?: boolean }).hasPendingInteraction || (await bb.sdk.threads.interactions.list({ threadId: thread.id })).length) return { state: "asking", detail: ASKS_USER, asksThreadId: thread.id };
    if (thread.status === "error") {
      if (row.state === "failed") return { state: "failed", detail: row.detail };
      const assignment = `crew:${row.id}:${row.state_at}`;
      const auto = await hooks.autoRetry();
      if (auto) await hooks.retryThread(thread.id, thread.environmentId!, assignment, () => stillIn(row.id));
      const outcome = hooks.teams.retryOutcome(assignment, thread.id, auto, true);
      if (outcome === "again") { later(row.captain_id, START_PAUSE_MS); setTimeout(() => void observe(row.captain_id, row.id).catch(() => {}), START_PAUSE_MS + 200).unref(); return { state: "working", detail: null }; }
      return { state: "failed", detail: { off: "Its turn failed, and automatic retry is off.", ended: "Its turn failed and its two retries ended.", unknown: "Its turn failed, and the board does not know if its retry started." }[outcome] };
    }
    if (holdsDispatch(thread) || (await bb.sdk.threads.queuedMessages.list({ threadId: thread.id })).length) return { state: "working", detail: null };
    if (await hooks.teams.stoppedByUser(thread.id)) return { state: "stopped", detail: null };
    // The last words stay with a state that does not change, so a pass over an old item reads nothing more.
    if (row.state === "finished" && lastText === undefined) return { state: "finished", detail: row.detail };
    return { state: "finished", detail: lastText ? short(lastText) : await lastWords(bb, thread.id) };
  }

  /** Looks at the started items of a Crew, or at one, and saves what changed. */
  async function observe(captainId: number, itemId?: number, lastText?: string | null) {
    if (hooks.disposed()) return;
    for (const before of active(captainId).filter(row => row.thread_id && (!itemId || row.id === itemId))) {
      if (hooks.disposed() || !hooks.captain(captainId)) return;
      try {
        let row = before;
        const thread = await bb.sdk.threads.get({ threadId: row.thread_id! }).catch(error => { if (isGone(error)) return null; throw error; });
        if (!row.environment_id && thread?.environmentId) {
          db.prepare("UPDATE captain_crew SET environment_id = ? WHERE id = ?").run(thread.environmentId, row.id);
          row = readItem(row.id)!;
        }
        const card = row.kind === "card" && row.environment_id ? await hooks.lookAtCard(row.environment_id, row.project_id) : null;
        const next = card ?? await lookAtThread(row, thread, lastText);
        // A message that it has not got yet puts it to work.
        if (["finished", "asking", "ready"].includes(next.state) && !next.asksThreadId && hooks.teams.awaited(talkId(captainId), row.name)) Object.assign(next, { state: "working", detail: null });
        // A card whose thread registered no task yet has not finished anything. It waits for words.
        if (!card && row.kind === "card" && next.state === "finished") next.state = "asking";
        const threads = [...new Set([row.thread_id!, ...card?.ownerThreadId ? [card.ownerThreadId] : []])];
        const said = next.state !== row.state && NEWS[next.state] && thread && !thread.deletedAt ? (await Promise.all(threads.map(id => userSaid(id, row.heard_at)))).flat() : [];
        settle(row, next, said);
      } catch (error) { bb.log.warn(`Crew item ${before.id}: ${errorText(error)}`); }
    }
  }

  return { active, readItem, ref, request, needsOf, item, itemOf, cardItem, running, wake, waitsFor, plan, startDue, retry, join, release, observe };
}
