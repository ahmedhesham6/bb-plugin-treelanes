import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { findDispatchHolder, holdsDispatch, isGone } from "./dispatch";
import type { SetupStep } from "./setup-plan";
import { resolveStepExecution, stepExecutionSchema, type ResolvedStepExecution } from "./step-execution";
import {
  ALL, BOARD, CAPTAIN, LEAD, ORCHESTRATOR, USER,
  type NewMember, type NewMessage, type TeamMemberView, type TeamMessageView, type TeamTaskAction, type TeamTaskView, type TeamView,
} from "./team-contract";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Sdk = BbPluginApi["sdk"];
type Thread = Awaited<ReturnType<Sdk["threads"]["get"]>>;
type ListedThread = { id: string; archivedAt?: number | null; deletedAt?: number | null; environmentId: string | null; title?: string | null; status: string; hasPendingInteraction?: boolean;
  activity?: { activeWorkflowCount: number; activeBackgroundAgentCount: number; activeBackgroundCommandCount: number; activePlanModeCount: number } };

/** The step a card works on now. A team belongs to one of these and ends with it. */
export type TeamStep = { environmentId: string; stage: string; stageUpdatedAt: number; title: string;
  /** The ID of the lead's step in a Parallel Group: another name for the lead. */ leadStepId?: string; ownerThreadId: string | null; paused: boolean; planned: (Omit<NewMember, "threadId"> & { defaults: SetupStep["execution"] })[] };
type Execution = Omit<ResolvedStepExecution, "reason">;
type TeamRow = { id: number; environment_id: string; project_id: string; stage_updated_at: number; stage: string; title: string; planned_at: number | null };
type MemberRow = { id: number; team_id: number; name: string; responsibility: string; groups_json: string; thread_id: string | null;
  execution_json: string | null; status: "pending" | "starting" | "started" | "failed"; attempts: number; claimed_at: number; error: string | null;
  told_lead: number;
  /** 1 for a worker of a Parallel Group. It has its own Setup Step, receipt and retries, and is a member only to talk. */
  own_step: number; joined_at: number; left_at: number | null };
type MessageRow = { id: number; sender: string; to_json: string; text: string; reply_to: number | null; at: number };
type TaskRow = { id: number; team_id: number; title: string; detail: string | null; status: "open" | "done" | "cancelled"; assignee: string | null;
  needs_json: string; created_by: string; result: string | null; updated_at: number };

export const teamMigration = `CREATE TABLE teams (
  id INTEGER PRIMARY KEY AUTOINCREMENT, environment_id TEXT NOT NULL, project_id TEXT NOT NULL,
  stage_updated_at INTEGER NOT NULL, stage TEXT NOT NULL, title TEXT NOT NULL,
  planned_at INTEGER, created_at INTEGER NOT NULL, UNIQUE(environment_id, stage_updated_at)
);
CREATE TABLE team_members (
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL, name TEXT NOT NULL,
  responsibility TEXT NOT NULL, groups_json TEXT NOT NULL, thread_id TEXT, execution_json TEXT,
  status TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0,
  error TEXT, told_lead INTEGER NOT NULL DEFAULT 0, own_step INTEGER NOT NULL DEFAULT 0, joined_at INTEGER NOT NULL, left_at INTEGER
);
CREATE UNIQUE INDEX team_members_name_idx ON team_members(team_id, name) WHERE left_at IS NULL;
CREATE INDEX team_members_thread_idx ON team_members(thread_id);
CREATE TABLE team_messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL, sender TEXT NOT NULL,
  to_json TEXT NOT NULL, text TEXT NOT NULL, reply_to INTEGER, at INTEGER NOT NULL
);
CREATE INDEX team_messages_team_idx ON team_messages(team_id, id);
CREATE TABLE team_deliveries (
  message_id INTEGER NOT NULL, team_id INTEGER NOT NULL, recipient TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'waiting', attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL DEFAULT 0, error TEXT,
  PRIMARY KEY(message_id, recipient)
);
CREATE INDEX team_deliveries_open_idx ON team_deliveries(team_id, status);
CREATE TABLE team_tasks (
  id INTEGER PRIMARY KEY AUTOINCREMENT, team_id INTEGER NOT NULL, title TEXT NOT NULL, detail TEXT,
  status TEXT NOT NULL DEFAULT 'open', assignee TEXT, needs_json TEXT NOT NULL,
  created_by TEXT NOT NULL, result TEXT, updated_at INTEGER NOT NULL
);
CREATE INDEX team_tasks_team_idx ON team_tasks(team_id, status);`;

const TEAM_STAGES = ["tdd", "quality", "simplify", "review", "pr"];
/** The stage of the teams row that holds a Captain's own talk: with the board, the user and the threads of its Crew. */
export const CAPTAIN_STAGE = "captain";
const START_ATTEMPTS = 3;
const START_LEASE_MS = 120_000;
const SEND_ATTEMPTS = 5;
/** The wait before a failed send goes out again grows by this much each time. */
const SEND_PAUSE_MS = 30_000;
const MAX_PAUSES = 10;
const RETRY_LEASE_MS = 120_000;
const STARTS_AT_ONCE = 6;
const MAX_WAKE_LENGTH = 60_000;
export const errorText = (error: unknown) => (error instanceof Error ? error.message : String(error)).slice(0, 1000);

async function eachLimited<T>(items: readonly T[], limit: number, run: (item: T) => Promise<void>) {
  const queue = [...items];
  await Promise.all(Array.from({ length: Math.min(limit, queue.length) }, async () => {
    for (let item = queue.shift(); item !== undefined; item = queue.shift()) await run(item);
  }));
}

/** Not in the schema: a plan saved before Captains existed can have this name and must stay readable. */
export function refuseCaptainName(added: readonly Pick<NewMember, "name" | "groups">[]) {
  if (added.some(member => member.name === CAPTAIN || member.groups?.includes(CAPTAIN))) throw new Error("captain is a reserved name. Choose another name.");
}

export function createTeams(bb: BbPluginApi, db: Db, hooks: {
  /** The current step of a card, or null when it has no stage. */
  step(environmentId: string): TeamStep | null;
  /** The card a thread belongs to. It also lets a new stage worker take its ownership. */
  environmentFor(threadId: string): Promise<string>;
  /** The cards whose step this thread runs. */
  ledBy(threadId: string): string[];
  orchestrator(environmentId: string): string | null;
  /** The Captain of a card, or of its own team. item is the card's name in the Crew. */
  captain(environmentId: string): { threadId: string; paused: boolean; item: string | null; crewRules: string } | null;
  isCaptain(threadId: string): boolean;
  /** The Execution Choice the lead was started with, if the board chose one. */
  leadExecution(environmentId: string): Execution | null;
  listThreads(projectId: string, archived?: boolean): Promise<ListedThread[]>;
  retryThread(threadId: string, environmentId: string, assignment: string, eligible: () => boolean, force?: boolean): Promise<void>;
  retryState(threadId: string, assignment: string): { status: string; claimed_at: number } | undefined;
  /** Whether the board retries a failed turn by itself. */
  autoRetry(): Promise<boolean>;
  disposed(): boolean;
}) {
  // A send that a restart interrupted goes out again: the reader can drop a message number it already has.
  db.prepare("UPDATE team_deliveries SET status = 'waiting' WHERE status = 'sending'").run();

  const changed = (environmentId: string) => bb.realtime.publish("team-changed", { environmentId });
  /** Members came or went, which the board shows too. */
  const membersChanged = (environmentId: string) => { changed(environmentId); bb.realtime.publish("board-changed", { environmentId }); };
  const readTeam = db.prepare("SELECT * FROM teams WHERE environment_id = ? AND stage_updated_at = ?");
  const readMembers = db.prepare("SELECT * FROM team_members WHERE team_id = ? AND left_at IS NULL ORDER BY id");
  const stillJoined = db.prepare("SELECT 1 FROM team_members WHERE id = ? AND left_at IS NULL");
  const memberTitle = (team: TeamRow, member: MemberRow) => `Team ${member.name} [${team.environment_id}:${team.id}:${member.id}]`;

  function current(environmentId: string): { step: TeamStep; team: TeamRow | null } | null {
    const step = hooks.step(environmentId);
    return step && { step, team: (readTeam.get(environmentId, step.stageUpdatedAt) as TeamRow | undefined) ?? null };
  }
  /** The thread of the lead while a step with a team runs. */
  const leader = (environmentId: string) => { const step = hooks.step(environmentId); return step && TEAM_STAGES.includes(step.stage) ? step.ownerThreadId : null; };
  const isCurrent = (team: TeamRow) => current(team.environment_id)?.team?.id === team.id;
  const membersOf = (team: TeamRow) => readMembers.all(team.id) as MemberRow[];
  const groupsOf = (member: MemberRow) => JSON.parse(member.groups_json) as string[];

  async function ensureTeam(environmentId: string): Promise<TeamRow> {
    const now = current(environmentId);
    if (now?.team) return now.team;
    if (!now || !TEAM_STAGES.includes(now.step.stage)) throw new Error("A team works on a Setup Step after Design. This card has no such step now.");
    const { projectId } = await bb.sdk.environments.get({ environmentId });
    db.prepare("INSERT OR IGNORE INTO teams(environment_id, project_id, stage_updated_at, stage, title, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(environmentId, projectId, now.step.stageUpdatedAt, now.step.stage, now.step.title, Date.now());
    const team = current(environmentId)?.team;
    if (!team) throw new Error("The step changed. Read fresh context and try again.");
    return team;
  }

  /** Who a thread is in the team of the step that runs now. name is null for a thread that has not joined. */
  async function caller(threadId: string, environmentId?: string): Promise<{ environmentId: string; name: string | null; ended?: boolean }> {
    if (environmentId && hooks.step(environmentId)?.stage === CAPTAIN_STAGE) throw new Error("This is the talk of a Captain, not a team. Write to the Captain with treelanes_message to [\"captain\"].");
    const rows = db.prepare("SELECT t.*, m.name FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.thread_id = ? AND m.left_at IS NULL AND t.stage != ? ORDER BY t.id DESC")
      .all(threadId, CAPTAIN_STAGE) as (TeamRow & { name: string })[];
    const now = rows.filter(row => (!environmentId || row.environment_id === environmentId) && isCurrent(row));
    const homes = [...new Set([...now.map(row => row.environment_id), ...now.length ? hooks.ledBy(threadId).filter(env => TEAM_STAGES.includes(hooks.step(env)?.stage ?? "")) : []])];
    if (!environmentId && homes.length > 1) throw new Error(`This thread is in more than one team. Say which with environmentId: ${homes.map(env => `${env} (${hooks.step(env)!.title})`).join(", ")}.`);
    const [joined] = now;
    if (joined) return { environmentId: joined.environment_id, name: joined.name };
    const env = environmentId ?? await hooks.environmentFor(threadId);
    // Reading the card can enroll a fast worker of a Parallel Group.
    const enrolled = threadIdMember(env, threadId);
    if (enrolled) return { environmentId: env, name: enrolled.name };
    if (hooks.step(env)?.ownerThreadId === threadId) return { environmentId: env, name: LEAD };
    if (hooks.orchestrator(env) === threadId) return { environmentId: env, name: ORCHESTRATOR };
    // A fast worker can call a tool before the spawn response gives the board its thread ID.
    const team = current(env)?.team;
    const starting = team ? membersOf(team).filter(member => !member.thread_id && member.attempts > 0) : [];
    if (starting.length) {
      const { title } = await bb.sdk.threads.get({ threadId });
      const self = starting.find(member => memberTitle(team!, member) === title);
      if (self) {
        attach(team!, self, threadId);
        return { environmentId: env, name: self.name };
      }
    }
    return { environmentId: env, name: null, ended: rows.some(row => !environmentId || row.environment_id === environmentId) };
  }
  async function memberCaller(threadId: string, environmentId?: string) {
    const self = await caller(threadId, environmentId);
    if (self.ended) throw new Error("The step of your team ended, and its team with it. End your turn.");
    if (!self.name) throw new Error(`This thread is not in the team. Join with treelanes_team: { "add": [{ "threadId": "${threadId}", "name": "...", "responsibility": "..." }] }.`);
    return { environmentId: self.environmentId, name: self.name };
  }

  const threadIdMember = (environmentId: string, threadId: string) => {
    const team = current(environmentId)?.team;
    return team ? membersOf(team).find(member => member.thread_id === threadId) : undefined;
  };

  // ---- Members

  /** Keeps the workers of the card's Parallel Group in its team, without a message. Workers of an earlier start leave. */
  async function enroll(environmentId: string, workers: { name: string; responsibility: string; threadId: string }[]) {
    const known = workers.every(worker => threadIdMember(environmentId, worker.threadId));
    const old = (row: MemberRow) => row.own_step && !workers.some(worker => worker.threadId === row.thread_id);
    const before = current(environmentId)?.team;
    if (!current(environmentId) || (known && !(before && membersOf(before).some(old)))) return;
    const team = await ensureTeam(environmentId);
    db.transaction(() => {
      if (hooks.disposed() || !isCurrent(team)) return;
      for (const row of membersOf(team)) if (old(row)) leave(row);
      const members = membersOf(team);
      const taken = new Set([LEAD, USER, ALL, ORCHESTRATOR, CAPTAIN, BOARD, ...members.map(member => member.name), ...members.flatMap(groupsOf)]);
      for (const worker of workers.filter(worker => !members.some(member => member.thread_id === worker.threadId))) {
        const base = worker.name.slice(0, 28);
        let name = worker.name.slice(0, 32);
        for (let count = 2; taken.has(name); count++) name = `${base}-${count}`;
        taken.add(name);
        insertMember.run(team.id, name, worker.responsibility, "[]", worker.threadId, null, "started", null, Date.now());
        db.prepare("UPDATE team_members SET own_step = 1 WHERE team_id = ? AND name = ? AND left_at IS NULL").run(team.id, name);
      }
    })();
    membersChanged(environmentId);
    await deliver(team);
  }

  async function resolveExecution(environmentId: string, projectId: string, member: Pick<NewMember, "providerId" | "model" | "reasoningLevel" | "skills">,
    planned?: Pick<Execution, "providerId" | "model" | "reasoningLevel">): Promise<Execution> {
    const owner = hooks.step(environmentId)?.ownerThreadId;
    const lead = planned ?? hooks.leadExecution(environmentId) ?? (owner ? await (async () => {
      const [thread, options] = await Promise.all([bb.sdk.threads.get({ threadId: owner }), bb.sdk.threads.defaultExecutionOptions({ threadId: owner })]);
      return options?.model ? { providerId: thread.providerId, model: options.model, reasoningLevel: options.reasoningLevel } : null;
    })() : null);
    const providerId = member.providerId ?? lead?.providerId;
    if (!providerId) throw new Error("The lead has not started. Give a providerId, model and reasoningLevel.");
    let model = member.model ?? (providerId === lead?.providerId ? lead.model : undefined);
    let reasoningLevel: string | undefined = member.reasoningLevel ?? (providerId === lead?.providerId && model === lead.model ? lead.reasoningLevel ?? undefined : undefined);
    if (!model || !reasoningLevel) {
      const { models } = await bb.sdk.providers.models({ environmentId, providerId });
      const choice = model ? models.find(entry => entry.model === model || entry.id === model) : models.find(entry => entry.isDefault) ?? models[0];
      if (!choice) throw new Error(`Harness ${providerId} has no model ${model ?? "to choose"} in the live catalog.`);
      model ??= choice.model;
      reasoningLevel ??= choice.defaultReasoningEffort;
    }
    const { reason: _reason, ...resolved } = await resolveStepExecution(bb.sdk, { environmentId, projectId },
      stepExecutionSchema.parse({ providerId, model, reasoningLevel, skills: member.skills ?? [], reason: "Team Member." }));
    return resolved;
  }

  /** A plan whose members cannot run fails when it is saved, and not later when they start. */
  async function checkPlan(environmentId: string, projectId: string, steps: readonly SetupStep[]) {
    for (const [index, step] of steps.entries()) {
      if (!step.parallel) checkNames(null, step.team ?? []);
      else if (steps[index - 1]?.parallel !== step.parallel) checkNames(null, steps.filter(other => other.parallel === step.parallel).flatMap(other => other.team ?? []));
      const executionFor = batchExecution(environmentId, projectId, step.execution);
      for (const member of step.team ?? []) try { await executionFor(member); }
      catch (error) { throw new Error(`Step ${step.id}, team member ${member.name}: ${errorText(error)}`); }
    }
  }

  function checkNames(team: TeamRow | null, added: readonly Pick<NewMember, "name" | "groups">[]) {
    const members = team ? membersOf(team) : [];
    const names = [...members.map(member => member.name), ...added.map(member => member.name)];
    const twice = names.find((name, index) => names.indexOf(name) !== index);
    if (twice) throw new Error(`The team already has a member ${twice}. Choose another name.`);
    refuseCaptainName(added);
    const both = [...members.flatMap(groupsOf), ...added.flatMap(member => member.groups ?? [])].find(group => names.includes(group));
    if (both) throw new Error(`${both} is the name of a member and of a group. Choose another name.`);
  }

  function batchExecution(environmentId: string, projectId: string, planned?: SetupStep["execution"]) {
    const cache = new Map<string, Promise<Execution>>();
    return (member: Parameters<typeof resolveExecution>[2], defaults = planned) => {
      const key = JSON.stringify([member.providerId, member.model, member.reasoningLevel, member.skills, defaults]);
      if (!cache.has(key)) cache.set(key, resolveExecution(environmentId, projectId, member, defaults));
      return cache.get(key)!;
    };
  }

  const insertMember = db.prepare(`INSERT INTO team_members(team_id, name, responsibility, groups_json, thread_id, execution_json, status, error, joined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`);

  async function addMembers(environmentId: string, added: NewMember[], by: string, callerThreadId?: string) {
    const team = await ensureTeam(environmentId);
    checkNames(team, added);
    const executionFor = batchExecution(environmentId, team.project_id);
    const prepared = await Promise.all(added.map(async member => {
      if (member.threadId) {
        const thread = await bb.sdk.threads.get({ threadId: member.threadId });
        if (!thread || thread.projectId !== team.project_id || thread.archivedAt || thread.deletedAt) throw new Error(`Thread ${member.threadId} is not an open thread of this project.`);
        return { member, thread, execution: null };
      }
      return { member, thread: null, execution: await executionFor(member) };
    }));
    db.transaction(() => {
      if (!isCurrent(team)) throw new Error("The step changed. Read fresh context and try again.");
      checkNames(team, added);
      const joined = new Set(membersOf(team).map(row => row.thread_id));
      for (const { thread } of prepared) {
        if (!thread) continue;
        if (hooks.step(environmentId)?.ownerThreadId === thread.id) throw new Error("The lead is already in the team.");
        if (hooks.isCaptain(thread.id)) throw new Error("A Captain cannot be a Team Member. It writes to the lead of a card in its Crew.");
        if (joined.has(thread.id)) throw new Error(`Thread ${thread.id} is already in the team.`);
        joined.add(thread.id);
      }
      for (const { member, thread, execution } of prepared) insertMember.run(team.id, member.name, member.responsibility, JSON.stringify([...new Set(member.groups ?? [])]),
        thread?.id ?? null, execution ? JSON.stringify(execution) : null, thread ? "started" : "pending", null, Date.now());
    })();
    membersChanged(environmentId);
    for (const { member, thread } of prepared) {
      if (thread && thread.id !== callerThreadId) post(team, by, [member.name], [member.name], `You are now in this team as ${member.name}. Your responsibility: ${member.responsibility}\nRead treelanes_team for the members, the shared tasks and the talk.`);
    }
    await startMembers(team);
    await deliver(team);
    return { added: added.map(member => member.name), members: views(team, await threadsOf(team)).filter(view => added.some(member => member.name === view.name)).map(({ name, threadId, status, error }) => ({ name, threadId, status, error })) };
  }

  /** The board adds the members of the plan once, after the lead has started. */
  async function startPlanned(environmentId: string) {
    const now = current(environmentId);
    if (!now?.step.ownerThreadId || !now.step.planned.length || now.team?.planned_at || now.step.paused) return;
    const team = await ensureTeam(environmentId);
    // A revised plan can add members, or correct one that could not start. Do not start a member again after it left.
    const known = new Set((db.prepare("SELECT name FROM team_members WHERE team_id = ? AND NOT (status = 'failed' AND thread_id IS NULL)").all(team.id) as { name: string }[]).map(row => row.name));
    const executionFor = batchExecution(environmentId, team.project_id);
    const members = await Promise.all(now.step.planned.filter(member => !known.has(member.name)).map(async member => {
      try { return { member, execution: await executionFor(member, member.defaults), error: null }; }
      catch (error) { return { member, execution: null, error: errorText(error) }; }
    }));
    db.transaction(() => {
      if (hooks.disposed() || !isCurrent(team) || db.prepare("UPDATE teams SET planned_at = ? WHERE id = ? AND planned_at IS NULL").run(Date.now(), team.id).changes !== 1) return;
      for (const row of membersOf(team)) if (row.status === "failed" && !row.thread_id && members.some(({ member }) => member.name === row.name)) leave(row);
      const taken = new Set(membersOf(team).map(member => member.name));
      for (const { member, execution, error } of members) {
        if (!taken.has(member.name)) insertMember.run(team.id, member.name, member.responsibility, JSON.stringify([...new Set(member.groups ?? [])]), null,
          execution ? JSON.stringify(execution) : null, error ? "failed" : "pending", error, Date.now());
      }
    })();
    membersChanged(environmentId);
  }

  function memberPrompt(team: TeamRow, member: MemberRow, execution: Execution) {
    const others = membersOf(team).filter(other => other.id !== member.id);
    const crewRules = hooks.captain(team.environment_id)?.crewRules;
    return [
      `You are the Team Member **${member.name}** on the Setup Step "${team.title}" (stage ${team.stage}) of a Treelanes card. The lead is the Stage Owner: it submits the step's receipt.`,
      `Your responsibility: ${member.responsibility}`,
      groupsOf(member).length ? `Your groups: ${groupsOf(member).join(", ")}` : "",
      `Also in the team: lead${others.slice(0, 40).map(other => `; ${other.name} (${other.responsibility.replace(/\s+/g, " ").slice(0, 80)})`).join("")}${others.length > 40 ? `; and ${others.length - 40} more` : ""}.`,
      execution.selectedSkills.length ? `Read these skills first: ${JSON.stringify(execution.selectedSkills)}` : "",
      "Read treelanes_get_context for the Saved Task, and treelanes_team for the members, the shared tasks and the talk. Stay in the scope and allowed actions of the Saved Task.",
      "Write to any member, a group, lead, user or all with treelanes_message. It reaches their thread, also when they are idle. Each message wakes each reader and costs tokens, so write what changes their work. Share work with treelanes_team_task: create, claim, give, or let a task wait for others.",
      "The team shares this worktree: agree who edits which files. End your turn when you have nothing to do. A message, or a task that is ready for you, wakes you, so never poll or sleep. An idle member costs nothing.",
      "When your part is finished, tell the member who needs it. The board moves the card after the lead's receipt, when no member works.",
      crewRules ? `Rules of the Captain for each worker in its Crew:\n${crewRules}` : "",
      "Without these tools, use the shell: bb treelanes team | message | team-task, each with the same JSON.",
    ].filter(Boolean).join("\n");
  }

  function attach(team: TeamRow, member: MemberRow, threadId: string) {
    db.prepare("UPDATE team_members SET status = 'started', thread_id = ?, error = NULL WHERE id = ?").run(threadId, member.id);
    if (!stillJoined.get(member.id)) post(team, BOARD, [LEAD], [LEAD], `${member.name} left while its thread started. Thread ${threadId} works on; stop it if its work must end now.`);
    membersChanged(team.environment_id);
  }

  const starts = new Map<number, Promise<void>>();
  async function startMembers(team: TeamRow, force = false) {
    const running = starts.get(team.id);
    if (running) await running;
    const run = startMembersOnce(team, force).finally(() => { if (starts.get(team.id) === run) starts.delete(team.id); });
    starts.set(team.id, run);
    return run;
  }
  async function startMembersOnce(team: TeamRow, force: boolean) {
    const due = () => Date.now() - (force ? 0 : 30_000);
    const waiting = membersOf(team).filter(member => (member.status === "pending" && (!member.attempts || member.claimed_at <= due())) ||
      (member.status === "starting" && member.claimed_at <= Date.now() - START_LEASE_MS));
    if (!waiting.length) return;
    // Only an earlier attempt can leave a thread the board does not know.
    const known = waiting.some(member => member.attempts)
      ? [...await hooks.listThreads(team.project_id), ...await hooks.listThreads(team.project_id, true)] : [];
    const options = new Map<string, ReturnType<Sdk["threads"]["defaultExecutionOptions"]>>();
    await eachLimited(waiting, STARTS_AT_ONCE, async member => {
      const now = current(team.environment_id);
      if (hooks.disposed() || now?.team?.id !== team.id || now.step.paused || !member.execution_json) return;
      const title = memberTitle(team, member);
      const orphan = member.attempts ? known.find(thread => thread.title === title) : undefined;
      if (orphan) return attach(team, member, orphan.id);
      if (member.attempts >= START_ATTEMPTS) {
        db.prepare("UPDATE team_members SET status = 'failed', error = COALESCE(error, 'Its thread did not start.') WHERE id = ?").run(member.id);
        return;
      }
      if (db.prepare("UPDATE team_members SET status = 'starting', attempts = attempts + 1, claimed_at = ? WHERE id = ? AND status = ? AND attempts = ? AND left_at IS NULL")
        .run(Date.now(), member.id, member.status, member.attempts).changes !== 1) return;
      try {
        const execution = JSON.parse(member.execution_json) as Execution;
        const parentThreadId = now.step.ownerThreadId ?? hooks.orchestrator(team.environment_id);
        if (!parentThreadId) throw new Error("The lead has not started.");
        if (!options.has(parentThreadId)) options.set(parentThreadId, bb.sdk.threads.defaultExecutionOptions({ threadId: parentThreadId }));
        const source = await options.get(parentThreadId)!;
        if (hooks.disposed() || !stillJoined.get(member.id)) return;
        if (!isCurrent(team) || hooks.step(team.environment_id)?.paused) throw new Error("The step changed or paused before the member started.");
        const thread = await bb.sdk.threads.spawn({
          visibility: "visible", title, projectId: team.project_id, parentThreadId,
          // Members tell each other what matters. A notice per turn would wake the lead for every member.
          parentNotifications: "off",
          providerId: execution.providerId, model: execution.model, reasoningLevel: execution.reasoningLevel, permissionMode: source?.permissionMode ?? "auto",
          executionInputSources: { providerId: "explicit", model: "explicit", reasoningLevel: "explicit", permissionMode: "explicit" },
          environment: { type: "reuse", environmentId: team.environment_id }, prompt: memberPrompt(team, member, execution),
        });
        if (!hooks.disposed()) attach(team, member, thread.id);
      } catch (error) {
        // The response can be lost after the spawn, so the next attempt first looks for the thread.
        if (!hooks.disposed()) db.prepare("UPDATE team_members SET status = 'pending', error = ? WHERE id = ? AND status = 'starting'").run(errorText(error), member.id);
      }
    });
    changed(team.environment_id);
  }

  const leave = db.transaction((member: MemberRow) => {
    const { name, team_id: teamId } = member;
    db.prepare("UPDATE team_members SET left_at = ? WHERE id = ?").run(Date.now(), member.id);
    undelivered(db.prepare("SELECT * FROM teams WHERE id = ?").get(teamId) as TeamRow, name, db.prepare("SELECT m.id, m.sender FROM team_deliveries d JOIN team_messages m ON m.id = d.message_id WHERE d.team_id = ? AND d.recipient = ? AND d.status IN ('waiting', 'sending', 'held')")
      .all(teamId, name) as { id: number; sender: string }[], "The member left.");
    const tasks = db.prepare("SELECT id FROM team_tasks WHERE team_id = ? AND assignee = ? AND status = 'open'").all(teamId, name) as { id: number }[];
    db.prepare("UPDATE team_tasks SET assignee = NULL, updated_at = ? WHERE team_id = ? AND assignee = ? AND status = 'open'").run(Date.now(), teamId, name);
    return tasks.map(task => task.id);
  });

  async function removeMember(environmentId: string, name: string, by: string) {
    const team = current(environmentId)?.team;
    const member = team && membersOf(team).find(row => row.name === name);
    if (!member) throw new Error(`The team has no member ${name}.`);
    if (member.own_step) throw new Error(`${name} runs its own Setup Step beside this one, so it stays until the steps end.`);
    if (!member.thread_id && member.attempts) {
      // A start whose response was lost can have left a thread. The caller must hear of it.
      const orphan = (await hooks.listThreads(team.project_id)).find(thread => thread.title === memberTitle(team, member));
      if (!stillJoined.get(member.id)) throw new Error(`The team has no member ${name}.`);
      if (orphan) { attach(team, member, orphan.id); member.thread_id = orphan.id; }
    }
    const released = leave(member);
    if (by !== name && member.thread_id) post(team, by, [name], [], `${name} is no longer in the team.`);
    membersChanged(environmentId);
    return { left: name, releasedTasks: released, note: member.thread_id && by !== name ? `Thread ${member.thread_id} keeps its present turn. Stop that thread if its work must end now.` : undefined };
  }

  function changeGroups(environmentId: string, name: string, change: { join?: string[]; leave?: string[] }) {
    const team = current(environmentId)?.team;
    const member = team && membersOf(team).find(row => row.name === name);
    if (!member) throw new Error(`The team has no member ${name}.`);
    const names = membersOf(team).map(row => row.name);
    const taken = change.join?.find(group => group === CAPTAIN || names.includes(group));
    if (taken) throw new Error(`${taken} is the name of a ${taken === CAPTAIN ? "role" : "member"}. Choose another group name.`);
    const groups = [...new Set([...groupsOf(member), ...change.join ?? []])].filter(group => !change.leave?.includes(group));
    db.prepare("UPDATE team_members SET groups_json = ? WHERE id = ?").run(JSON.stringify(groups), member.id);
    changed(environmentId);
    return { name, groups };
  }

  // ---- Messages

  function post(team: TeamRow, from: string, to: string[], recipients: string[], text: string, replyTo?: number, notBefore = 0) {
    return db.transaction(() => {
      const id = Number(db.prepare("INSERT INTO team_messages(team_id, sender, to_json, text, reply_to, at) VALUES (?, ?, ?, ?, ?, ?)")
        .run(team.id, from, JSON.stringify(to), text, replyTo ?? null, Date.now()).lastInsertRowid);
      const add = db.prepare("INSERT INTO team_deliveries(message_id, team_id, recipient, next_attempt_at) VALUES (?, ?, ?, ?)");
      for (const recipient of recipients) add.run(id, team.id, recipient, notBefore);
      // An immediate message takes the waiting finishes with it. Keep the delay of a failed send.
      if (!notBefore && recipients.includes(CAPTAIN)) db.prepare("UPDATE team_deliveries SET next_attempt_at = 0 WHERE team_id = ? AND recipient = ? AND status = 'waiting' AND attempts = 0").run(team.id, CAPTAIN);
      return id;
    })();
  }

  /** In a Parallel Group each worker goes by its step ID. The Stage Owner's step ID means the lead. */
  function realName(environmentId: string, members: MemberRow[], name: string) {
    return name === hooks.step(environmentId)?.leadStepId && !members.some(member => member.name === name) ? LEAD : name;
  }

  async function send(environmentId: string, from: string, input: NewMessage) {
    const team = await ensureTeam(environmentId);
    const members = membersOf(team);
    const message = { ...input, to: input.to.map(name => realName(environmentId, members, name)) };
    const recipients = new Set<string>();
    for (const name of message.to) {
      const group = members.filter(member => groupsOf(member).includes(name));
      if (name === ALL) for (const member of [LEAD, ...members.map(member => member.name)]) recipients.add(member);
      else if (name === LEAD || name === ORCHESTRATOR || (name === CAPTAIN && hooks.captain(environmentId)) || members.some(member => member.name === name)) recipients.add(name);
      else if (group.length) for (const member of group) recipients.add(member.name);
      else if (name !== USER) throw new Error(`Nobody has the name ${name}. The message was not sent. Members: ${[LEAD, ...members.map(member => member.name)].join(", ")}. Groups: ${[...new Set(members.flatMap(groupsOf))].join(", ") || "none"}.`);
    }
    if (recipients.has(ORCHESTRATOR) && !hooks.orchestrator(environmentId)) throw new Error("This card has no orchestrator. The message was not sent.");
    recipients.delete(from);
    if (!recipients.size && !message.to.includes(USER)) throw new Error("This message has no reader but you.");
    if (message.replyTo && !db.prepare("SELECT 1 FROM team_messages WHERE id = ? AND team_id = ?").get(message.replyTo, team.id)) throw new Error(`This team has no message #${message.replyTo}.`);
    const id = post(team, from, [...new Set(message.to)], [...recipients], message.text, message.replyTo);
    changed(environmentId);
    await deliver(team);
    const rows = db.prepare("SELECT recipient, status, error FROM team_deliveries WHERE message_id = ?").all(id) as { recipient: string; status: string; error: string | null }[];
    const waitingFor = rows.filter(row => ["waiting", "sending", "held"].includes(row.status)).map(row => row.recipient);
    const failedFor = rows.filter(row => row.status === "failed").map(row => `${row.recipient}: ${row.error}`);
    return { id, sentTo: rows.filter(row => row.status === "sent").map(row => row.recipient),
      ...(waitingFor.length ? { waitingFor, note: "The board delivers it when their thread starts, or when the user resumes the card or that thread." } : {}), ...(failedFor.length ? { failedFor } : {}) };
  }

  const later = (team: TeamRow, pause: number) => setTimeout(() => void deliver(team).catch(error => bb.log.warn(`Team messages in ${team.environment_id}: ${errorText(error)}`)), pause).unref();
  /** Ends messages that cannot arrive. Their senders were told that they wait, so they hear it too. */
  function undelivered(team: TeamRow, recipient: string, rows: readonly Pick<MessageRow, "id" | "sender">[], reason: string) {
    const senders = [LEAD, ORCHESTRATOR, CAPTAIN, ...membersOf(team).map(member => member.name)].filter(name => name !== recipient);
    const fail = db.prepare("UPDATE team_deliveries SET status = 'failed', error = ? WHERE message_id = ? AND recipient = ? AND status NOT IN ('sent', 'failed')");
    const lost = rows.filter(row => fail.run(reason, row.id, recipient).changes && senders.includes(row.sender));
    for (const row of lost) post(team, BOARD, [row.sender], [row.sender], `Message #${row.id} did not reach ${recipient}: ${reason}`);
    if (lost.length) later(team, 0);
  }

  const readerPause = db.prepare("SELECT MAX(next_attempt_at) AS at FROM team_deliveries WHERE team_id = ? AND recipient = ? AND status IN ('waiting', 'held')");
  const deliveries = new Map<string, Promise<void>>();
  /** Sends each reader its waiting messages as one input. One send per reader runs at a time, so a burst wakes it once. */
  async function deliver(team: TeamRow, force = false) {
    if (hooks.disposed() || hooks.step(team.environment_id)?.paused) return;
    // After a failed send the reader's messages wait together, so they keep their order.
    const readers = db.prepare(`SELECT recipient FROM team_deliveries WHERE team_id = ? AND status IN ('waiting', 'held')
      GROUP BY recipient HAVING MAX(next_attempt_at) <= ?`).all(team.id, force ? Number.MAX_SAFE_INTEGER : Date.now()) as { recipient: string }[];
    await eachLimited(readers, STARTS_AT_ONCE * 2, async ({ recipient }) => {
      // The teams of all Crew cards and the board write to one Captain.
      const key = (recipient === CAPTAIN && hooks.captain(team.environment_id)?.threadId) || `${team.id}:${recipient}`;
      const before = deliveries.get(key);
      const run = (async () => {
        await before;
        // The send before this one can have failed. Then these messages wait with it.
        if (before && (readerPause.get(team.id, recipient) as { at: number | null }).at! > Date.now()) return;
        await deliverTo(team, recipient);
      })();
      deliveries.set(key, run);
      try { await run; } finally { if (deliveries.get(key) === run) deliveries.delete(key); }
    });
    if (readers.length) changed(team.environment_id);
  }

  async function stoppedByUser(threadId: string) {
    const events = await bb.sdk.threads.events.list({ threadId, types: ["turn/completed", "system/thread/interrupted", "client/turn/requested"], order: "desc", limit: "4" });
    const next = events.findIndex(event => event.type === "client/turn/requested");
    const ends = next < 0 ? events : events.slice(0, next);
    // A host restart interrupts a turn too. The team goes on after that; only a stop by the user holds.
    for (const event of ends) if (event.type === "system/thread/interrupted") return event.data.reason === "manual-stop";
    return ends[0]?.type === "turn/completed" && ends[0].data.status === "interrupted";
  }

  /** The messages that a send with a lost reply already gave to the reader. */
  async function arrived(threadId: string, rows: readonly MessageRow[]) {
    const [requests, queued] = await Promise.all([
      bb.sdk.threads.events.list({ threadId, types: ["client/turn/requested"], order: "desc", limit: "20" }),
      bb.sdk.threads.queuedMessages.list({ threadId }),
    ]);
    const seen = JSON.stringify([requests, queued]);
    return rows.filter(row => seen.includes(`Message #${row.id} from ${row.sender} to `));
  }

  async function deliverTo(team: TeamRow, recipient: string) {
    const member = membersOf(team).find(row => row.name === recipient);
    const step = hooks.step(team.environment_id);
    const captain = recipient === CAPTAIN && !member ? hooks.captain(team.environment_id) : null;
    // The Captain belongs to the card and can still receive a message after this step ends.
    if (!captain && !isCurrent(team)) return;
    const threadId = recipient === LEAD ? step?.ownerThreadId : recipient === ORCHESTRATOR ? hooks.orchestrator(team.environment_id) : captain?.threadId ?? member?.thread_id;
    const mark = db.prepare("UPDATE team_deliveries SET status = ?, error = ? WHERE message_id = ? AND recipient = ? AND status != 'failed'");
    let rows = db.prepare(`SELECT m.*, d.attempts FROM team_deliveries d JOIN team_messages m ON m.id = d.message_id
      WHERE d.team_id = ? AND d.recipient = ? AND d.status IN ('waiting', 'held') ORDER BY m.id`).all(team.id, recipient) as (MessageRow & { attempts: number })[];
    if (!rows.length) return;
    if (!threadId) {
      if (member?.status === "failed") undelivered(team, recipient, rows, "Its thread did not start.");
      return;
    }
    if (captain?.paused) {
      for (const row of rows) mark.run("held", null, row.id, recipient);
      return;
    }
    let batch: typeof rows = [];
    try {
      const thread = await bb.sdk.threads.get({ threadId }).catch(error => { if (isGone(error)) return null; throw error; });
      if (!thread || thread.archivedAt || thread.deletedAt) return undelivered(team, recipient, rows, "Its thread is archived or deleted.");
      const again = rows.filter(row => row.attempts);
      if (again.length) {
        const have = await arrived(threadId, again);
        for (const row of have) mark.run("sent", null, row.id, recipient);
        rows = rows.filter(row => !have.includes(row));
        if (!rows.length) return;
      }
      // A stop by the user holds until the user writes or starts that thread again.
      if (thread.status === "stopping" || (thread.status !== "active" && !rows.some(row => row.sender === USER) && await stoppedByUser(threadId))) {
        for (const row of rows) mark.run("held", null, row.id, recipient);
        return;
      }
      if (member && !stillJoined.get(member.id)) return;
      if (recipient === LEAD && hooks.step(team.environment_id)?.ownerThreadId !== threadId) return;
      if (captain) {
        const now = hooks.captain(team.environment_id);
        if (now?.threadId !== threadId || now.paused) return;
      }
      if (hooks.disposed() || (!captain && !isCurrent(team)) || hooks.step(team.environment_id)?.paused) return;
      const parts: string[] = [];
      let length = 0;
      for (const row of rows) {
        const part = `Message #${row.id} from ${row.sender} to ${(JSON.parse(row.to_json) as string[]).join(", ")}${row.reply_to ? ` (answers #${row.reply_to})` : ""}:\n${row.text}`;
        if (batch.length && length + part.length > MAX_WAKE_LENGTH) break;
        parts.push(part); batch.push(row); length += part.length;
      }
      db.transaction(() => { for (const row of batch) db.prepare("UPDATE team_deliveries SET status = 'sending', attempts = attempts + 1 WHERE message_id = ? AND recipient = ?").run(row.id, recipient); })();
      await bb.sdk.threads.send({ threadId, mode: "auto", input: [{ type: "text", mentions: [], text: `[Treelanes ${team.stage === CAPTAIN_STAGE ? `Crew of the Captain ${team.title}: you are ${recipient}` : `team: you are ${recipient}${captain?.item ? ` of the Crew item ${captain.item}` : thread.environmentId === team.environment_id ? "" : ` in the team of environmentId ${team.environment_id}`}`}]\n${parts.join("\n\n")}` }] });
      if (hooks.disposed()) return;
      db.transaction(() => { for (const row of batch) mark.run("sent", null, row.id, recipient); })();
    } catch (error) {
      if (hooks.disposed()) return;
      // A lookup can fail before the send. Count that attempt too.
      const failed = db.prepare("UPDATE team_deliveries SET attempts = ?, status = 'waiting', error = ?, next_attempt_at = ? WHERE message_id = ? AND recipient = ? AND status != 'failed'");
      const tried = batch.length ? batch : rows;
      const pause = (attempts: number) => Math.min(attempts, MAX_PAUSES) * SEND_PAUSE_MS;
      for (const row of tried) failed.run(row.attempts + 1, errorText(error), Date.now() + pause(row.attempts + 1), row.id, recipient);
      // A Captain lives for weeks, so its host can be away for longer than the attempts last. It loses no event.
      if (!captain) undelivered(team, recipient, tried.filter(row => row.attempts + 1 >= SEND_ATTEMPTS), errorText(error));
      later(team, pause(Math.max(...rows.map(row => row.attempts + 1))));
      bb.log.warn(`Team message to ${recipient} in ${team.environment_id}: ${errorText(error)}`);
      return;
    }
    if (batch.length < rows.length) await deliverTo(team, recipient);
  }

  // ---- Shared tasks

  const readTasks = (team: TeamRow) => db.prepare("SELECT * FROM team_tasks WHERE team_id = ? ORDER BY id").all(team.id) as TaskRow[];
  function taskViews(rows: TaskRow[]): TeamTaskView[] {
    const open = new Set(rows.filter(row => row.status === "open").map(row => row.id));
    return rows.map(row => {
      const needs = JSON.parse(row.needs_json) as number[];
      return { id: row.id, title: row.title, detail: row.detail, assignee: row.assignee, needs, createdBy: row.created_by, result: row.result, updatedAt: row.updated_at,
        status: row.status !== "open" ? row.status : needs.some(id => open.has(id)) ? "waiting" : row.assignee ? "claimed" : "open" };
    });
  }

  async function changeTask(environmentId: string, by: string, change: TeamTaskAction) {
    const team = await ensureTeam(environmentId);
    const members = membersOf(team);
    const names = [LEAD, USER, ...members.map(member => member.name)];
    const named = change.action === "create" ? change.for : change.action === "give" ? change.to : undefined;
    const assignee = named && realName(environmentId, members, named);
    if (assignee && !names.includes(assignee)) throw new Error(`Nobody has the name ${assignee}. Members: ${names.join(", ")}.`);
    const result = db.transaction(() => {
      const before = taskViews(readTasks(team));
      const now = Date.now();
      let id: number;
      if (change.action === "create") {
        const missing = change.needs?.find(need => !before.some(task => task.id === need));
        if (missing) throw new Error(`This team has no task #${missing}.`);
        id = Number(db.prepare("INSERT INTO team_tasks(team_id, title, detail, assignee, needs_json, created_by, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(team.id, change.title, change.detail ?? null, assignee ?? null, JSON.stringify([...new Set(change.needs ?? [])]), by, now).lastInsertRowid);
      } else {
        id = change.id;
        const task = before.find(task => task.id === id);
        if (!task) throw new Error(`This team has no task #${id}.`);
        if (["done", "cancelled"].includes(task.status)) throw new Error(`Task #${id} is already ${task.status}.`);
        if (change.action === "claim") {
          if (task.assignee && task.assignee !== by) throw new Error(`Task #${id} belongs to ${task.assignee}. Ask them, or claim another task.`);
          if (task.status === "waiting") throw new Error(`Task #${id} waits for ${task.needs.map(need => `#${need}`).join(", ")}.`);
        }
        if (change.action === "done" || change.action === "cancel") db.prepare("UPDATE team_tasks SET status = ?, result = ?, updated_at = ? WHERE id = ?")
          .run(change.action === "done" ? "done" : "cancelled", change.result ?? null, now, id);
        else db.prepare("UPDATE team_tasks SET assignee = ?, updated_at = ? WHERE id = ?").run(change.action === "claim" ? by : change.action === "give" ? assignee : null, now, id);
      }
      const after = taskViews(readTasks(team));
      const task = after.find(task => task.id === id)!;
      const tell = (to: string, from: string, text: string) => post(team, from, [to], to === USER ? [] : [to], text);
      // A task wakes its member once it can start: now, or when the last task it needs has ended.
      if (assignee && assignee !== by && task.status !== "waiting") tell(assignee, by, `Task #${id} is for you: ${task.title}${task.detail ? `\n${task.detail}` : ""}`);
      if (change.action === "cancel" && task.assignee && task.assignee !== by) tell(task.assignee, by, `Task #${id} is cancelled: ${task.title}${change.result ? `\n${change.result}` : ""}`);
      for (const ready of after.filter(next => next.assignee && next.status === "claimed" && before.find(old => old.id === next.id)?.status === "waiting")) {
        const results = ready.needs.flatMap(need => { const done = after.find(task => task.id === need); return done?.result ? [`#${need}: ${done.result.slice(0, 1500)}`] : []; });
        tell(ready.assignee!, BOARD, `Task #${ready.id} is ready for you: ${ready.title}${ready.detail ? `\n${ready.detail}` : ""}${results.length ? `\nResults it waited for:\n${results.join("\n")}` : ""}`);
      }
      return { task, open: after.filter(task => task.status === "open").map(({ id, title }) => ({ id, title })) };
    })();
    changed(environmentId);
    await deliver(team);
    return result;
  }

  // ---- State

  /** The threads of the lead and the members. A pass gives the threads it already listed. */
  async function threadsOf(team: TeamRow, listed: readonly ListedThread[] = []) {
    const ids = [hooks.step(team.environment_id)?.ownerThreadId, ...membersOf(team).map(member => member.thread_id)].filter((id): id is string => Boolean(id));
    const known = new Map(listed.map(thread => [thread.id, thread]));
    const listOpen = async () => {
      for (const thread of await hooks.listThreads(team.project_id)) known.set(thread.id, thread);
    };
    const many = ids.filter(id => !known.has(id)).length > 3;
    if (many) await listOpen();
    await eachLimited(ids.filter(id => !known.has(id)), STARTS_AT_ONCE, async id => {
      const thread: Thread | null = await bb.sdk.threads.get({ threadId: id }).catch(error => isGone(error) ? { id, status: "error", deletedAt: Date.now() } as unknown as Thread : null);
      if (thread) known.set(id, thread as ListedThread);
    });
    // If a direct read failed, check the project list before treating its thread as gone.
    if (!many && !listed.length && ids.some(id => !known.has(id))) await listOpen();
    return known;
  }
  function threadStatus(thread: ListedThread | undefined): TeamMemberView["status"] {
    if (!thread || thread.archivedAt || thread.deletedAt || thread.status === "error") return "failed";
    if (thread.hasPendingInteraction) return "waiting-for-input";
    return holdsDispatch(thread) ? "working" : "idle";
  }
  function views(team: TeamRow, threads: ReadonlyMap<string, ListedThread>): TeamMemberView[] {
    const step = hooks.step(team.environment_id);
    const lead = isCurrent(team) ? step?.ownerThreadId ?? null : null;
    const leadThread = lead ? threads.get(lead) as (ListedThread & { providerId?: string }) | undefined : undefined;
    return [{ name: LEAD, isLead: true, responsibility: "Leads the step and submits its receipt.", groups: [], threadId: lead,
      providerId: leadThread?.providerId ?? null, model: hooks.leadExecution(team.environment_id)?.model ?? null, status: lead ? threadStatus(leadThread) : "starting", error: null, joinedAt: 0 },
    ...membersOf(team).map(member => {
      const execution = member.execution_json ? JSON.parse(member.execution_json) as Execution : null;
      const thread = member.thread_id ? threads.get(member.thread_id) as (ListedThread & { providerId?: string }) | undefined : undefined;
      return { name: member.name, isLead: false, responsibility: member.responsibility, groups: groupsOf(member), threadId: member.thread_id,
        providerId: execution?.providerId ?? thread?.providerId ?? null, model: execution?.model ?? null, joinedAt: member.joined_at, error: member.error,
        status: member.status === "failed" ? "failed" as const : member.thread_id ? threadStatus(thread) : "starting" as const };
    })];
  }

  /** What the board does about a member's failed turn: it tries again, or a person must look. */
  const retryOf = (member: MemberRow, threadId: string, auto: boolean, tried = false) => retryOutcome(`member:${member.id}`, threadId, auto, tried);
  function retryOutcome(assignment: string, threadId: string, auto: boolean, tried = false): "again" | "ended" | "unknown" | "off" {
    const retry = hooks.retryState(threadId, assignment);
    if (retry?.status === "blocked") return "ended";
    // bb accepted an old retry, yet the thread still shows the failure and the board just found nothing new to retry: that turn never started.
    const old = retry && retry.claimed_at <= Date.now() - RETRY_LEASE_MS;
    if (retry?.status === "uncertain" || (old && (retry.status === "claimed" || (tried && retry.status === "sent")))) return "unknown";
    return auto ? "again" : "off";
  }

  /** Members that work now, or whose failed turn the board tries again. While one does, the step is not complete and an idle lead is not stuck. */
  async function working(environmentId: string, listed?: readonly ListedThread[]): Promise<TeamMemberView[]> {
    const team = current(environmentId)?.team;
    if (!team || !membersOf(team).length) return [];
    const auto = await hooks.autoRetry();
    const stamp = () => JSON.stringify([hooks.step(environmentId)?.ownerThreadId, membersOf(team).map(member => [member.id, member.thread_id])]);
    const before = stamp();
    const threads = await threadsOf(team, listed);
    // A member can start during the read. Its thread is then not in it.
    if (stamp() !== before) return working(environmentId);
    const retried = new Set(membersOf(team).flatMap(member => {
      // The lead knows that this member cannot go on, so nothing waits for it.
      const thread = member.thread_id && !member.own_step && !member.told_lead ? threads.get(member.thread_id) : undefined;
      return thread?.status === "error" && !thread.archivedAt && !thread.deletedAt && retryOf(member, thread.id, auto) === "again" ? [member.name] : [];
    }));
    const [lead, ...members] = views(team, threads);
    // A retry can still wake its reader. A message held by a user stop cannot.
    // Nothing starts or arrives while the card is paused, so only a turn that runs counts then.
    const stopped = hooks.step(environmentId)?.paused;
    const pending = new Set((db.prepare("SELECT DISTINCT recipient FROM team_deliveries WHERE team_id = ? AND status IN ('waiting', 'sending')")
      .all(team.id) as { recipient: string }[]).filter(() => !stopped).map(row => row.recipient));
    const unstarted = new Set(membersOf(team).filter(member => stopped && member.status === "pending").map(member => member.name));
    const live = members.filter(view => !unstarted.has(view.name)).filter(view => pending.has(view.name) || retried.has(view.name) || ["starting", "working", "waiting-for-input"].includes(view.status));
    if (lead?.threadId && pending.has(LEAD)) live.push(lead);
    if (live.length) return live;
    // The card checks its own threads for queued messages and questions. Include members in other worktrees too.
    const guests = members.flatMap(member => {
      const thread = member.threadId && threads.get(member.threadId);
      return thread && !thread.deletedAt && thread.environmentId !== environmentId && member.status !== "failed" ? [thread] : [];
    });
    const holder = await findDispatchHolder(bb.sdk, guests, null);
    return holder ? members.filter(member => member.threadId === holder.id) : [];
  }

  /** The short form for the board. It reads only the threads the board listed. */
  function cardTeam(environmentId: string, listed: ReadonlyMap<string, ListedThread>) {
    const team = current(environmentId)?.team;
    if (!team || !membersOf(team).length) return null;
    const [lead, ...members] = views(team, listed);
    const active = members.filter(view => ["starting", "working", "waiting-for-input"].includes(view.status)).length;
    return { members: members.length, working: active, waitingForTeam: lead!.status === "idle" && active > 0 };
  }

  /** The names of the Team Members of this card by thread, also of teams that ended. Threads that only joined and workers of their own step are not in it. */
  function memberNames(environmentId: string) {
    const rows = db.prepare(`SELECT m.thread_id, m.name FROM team_members m JOIN teams t ON t.id = m.team_id
      WHERE t.environment_id = ? AND m.thread_id IS NOT NULL AND m.execution_json IS NOT NULL AND m.own_step = 0`).all(environmentId) as { thread_id: string; name: string }[];
    return new Map(rows.map(row => [row.thread_id, row.name]));
  }

  function messageViews(team: TeamRow, options: { beforeMessage?: number; with?: string; limit?: number }) {
    const limit = options.limit ?? 100;
    const rows = db.prepare(`SELECT * FROM team_messages m WHERE team_id = @team AND (@before IS NULL OR id < @before) AND (@name IS NULL OR sender = @name
        OR EXISTS (SELECT 1 FROM team_deliveries d WHERE d.message_id = m.id AND d.recipient = @name) OR EXISTS (SELECT 1 FROM json_each(m.to_json) WHERE value = @name))
      ORDER BY id DESC LIMIT @limit`).all({ team: team.id, before: options.beforeMessage ?? null, name: options.with ?? null, limit: limit + 1 }) as MessageRow[];
    const page = rows.slice(0, limit).reverse();
    const open = db.prepare("SELECT message_id, recipient, status FROM team_deliveries WHERE team_id = ? AND message_id BETWEEN ? AND ? AND status != 'sent'")
      .all(team.id, page[0]?.id ?? 0, page.at(-1)?.id ?? 0) as { message_id: number; recipient: string; status: string }[];
    const names = (id: number, failed: boolean) => open.filter(row => row.message_id === id && (row.status === "failed") === failed).map(row => row.recipient);
    return { hasOlder: rows.length > limit, messages: page.map((row): TeamMessageView => ({ id: row.id, from: row.sender, to: JSON.parse(row.to_json) as string[], text: row.text,
      replyTo: row.reply_to, at: row.at, waitingFor: names(row.id, false), failedFor: names(row.id, true) })) };
  }

  async function view(environmentId: string, options: { teamId?: number; beforeMessage?: number; with?: string } = {}): Promise<TeamView> {
    const now = current(environmentId);
    const all = db.prepare("SELECT * FROM teams WHERE environment_id = ? ORDER BY id DESC").all(environmentId) as TeamRow[];
    const canStart = Boolean(now && TEAM_STAGES.includes(now.step.stage));
    // When the step cannot take a team, the newest team is what there is to read.
    const team = (options.teamId ? all.find(row => row.id === options.teamId) : now?.team ?? (canStart ? null : all[0])) ?? null;
    if (options.teamId && !team) throw new Error("This card has no such team.");
    const projectId = team?.project_id ?? all[0]?.project_id ?? (await bb.sdk.environments.get({ environmentId })).projectId;
    return { environmentId, team: team && { id: team.id, title: team.title, stage: team.stage, current: team.id === now?.team?.id },
      earlier: all.filter(row => row.id !== now?.team?.id).map(({ id, title, stage }) => ({ id, title, stage })), canStart, paused: now?.step.paused ?? false,
      members: team ? views(team, await threadsOf(team)) : [], ...(team ? messageViews(team, options) : { messages: [], hasOlder: false }),
      tasks: team ? taskViews(readTasks(team)) : [] };
  }

  /** What an agent reads: the team without the long parts it did not ask for. */
  async function agentView(threadId: string, options: { with?: string; beforeMessage?: number; messages?: number }, environmentId?: string) {
    const self = await caller(threadId, environmentId);
    const team = current(self.environmentId)?.team;
    if (team && !self.name && (await bb.sdk.threads.get({ threadId })).projectId !== team.project_id) throw new Error("This team belongs to another project.");
    if (!team) return { you: self.name, members: [], note: "This step has no team. Add members with { \"add\": [...] }; the step's worker is the lead." };
    const tasks = taskViews(readTasks(team));
    const { messages, hasOlder } = messageViews(team, { ...options, limit: options.messages ?? 20 });
    return { you: self.name, step: team.title, stage: team.stage, paused: hooks.step(self.environmentId)?.paused || undefined,
      members: views(team, await threadsOf(team)).map(({ name, status, responsibility, groups, threadId: id, model, error }) => ({ name, status, responsibility: responsibility.slice(0, 200), ...(groups.length ? { groups } : {}), threadId: id, model, ...(error ? { error } : {}) })),
      tasks: [...tasks.filter(task => !["done", "cancelled"].includes(task.status)), ...tasks.filter(task => ["done", "cancelled"].includes(task.status)).slice(-20)]
        .map(({ updatedAt: _at, result, detail, ...task }) => ({ ...task, ...(detail ? { detail: detail.slice(0, 1000) } : {}), ...(result ? { result: result.slice(0, 1000) } : {}) })),
      messages: messages.map(({ at: _at, waitingFor, failedFor, replyTo, ...message }) => ({ ...message, ...(replyTo ? { replyTo } : {}), ...(waitingFor.length ? { waitingFor } : {}), ...(failedFor.length ? { failedFor } : {}) })), hasOlder };
  }

  /** The part of board context a worker needs to know that it is in a team. */
  async function context(environmentId: string, threadId: string) {
    const now = current(environmentId);
    const members = now?.team ? membersOf(now.team) : [];
    if (!members.length && !now?.step.planned.length) return null;
    const you = (await caller(threadId, environmentId)).name;
    return { you, members: [LEAD, ...members.map(member => member.name)],
      instruction: members.some(member => member.own_step && member.thread_id === threadId) ? "You run your own step in a Parallel Group and submit its receipt. The other steps' workers are in this team; lead is the Stage Owner. Write to them with treelanes_message." : you === LEAD ? "You lead this team and submit its receipt. Read /delivery's references/team.md." : you ? "You are a Team Member. The lead submits the receipt. Do your responsibility and write to the team with treelanes_message." : "Read treelanes_team for the team of this step." };
  }

  /** One pass for a card: planned members, starts, failed members, and messages that wait. */
  async function tick(environmentId: string, options: { force?: boolean; retry?: boolean; listed?: readonly ListedThread[] } = {}) {
    if (hooks.disposed() || hooks.step(environmentId)?.paused) return;
    await startPlanned(environmentId);
    const team = current(environmentId)?.team;
    if (!team) return;
    const auto = await hooks.autoRetry();
    await startMembers(team, options.force);
    const threads = await threadsOf(team, options.listed);
    if (hooks.disposed() || !isCurrent(team)) return;
    for (const member of membersOf(team)) {
      if (member.own_step) continue;
      const thread = member.thread_id ? threads.get(member.thread_id) : undefined;
      let problem = member.status === "failed" ? `did not start: ${member.error}` : null;
      if (thread?.archivedAt || thread?.deletedAt) problem = "has an archived or deleted thread.";
      else if (thread?.status === "error" && thread.environmentId) {
        if (options.retry) await hooks.retryThread(thread.id, thread.environmentId, `member:${member.id}`, () => isCurrent(team) && !hooks.step(environmentId)?.paused &&
          stillJoined.get(member.id) !== undefined, options.force).catch(error => {
          problem = `could not retry its failed turn: ${errorText(error)}`;
        });
        if (hooks.disposed() || !isCurrent(team)) return;
        problem ??= { again: null, off: "failed, and automatic retry is off.", ended: "failed and its retries ended.", unknown: "failed, and the board does not know if its retry started." }[retryOf(member, thread.id, auto, options.retry)];
        if (problem) problem += " Read its thread, then give its work to another member or start a new one.";
      } else if (thread && thread.status !== "error" && member.told_lead && member.status === "started") db.prepare("UPDATE team_members SET told_lead = 0 WHERE id = ?").run(member.id);
      if (problem && db.prepare("UPDATE team_members SET told_lead = 1 WHERE id = ? AND told_lead = 0 AND left_at IS NULL").run(member.id).changes) {
        post(team, BOARD, [LEAD], [LEAD], `Member ${member.name} ${problem}`);
        changed(environmentId);
      }
    }
    await deliver(team, options.force);
  }

  /** The cards whose team a thread belongs to now, also when the thread is in another worktree. */
  function cardsOf(thread: { id: string; environmentId?: string | null }) {
    const rows = db.prepare("SELECT DISTINCT t.* FROM team_members m JOIN teams t ON t.id = m.team_id WHERE m.thread_id = ? AND m.left_at IS NULL AND t.stage != ?").all(thread.id, CAPTAIN_STAGE) as TeamRow[];
    const own = thread.environmentId && current(thread.environmentId)?.team ? [thread.environmentId] : [];
    return [...new Set([...own, ...rows.filter(isCurrent).map(row => row.environment_id)])];
  }

  // ---- The talk of a Captain. It uses the same saved messages and sends. Each Crew item is a member that only talks.

  const captainTeam = (id: string) => current(id)?.team ?? null;
  /** Include earlier steps with a message for the Captain, even when the card has finished. */
  const captainTeams = (id: string) => db.prepare(`SELECT t.* FROM teams t WHERE t.environment_id = ? AND
    (t.stage_updated_at = ? OR EXISTS (SELECT 1 FROM team_deliveries d WHERE d.team_id = t.id
      AND d.recipient = ? AND d.status IN ('waiting', 'held', 'sending'))) ORDER BY t.id`)
    .all(id, hooks.step(id)?.stageUpdatedAt ?? null, CAPTAIN) as TeamRow[];
  function openCaptain(id: string, projectId: string, createdAt: number, name: string) {
    db.prepare("INSERT INTO teams(environment_id, project_id, stage_updated_at, stage, title, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(id, projectId, createdAt, CAPTAIN_STAGE, name, createdAt);
  }
  function joinCaptain(id: string, name: string, threadId: string, responsibility: string) {
    const team = captainTeam(id);
    if (!team) return;
    insertMember.run(team.id, name, responsibility, "[]", threadId, null, "started", null, Date.now());
    db.prepare("UPDATE team_members SET own_step = 1 WHERE team_id = ? AND name = ? AND left_at IS NULL").run(team.id, name);
  }
  const wroteSince = (id: string, sender: string, since: number) =>
    db.prepare("SELECT 1 FROM team_messages m JOIN teams t ON t.id = m.team_id WHERE t.environment_id = ? AND m.sender = ? AND m.at >= ? LIMIT 1").get(id, sender, since) !== undefined;
  const renameCaptain = (id: string, name: string) => db.prepare("UPDATE teams SET title = ? WHERE environment_id = ?").run(name, id);
  /** The talk stays readable. What has not arrived yet does not arrive any more. */
  const endCaptain = (id: string) => db.prepare("UPDATE team_deliveries SET status = 'failed', error = 'The Captain ended.' WHERE status NOT IN ('sent', 'failed') AND team_id IN (SELECT id FROM teams WHERE environment_id = ?)").run(id);
  /** What the card wrote to this Captain and has not arrived goes back to its sender. Another Captain does not get it. */
  function leaveCaptain(id: string, name: string, environmentId: string | null) {
    const team = captainTeam(id);
    const member = team && membersOf(team).find(row => row.name === name);
    if (member) leave(member);
    if (!environmentId) return;
    for (const card of captainTeams(environmentId)) {
      if (membersOf(card).some(member => member.name === CAPTAIN)) continue;
      undelivered(card, CAPTAIN, db.prepare("SELECT m.id, m.sender FROM team_deliveries d JOIN team_messages m ON m.id = d.message_id WHERE d.team_id = ? AND d.recipient = ? AND d.status NOT IN ('sent', 'failed')").all(card.id, CAPTAIN) as MessageRow[], "The card left the Crew of its Captain.");
    }
  }
  /** True while a message to this Crew item is on its way. A message that a stop of the user holds is not. */
  const awaited = (id: string, name: string) => db.prepare("SELECT 1 FROM team_deliveries d JOIN teams t ON t.id = d.team_id WHERE t.environment_id = ? AND d.recipient = ? AND d.status IN ('waiting', 'sending')").get(id, name) !== undefined;
  /** Saves a message to the Captain. With groupMs it waits for others that come soon, and they wake the Captain once. An urgent one takes the waiting ones along. */
  function tellCaptain(id: string, from: string, text: string, groupMs = 0) {
    const team = captainTeam(id);
    if (!team) return null;
    // A message that is due already, such as a question from a pause, takes this one along and does not wait for it.
    const due = (db.prepare("SELECT MIN(next_attempt_at) AS at FROM team_deliveries WHERE team_id = ? AND recipient = ? AND status IN ('waiting', 'held') AND attempts = 0").get(team.id, CAPTAIN) as { at: number | null }).at;
    const now = Date.now();
    const at = groupMs ? due ?? now + groupMs : 0;
    const message = post(team, from, [CAPTAIN], [CAPTAIN], text, undefined, at);
    later(team, Math.max(0, at - now));
    return message;
  }
  async function deliverCaptain(id: string) { for (const team of captainTeams(id)) await deliver(team); }

  /** An accepted setup, Plan Recovery and a corrected choice restart the same step. Its team goes on. */
  const follow = (environmentId: string, from: number, to: number) => db.prepare("UPDATE OR IGNORE teams SET stage_updated_at = ?, planned_at = NULL WHERE environment_id = ? AND stage_updated_at = ?").run(to, environmentId, from);
  const threadIds = (environmentId: string) => { const team = current(environmentId)?.team; return team ? membersOf(team).flatMap(member => member.thread_id ?? []) : []; };

  /** Changes with each message to a thread. A team that talks makes progress, so its lead can be woken again. */
  const lastMessage = (environmentId: string) => { const team = current(environmentId)?.team;
    return team ? (db.prepare("SELECT MAX(message_id) AS id FROM team_deliveries WHERE team_id = ?").get(team.id) as { id: number | null }).id ?? 0 : 0; };

  return { caller, memberCaller, addMembers, removeMember, changeGroups, send, changeTask, working, cardTeam, memberNames, view, agentView, context, enroll,
    tick, cardsOf, follow, threadIds, lastMessage, checkPlan, leader, stoppedByUser, retryOutcome, resolveExecution, openCaptain, joinCaptain, renameCaptain, endCaptain, wroteSince, awaited, leaveCaptain, tellCaptain, deliverCaptain };
}
