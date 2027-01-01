import type { BbPluginApi } from "@get-bb/plugin-sdk";
import {
  CAPTAIN_CHANGED, DEFAULT_MAX_RUNNING, DOCUMENTS,
  type CaptainAction, type CaptainControl, type CaptainDocument, type CaptainRequestView, type CaptainSummary, type CaptainTalk, type CaptainTalkEntry, type CaptainView, type CrewItemView, type CrewState, type DocumentView,
} from "./captain-contract";
import { createCrew, crewMigration, startTitle, talkId, workspace, type CaptainRow, type CardLook, type CrewRow } from "./captain-crew";
import { captainRequestsMigration, createCaptainRequests } from "./captain-requests";
import { holdsDispatch, isGone } from "./dispatch";
import { CAPTAIN_STAGE, errorText, type createTeams, type TeamStep } from "./team";
import { BOARD, CAPTAIN, LEAD, type NewMessage } from "./team-contract";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type Thread = Awaited<ReturnType<BbPluginApi["sdk"]["threads"]["get"]>>;
type RequestHooks = Parameters<typeof createCaptainRequests>[2];
type ThreadRow = { id: string; title: string | null; projectId: string; environmentId: string | null; providerId: string; status: string; hasPendingInteraction?: boolean };

export const captainMigration = `CREATE TABLE captains (
  id INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT, project_id TEXT NOT NULL, name TEXT NOT NULL, purpose TEXT NOT NULL,
  max_running INTEGER NOT NULL DEFAULT ${DEFAULT_MAX_RUNNING}, paused INTEGER NOT NULL DEFAULT 0, idle_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE UNIQUE INDEX captains_thread_idx ON captains(thread_id) WHERE ended_at IS NULL;
CREATE TABLE captain_documents (
  captain_id INTEGER NOT NULL, name TEXT NOT NULL, text TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY(captain_id, name)
);
${crewMigration}
${captainRequestsMigration}`;

const START_LEASE_MS = 120_000;
const TALK_PAGE = 50;
const COLORS = 8;
const LABELS: Record<CaptainDocument, string> = { plan: "plan", rules: "rules", crewRules: "rules for the Crew" };
/** Fixed text: a Captain's opening instructions never change, so its prompt cache stays warm. */
export const CAPTAIN_INSTRUCTIONS = "You are a Treelanes Captain: a long-lived agent that directs a Crew of Worktree Cards and loose threads for the user. Before your first action, read /delivery's references/captain.md. Use treelanes_captain for the Crew, questions to the user, merge requests, your plan and the rules. Without that tool, run `bb treelanes captain '<the same JSON>'`. Write no code and run no Setup Step: each code change is a card in your Crew. Only the user merges. End your turn when you wait; the board wakes you with news, so never poll or sleep.";

export function createCaptains(bb: BbPluginApi, db: Db, hooks: Pick<RequestHooks, "pullRequest" | "headSha" | "merged"> & {
  teams: ReturnType<typeof createTeams>;
  listThreads(projectId: string, archived?: boolean): Promise<ThreadRow[]>;
  lookAtCard(environmentId: string, projectId: string): Promise<CardLook | null>;
  /** The saved part of a card, without a read of its threads. Null for a worktree with no card. */
  card(environmentId: string): { stage: string; stageLabel: string; ownerThreadId: string | null; orchestratorThreadId: string | null; execution: { providerId: string; model: string } | null } | null;
  /** Why this thread cannot be a Captain now, or null. */
  runsStep(thread: { id: string; environmentId: string | null }): string | null;
  designAccepted(environmentId: string, note: string): void;
  retryThread(threadId: string, environmentId: string, assignment: string, eligible: () => boolean): Promise<void>;
  autoRetry(): Promise<boolean>;
  disposed(): boolean;
}) {
  const { teams } = hooks;
  const open = "ended_at IS NULL AND thread_id IS NOT NULL";
  const captain = (id: number) => (db.prepare(`SELECT * FROM captains WHERE id = ? AND ${open}`).get(id) as CaptainRow | undefined) ?? null;
  const all = () => db.prepare(`SELECT * FROM captains WHERE ${open} ORDER BY id`).all() as CaptainRow[];
  const ofThread = (threadId: string) => (db.prepare(`SELECT * FROM captains WHERE thread_id = ? AND ${open}`).get(threadId) as CaptainRow | undefined) ?? null;
  /** A new Captain can use a tool before the spawn response gives the board its thread ID. */
  const isCaptain = (threadId: string, title?: string | null) => ofThread(threadId) !== null ||
    Boolean(title?.endsWith("]") && (db.prepare("SELECT * FROM captains WHERE ended_at IS NULL AND thread_id IS NULL").all() as CaptainRow[]).some(row => title === newTitle(row)));
  const newTitle = (row: Pick<CaptainRow, "id" | "name">) => `${row.name} ${startTitle(row.id)}`;
  function mine(threadId: string) {
    const row = ofThread(threadId);
    if (!row) throw new Error("This thread is no Captain.");
    return row;
  }
  const changed = (id: number) => { const row = captain(id); bb.realtime.publish(CAPTAIN_CHANGED, { threadId: row?.thread_id ?? null }); };

  function document(id: number, name: CaptainDocument): DocumentView {
    const row = db.prepare("SELECT text, revision, updated_at AS updatedAt FROM captain_documents WHERE captain_id = ? AND name = ?").get(id, name) as DocumentView | undefined;
    return row ?? { text: "", revision: 0, updatedAt: null };
  }
  /** An older revision saves nothing and returns the newer text. */
  function write(id: number, name: CaptainDocument, text: string, revision: number, byUser: boolean): DocumentView & { saved: boolean } {
    const saved = db.transaction(() => {
      if (document(id, name).revision !== revision) return false;
      db.prepare("INSERT INTO captain_documents VALUES (?, ?, ?, ?, ?) ON CONFLICT(captain_id, name) DO UPDATE SET text = excluded.text, revision = excluded.revision, updated_at = excluded.updated_at")
        .run(id, name, text, revision + 1, Date.now());
      if (byUser) teams.tellCaptain(talkId(id), BOARD, `The user changed your ${LABELS[name]}. They are now:\n${text || "(empty)"}`, 1000);
      return true;
    })();
    if (saved) changed(id);
    return { saved, ...document(id, name) };
  }

  const crew = createCrew(bb, db, {
    teams, captain, changed, listThreads: hooks.listThreads, lookAtCard: hooks.lookAtCard, retryThread: hooks.retryThread, autoRetry: hooks.autoRetry, disposed: hooks.disposed,
    crewRules: id => document(id, "crewRules").text,
    problem: (...args) => requests.problem(...args), solved: (...args) => requests.solved(...args), left: itemId => requests.withdrawItem(itemId),
  });
  const requests = createCaptainRequests(bb, db, {
    item: id => { const row = crew.readItem(id); return row ? { ...crew.ref(row), captainId: row.left_at ? null : row.captain_id, environmentId: row.environment_id } : null; },
    tell: (id, text, from) => teams.tellCaptain(talkId(id), from, text),
    changed, pullRequest: hooks.pullRequest, headSha: hooks.headSha, merged: hooks.merged, disposed: hooks.disposed,
  });

  /** What team.ts needs to treat a Captain's own talk as a team. */
  function step(id: string): TeamStep | null {
    const row = id.startsWith("captain:") ? captain(Number(id.slice(8))) : null;
    return row && { environmentId: id, stage: CAPTAIN_STAGE, stageUpdatedAt: row.created_at, title: row.name, ownerThreadId: null, paused: Boolean(row.paused), planned: [] };
  }
  /** The Captain that reads messages to "captain" of this team. */
  function reader(environmentId: string) {
    const item = environmentId.startsWith("captain:") ? null : crew.cardItem(environmentId);
    const row = item ? captain(item.captain_id) : environmentId.startsWith("captain:") ? captain(Number(environmentId.slice(8))) : null;
    return row && { threadId: row.thread_id!, paused: Boolean(row.paused), item: item?.name ?? null, crewRules: item ? document(row.id, "crewRules").text : "" };
  }

  // ---- Create, change and end

  const opening = (name: string, purpose: string) => `You are the Captain **${name}**. Your purpose, from the user:\n${purpose}\n\nRead /delivery's references/captain.md. Then save your plan, and the rules that the purpose names, with treelanes_captain, and start the work that fits your purpose. If the purpose is not clear, ask the user first.`;

  function begin(row: Pick<CaptainRow, "id" | "name">, threadId: string) {
    const started = db.transaction(() => {
      const now = Date.now();
      if (db.prepare("UPDATE captains SET thread_id = ?, idle_at = ? WHERE id = ? AND thread_id IS NULL AND ended_at IS NULL").run(threadId, now, row.id).changes !== 1) return false;
      const saved = captain(row.id)!;
      teams.openCaptain(talkId(row.id), saved.project_id, saved.created_at, saved.name);
      return true;
    })();
    if (started) void bb.sdk.threads.update({ threadId, title: row.name }).catch(error => bb.log.warn(`Title of ${threadId}: ${errorText(error)}`));
    changed(row.id);
  }
  const insert = (projectId: string, name: string, purpose: string) => Number(db.prepare("INSERT INTO captains(project_id, name, purpose, created_at) VALUES (?, ?, ?, ?)").run(projectId, name, purpose, Date.now()).lastInsertRowid);
  /** The thread of a start whose response was lost. Without one, the unused row goes away. */
  async function recoverStart(row: CaptainRow) {
    const thread = (await hooks.listThreads(row.project_id)).find(thread => thread.title === newTitle(row));
    if (thread) { begin(row, thread.id); return thread.id; }
    db.prepare("DELETE FROM captains WHERE id = ? AND thread_id IS NULL").run(row.id);
    return null;
  }

  async function create({ name, purpose, projectId, providerId, model, reasoningLevel, serviceTier }: { name: string; purpose: string; projectId: string; providerId?: string; model?: string; reasoningLevel?: string; serviceTier?: string }) {
    const id = insert(projectId, name, purpose);
    const row = { id, name };
    try {
      const chosen = Object.fromEntries(Object.entries({ providerId, model, reasoningLevel, serviceTier }).filter(([, value]) => value));
      const thread = await bb.sdk.threads.spawn({ visibility: "visible", title: newTitle(row), projectId, ...chosen,
        ...(Object.keys(chosen).length ? { executionInputSources: Object.fromEntries(Object.keys(chosen).map(key => [key, "explicit"])) } : {}),
        // A Captain writes no code, so it works in the project's own checkout and gets no Worktree Card.
        environment: await workspace(bb, projectId), prompt: opening(name, purpose) } as Parameters<typeof bb.sdk.threads.spawn>[0]);
      begin(row, thread.id);
      return { threadId: thread.id };
    } catch (error) {
      const threadId = await recoverStart({ ...row, project_id: projectId } as CaptainRow).catch(() => null);
      if (threadId) return { threadId };
      throw error;
    }
  }

  async function become(threadId: string, name: string, purpose: string) {
    const thread = await bb.sdk.threads.get({ threadId });
    if (!thread || thread.archivedAt || thread.deletedAt) throw new Error("This thread is archived or deleted.");
    const check = () => {
      if (ofThread(threadId)) throw new Error("This thread is already a Captain.");
      const item = crew.itemOf({ id: threadId });
      if (item) throw new Error(`This thread is in the Crew of the Captain ${captain(item.captain_id)?.name}. It must leave that Crew first.`);
      const reason = hooks.runsStep({ id: threadId, environmentId: thread.environmentId });
      if (reason) throw new Error(reason);
    };
    check();
    db.transaction(() => {
      check();
      const id = insert(thread.projectId, name, purpose);
      begin({ id, name }, threadId);
      teams.tellCaptain(talkId(id), BOARD, opening(name, purpose));
    })();
  }

  function set(row: CaptainRow, input: { name?: string; purpose?: string; maxRunning?: number; paused?: boolean }, byUser: boolean) {
    db.transaction(() => {
      db.prepare("UPDATE captains SET name = ?, purpose = ?, max_running = ?, paused = ? WHERE id = ?")
        .run(input.name ?? row.name, input.purpose ?? row.purpose, input.maxRunning ?? row.max_running, Number(input.paused ?? row.paused), row.id);
      if (input.name) teams.renameCaptain(talkId(row.id), input.name);
      const news = [input.purpose && input.purpose !== row.purpose ? `Your purpose is now: ${input.purpose}` : "", input.maxRunning && input.maxRunning !== row.max_running ? `At most ${input.maxRunning} Crew items run at once now.` : ""].filter(Boolean);
      if (byUser && news.length) teams.tellCaptain(talkId(row.id), BOARD, `The user changed your settings. ${news.join(" ")}`, 1000);
    })();
    if (input.name) void bb.sdk.threads.update({ threadId: row.thread_id!, title: input.name }).catch(error => bb.log.warn(`Title of ${row.thread_id}: ${errorText(error)}`));
    changed(row.id);
    return tick(row.id);
  }

  /** The thread stays. Its Crew works on and belongs to the user again. */
  async function end(row: CaptainRow) {
    const ended = db.transaction(() => {
      requests.endAll(row.id);
      for (const item of crew.active(row.id)) crew.release(item);
      teams.endCaptain(talkId(row.id));
      return db.prepare("UPDATE captains SET ended_at = ? WHERE id = ? AND ended_at IS NULL").run(Date.now(), row.id).changes === 1;
    })();
    if (ended) bb.realtime.publish(CAPTAIN_CHANGED, { threadId: row.thread_id });
  }

  // ---- One pass

  const passes = new Map<number, { running: Promise<void>; next: Promise<void> | null }>();
  /** One pass per Captain at a time. Calls during a pass share the one after it. */
  function tick(id: number): Promise<void> {
    const pass = passes.get(id);
    if (pass) return pass.next ??= pass.running.then(() => tick(id));
    const running = tickOnce(id).catch(error => bb.log.error(`Captain ${id}: ${errorText(error)}`)).finally(() => passes.delete(id));
    passes.set(id, { running, next: null });
    return running;
  }
  async function tickOnce(id: number) {
    if (hooks.disposed()) return;
    const row = captain(id);
    if (!row) return;
    const thread = await bb.sdk.threads.get({ threadId: row.thread_id! }).catch(error => { if (isGone(error)) return null; throw error; });
    if (!thread || thread.archivedAt || thread.deletedAt) return end(row);
    if (thread.status === "error") { if (!row.paused) await recoverTurn(row, thread); }
    else requests.solved(id, "turn");
    await crew.observe(id);
    await requests.observe(id);
    await crew.startDue(id);
    await deliver(id);
  }
  /** A card's message waits in the card's own team while the Captain is paused or stopped. */
  async function deliver(id: number) {
    await teams.deliverCaptain(talkId(id));
    for (const item of crew.active(id)) if (item.kind === "card" && item.environment_id) await teams.deliverCaptain(item.environment_id);
  }
  async function recoverTurn(row: CaptainRow, thread: Thread) {
    const assignment = `captain:${row.id}:${row.idle_at}`;
    const auto = await hooks.autoRetry();
    if (auto) await hooks.retryThread(thread.id, thread.environmentId!, assignment, () => captain(row.id)?.idle_at === row.idle_at && !captain(row.id)!.paused);
    const outcome = teams.retryOutcome(assignment, thread.id, auto, true);
    if (outcome === "again") { setTimeout(() => void tick(row.id), 31_000).unref(); return; }
    requests.problem(row.id, "turn", `${row.name} stopped with an error`, outcome === "off" ? "Its turn failed, and automatic retry is off. Write to it to let it go on." : "Its turn failed and the board's retries did not help. Read the error in this thread, then write to it to let it go on.");
  }
  async function tickAll() {
    for (const row of db.prepare("SELECT * FROM captains WHERE ended_at IS NULL AND thread_id IS NULL AND created_at <= ?").all(Date.now() - START_LEASE_MS) as CaptainRow[]) {
      await recoverStart(row).catch(error => bb.log.warn(`Captain ${row.id}: ${errorText(error)}`));
    }
    await Promise.all(all().map(row => tick(row.id)));
  }

  /** A thread of a Captain or of its Crew changed. lastText is the end of a turn that just ended. */
  async function onThread(thread: { id: string; title?: string | null; projectId?: string; environmentId?: string | null }, event: "active" | "idle" | "failed" | "gone" | "asks", lastText?: string | null) {
    const own = ofThread(thread.id);
    if (own) {
      if (event === "idle") db.prepare("UPDATE captains SET idle_at = ? WHERE id = ?").run(Date.now(), own.id);
      changed(own.id);
      if (event === "failed" || event === "gone") return tick(own.id);
      if (event === "asks") return;
      requests.solved(own.id, "turn");
      return deliver(own.id);
    }
    const item = crew.itemOf(thread);
    if (!item) return;
    if (event === "active" && item.state === "working") return changed(item.captain_id);
    await crew.observe(item.captain_id, item.id, event === "idle" && item.thread_id === thread.id ? lastText : undefined);
    changed(item.captain_id);
    await crew.startDue(item.captain_id);
  }
  /** bb has no event for an answered question or approval, so the next thing that the thread does shows it. */
  async function onProgress(thread: { id: string }) {
    const item = db.prepare("SELECT id, captain_id FROM captain_crew WHERE asks_thread_id = ? AND left_at IS NULL").get(thread.id) as Pick<CrewRow, "id" | "captain_id"> | undefined;
    if (item) await crew.observe(item.captain_id, item.id);
  }
  /** A card moved. */
  async function onCard(environmentId: string) {
    const item = crew.cardItem(environmentId);
    if (!item) return;
    try {
      await crew.observe(item.captain_id, item.id);
      await requests.observe(item.captain_id);
      await crew.startDue(item.captain_id);
    } catch (error) { bb.log.error(`Crew item ${item.id}: ${errorText(error)}`); }
  }

  // ---- Talk

  async function message(row: CaptainRow, to: string[], text: string) {
    const items = [...new Set(to)].map(name => crew.item(row.id, name));
    const waiting = items.find(item => !item.thread_id);
    if (waiting) throw new Error(`${waiting.name} has not started, so nobody got this message. ${crew.waitsFor(waiting) ?? ""}`.trim());
    crew.wake(row, items);
    const results = [];
    for (const item of items) {
      // The lead has its own thread while a step runs. In Design, between steps and after the task the orchestrator answers.
      const leader = item.kind === "card" && item.environment_id ? teams.leader(item.environment_id) : null;
      const lead = leader !== null && leader !== item.thread_id;
      results.push({ item: item.name, reader: lead ? LEAD : item.kind === "card" ? "orchestrator" : "thread",
        ...(lead ? await teams.send(item.environment_id!, CAPTAIN, { to: [LEAD], text }) : await teams.send(talkId(row.id), CAPTAIN, { to: [item.name], text })) });
    }
    return results;
  }
  /** A Crew thread that writes to its Captain. Null when the message is for its card's team. */
  async function fromCrew(threadId: string, input: NewMessage) {
    if (input.to.length !== 1 || input.to[0] !== CAPTAIN) return null;
    const item = crew.itemOf(await bb.sdk.threads.get({ threadId }));
    return item?.thread_id === threadId ? teams.send(talkId(item.captain_id), item.name, input) : null;
  }

  async function take(row: CaptainRow, threadId: string, name: string, title?: string) {
    const given = await bb.sdk.threads.get({ threadId });
    if (!given || given.archivedAt || given.deletedAt) throw new Error("This thread is archived or deleted.");
    if (ofThread(threadId)) throw new Error("A Captain cannot be in a Crew.");
    const card = given.environmentId ? hooks.card(given.environmentId) : null;
    const thread = card?.orchestratorThreadId && card.orchestratorThreadId !== threadId ? await bb.sdk.threads.get({ threadId: card.orchestratorThreadId }) : given;
    crew.join(row, name, title ?? given.title ?? name, card ? "card" : "thread", thread);
    await crew.observe(row.id, crew.item(row.id, name).id);
    return { item: name, kind: card ? "card" : "thread", state: crew.item(row.id, name).state };
  }

  async function act(threadId: string, input: CaptainAction): Promise<unknown> {
    const row = mine(threadId);
    switch (input.action) {
      case "read": return agentView(row, input.messages ?? 10);
      case "start": return { items: await crew.plan(row, input.items), running: crew.running(row.id), limit: row.max_running, ...(row.paused ? { note: "You are paused. Nothing starts until the user resumes you." } : {}) };
      case "take": return take(row, input.threadId, input.name, input.title);
      case "release": { const item = crew.item(row.id, input.item); crew.release(item); await crew.startDue(row.id); return { released: item.name, note: item.thread_id ? `Thread ${item.thread_id} works on for the user.` : "It had not started and is cancelled." }; }
      case "retry": await crew.retry(row.id, input.item); return { item: input.item, state: crew.item(row.id, input.item).state };
      case "message": return message(row, input.to, input.text);
      case "accept_design": {
        const item = crew.item(row.id, input.item);
        const card = item.environment_id ? hooks.card(item.environment_id) : null;
        if (item.kind !== "card" || card?.stage !== "design") throw new Error(`${item.name} is not in Design, so there is no design to accept.`);
        db.transaction(() => {
          db.prepare("UPDATE captain_crew SET design_json = ? WHERE id = ?").run(JSON.stringify({ source: input.source, at: Date.now() }), item.id);
          hooks.designAccepted(item.environment_id!, `The Captain ${row.name} accepted the design. Source: ${input.source}`.slice(0, 500));
        })();
        crew.wake(row, [item]);
        const sent = await teams.send(talkId(row.id), CAPTAIN, { to: [item.name], text: `I accept this design for the user. Source: ${input.source}\nSave this as a confirmation in the task, then submit the Design receipt.` });
        changed(row.id);
        return { accepted: item.name, message: sent };
      }
      case "ask": return requests.ask(row.id, { title: input.title, body: input.body, options: input.options ?? [], itemId: input.item ? crew.item(row.id, input.item).id : undefined });
      case "request_merge": return requests.requestMerge(row.id, crew.item(row.id, input.item).id, input.body);
      case "withdraw": return requests.withdraw(row.id, input.request);
      case "write": return write(row.id, input.document, input.text, input.revision, false);
    }
  }

  /** What the user does, also through an agent that the user asked. That agent is not a Captain. */
  async function control(input: CaptainControl, from: { threadId: string | null; projectId: string | null }) {
    // The limit, the pause and the purpose are how the user holds a Captain. A Captain that changes them, or makes another Captain, is held by nothing.
    if (from.threadId && isCaptain(from.threadId)) throw new Error("A Captain cannot create, change or end a Captain. The user does this in the app.");
    if (input.action === "create") {
      const projectId = input.projectId ?? from.projectId;
      if (!projectId) throw new Error("Give a projectId.");
      return create({ ...input, projectId });
    }
    const threadId = input.threadId ?? from.threadId;
    if (!threadId) throw new Error("Give a threadId.");
    if (input.action === "become") { await become(threadId, input.name, input.purpose); return { captain: input.name, threadId }; }
    const row = mine(threadId);
    if (input.action === "end") { await end(row); return { ended: row.name, note: "The thread stays. Its Crew works on for the user." }; }
    await set(row, input, false);
    const now = captain(row.id)!;
    return { name: now.name, purpose: now.purpose, maxRunning: now.max_running, paused: Boolean(now.paused) };
  }

  // ---- Views

  const threadState = (thread: { status: string; hasPendingInteraction?: boolean } | null | undefined): CaptainSummary["status"] => !thread || thread.status === "error" ? "failed"
    : thread.hasPendingInteraction ? "waiting-for-input" : holdsDispatch(thread as never) ? "working" : "idle";
  const openRequests = (id: number): CaptainRequestView[] => [...requests.open(id), ...crew.active(id).filter(item => item.asks_thread_id).map((item): CaptainRequestView => ({
    id: -item.id, kind: "thread", item: { ...crew.ref(item), threadId: item.asks_thread_id }, title: `${item.title} asks in its thread`, body: item.detail ?? "", options: [], pullRequest: null,
    status: "open", answer: null, note: null, createdAt: item.state_at, endedAt: null,
  }))].sort((a, b) => a.createdAt - b.createdAt);
  async function summary(row: CaptainRow): Promise<Omit<CaptainSummary, "crew">> {
    const thread = await bb.sdk.threads.get({ threadId: row.thread_id! }).catch(() => null);
    const open = openRequests(row.id);
    return { id: row.id, threadId: row.thread_id!, projectId: row.project_id, name: row.name, color: (row.id - 1) % COLORS, paused: Boolean(row.paused),
      status: threadState(thread as never), needsYou: open.length, oldestRequest: open[0]?.title ?? null };
  }
  /** A click on a card opens the worker of its step. */
  const openThread = (item: CrewRow) => (item.kind === "card" && item.environment_id ? hooks.card(item.environment_id)?.ownerThreadId : null) ?? item.thread_id;
  const list = async () => ({ captains: await Promise.all(all().map(async (row): Promise<CaptainSummary> => ({ ...await summary(row), crew: crew.active(row.id).map(item => ({
    id: item.id, name: item.name, title: item.title, kind: item.kind, state: item.state, threadId: openThread(item), environmentId: item.environment_id, projectId: item.project_id })) }))) });

  async function items(row: CaptainRow): Promise<CrewItemView[]> {
    const rows = crew.active(row.id);
    const [projects, threads] = await Promise.all([bb.sdk.projects.list({ includePersonal: true }),
      Promise.all([...new Set(rows.filter(item => item.thread_id).map(item => item.project_id))].map(id => hooks.listThreads(id))).then(lists => new Map(lists.flat().map(thread => [thread.id, thread])))]);
    const names = new Map(projects.map(project => [project.id, project.name]));
    return rows.map(item => {
      const card = item.kind === "card" && item.environment_id ? hooks.card(item.environment_id) : null;
      const team = card ? teams.cardTeam(item.environment_id!, threads as never) : null;
      const choice = card?.execution ?? crew.request(item);
      return { id: item.id, name: item.name, title: item.title, kind: item.kind, state: item.state, detail: crew.waitsFor(item) ?? item.detail, needs: crew.needsOf(item).flatMap(id => crew.readItem(id)?.name ?? []),
        projectId: item.project_id, projectName: names.get(item.project_id) ?? "Unknown project", threadId: openThread(item), environmentId: item.environment_id, stage: card?.stageLabel ?? null,
        team: team && { members: team.members, working: team.working }, designAccepted: item.design_json ? JSON.parse(item.design_json) : null,
        providerId: choice.providerId ?? (item.thread_id ? threads.get(item.thread_id)?.providerId : null) ?? null, model: choice.model ?? null,
        pullRequest: item.pull_request_json ? JSON.parse(item.pull_request_json) : null, updatedAt: item.state_at };
    });
  }
  async function view(threadId: string): Promise<CaptainView | null> {
    const row = ofThread(threadId);
    if (!row) return null;
    return { ...await summary(row), purpose: row.purpose, maxRunning: row.max_running, running: crew.running(row.id), requests: openRequests(row.id), crew: await items(row),
      documents: Object.fromEntries(DOCUMENTS.map(name => [name, document(row.id, name)])) as CaptainView["documents"] };
  }

  type MessageRow = { id: number; sender: string; to_json: string; text: string; at: number; item_id: number | null };
  function talk(id: number, cursor?: number, limit = TALK_PAGE): CaptainTalk {
    const row = db.prepare("SELECT * FROM captains WHERE id = ?").get(id) as CaptainRow | undefined;
    if (!row) throw new Error("There is no such Captain.");
    const before = cursor ?? Number.MAX_SAFE_INTEGER;
    // An answer of the user shows with its question, and news of the board as an update line.
    const messages = db.prepare(`SELECT m.id, m.sender, m.to_json, m.text, m.at, w.id AS item_id FROM team_messages m JOIN teams t ON t.id = m.team_id
        LEFT JOIN captain_crew w ON w.captain_id = @id AND w.joined_at <= m.at AND (w.left_at IS NULL OR w.left_at >= m.at) AND (w.name = m.sender OR (m.sender = 'captain' AND w.name = json_extract(m.to_json, '$[0]')))
      WHERE t.environment_id = @talk AND m.sender NOT IN ('board', 'user') AND m.at < @before
      UNION ALL SELECT m.id, m.sender, m.to_json, m.text, m.at, w.id FROM captain_crew w JOIN teams t ON t.environment_id = w.environment_id JOIN team_messages m ON m.team_id = t.id
      WHERE w.captain_id = @id AND w.kind = 'card' AND m.at >= w.joined_at AND (w.left_at IS NULL OR m.at <= w.left_at) AND m.at < @before
        AND (m.sender = 'captain' OR EXISTS (SELECT 1 FROM json_each(m.to_json) WHERE value = 'captain'))
      ORDER BY 5 DESC LIMIT @limit`).all({ id, talk: talkId(id), before, limit: limit + 1 }) as MessageRow[];
    const events = db.prepare("SELECT * FROM captain_events WHERE captain_id = ? AND at < ? ORDER BY at DESC, id DESC LIMIT ?").all(id, before, limit + 1) as { id: number; crew_id: number; state: CrewState; detail: string | null; at: number }[];
    const itemRef = (itemId: number | null) => { const item = itemId ? crew.readItem(itemId) : undefined; return item ? { ...crew.ref(item), threadId: openThread(item) } : null; };
    const waits = db.prepare("SELECT recipient, status FROM team_deliveries WHERE message_id = ? AND status != 'sent'");
    const entries: CaptainTalkEntry[] = [
      ...messages.map((row): CaptainTalkEntry => {
        const late = waits.all(row.id) as { recipient: string; status: string }[];
        return { type: "message", id: `m${row.id}`, at: row.at, from: row.sender, to: JSON.parse(row.to_json) as string[], item: itemRef(row.item_id), text: row.text,
          waitingFor: late.filter(row => row.status !== "failed").map(row => row.recipient), failedFor: late.filter(row => row.status === "failed").map(row => row.recipient) };
      }),
      ...events.map((event): CaptainTalkEntry => ({ type: "update", id: `e${event.id}`, at: event.at, text: "", items: [{ item: itemRef(event.crew_id)!, state: event.state, detail: event.detail }] })),
      ...requests.page(id, before, limit + 1).map((request): CaptainTalkEntry => ({ type: "request", id: `r${request.id}`, at: request.createdAt, request })),
    ].sort((a, b) => b.at - a.at);
    // Entries of one moment stay on one page, because the cursor is a time.
    let end = Math.min(limit, entries.length);
    while (end < entries.length && entries[end]!.at === entries[end - 1]!.at) end++;
    const page = entries.slice(0, end).reverse();
    const grouped: CaptainTalkEntry[] = [];
    for (const entry of page) {
      const last = grouped.at(-1);
      if (entry.type === "update" && last?.type === "update" && last.items[0]!.state === entry.items[0]!.state) last.items.push(...entry.items);
      else grouped.push(entry);
    }
    for (const entry of grouped) if (entry.type === "update") entry.text = updateText(entry.items);
    return { entries: grouped, cursor: end < entries.length ? page[0]!.at : null };
  }
  const WORDS: Partial<Record<CrewState, string>> = { finished: "finished", merged: "merged", ready: "ready to merge", failed: "failed", stopped: "stopped", asking: "asked something" };
  function updateText(items: Extract<CaptainTalkEntry, { type: "update" }>["items"]) {
    const [{ item, state }] = items as [typeof items[number]];
    if (items.length === 1) return `${item.title} ${WORDS[state] ?? state}`;
    const noun = items.every(entry => entry.item.kind === "card") ? "cards" : items.every(entry => entry.item.kind === "thread") ? "threads" : "Crew items";
    return `${items.length} ${noun} ${WORDS[state] ?? state}`;
  }

  async function agentView(row: CaptainRow, messages: number) {
    const now = (await view(row.thread_id!))!;
    return { name: now.name, purpose: now.purpose, paused: now.paused || undefined, running: now.running, limit: now.maxRunning,
      crew: now.crew.map(({ name, title, kind, state, detail, needs, projectName, threadId, environmentId, stage, team, model, pullRequest, designAccepted }) => ({ name, title, kind, state, ...(detail ? { detail } : {}), ...(needs.length ? { needs } : {}),
        project: projectName, threadId, environmentId, ...(stage ? { stage } : {}), ...(team ? { team } : {}), model, ...(pullRequest ? { pullRequest } : {}), ...(designAccepted ? { designAccepted: true } : {}) })),
      openRequests: now.requests.map(({ id, kind, title, item, note }) => ({ ...(id > 0 ? { id } : {}), kind, title, ...(item ? { item: item.name } : {}), ...(note ? { note } : {}) })),
      plan: now.documents.plan, rules: now.documents.rules, crewRules: now.documents.crewRules,
      talk: messages ? talk(row.id, undefined, messages).entries : [] };
  }

  /** The part of board context that a worker in a Crew reads. */
  function context(environmentId: string | null, threadId?: string) {
    const item = (environmentId ? crew.cardItem(environmentId) : null) ?? (threadId ? crew.itemOf({ id: threadId }) : null);
    const row = item && captain(item.captain_id);
    if (!row) return null;
    return { name: row.name, item: item.name, ...(document(row.id, "crewRules").text ? { crewRules: document(row.id, "crewRules").text } : {}),
      ...(item.design_json ? { designAccepted: JSON.parse(item.design_json) as { source: string; at: number } } : {}),
      instruction: "This work is in the Crew of a Captain, who directs it for the user. Follow crewRules. Write to the Captain with treelanes_message to [\"captain\"]. In Design the Captain answers in place of the user: read /delivery's references/captain.md, In a Crew." };
  }
  /** The first words of a step's prompt. Empty for a card in no Crew, whose prompt does not change. */
  function stageNote(environmentId: string) {
    const crew = context(environmentId);
    return crew ? `This card is the item ${crew.item} in the Crew of the Captain ${crew.name}.${crew.crewRules ? ` Rules of the Captain for each worker in its Crew:\n${crew.crewRules}` : ""}\n` : "";
  }
  function refuse(threadId: string) {
    if (isCaptain(threadId)) throw new Error("A Captain runs no Setup Step. Start a card in your Crew with treelanes_captain.");
  }
  /** The mode of a card that a Captain started, or undefined for other cards. */
  async function mode(threadId: string) {
    const item = crew.itemOf(await bb.sdk.threads.get({ threadId }));
    return item?.kind === "card" && item.attempts ? crew.request(item).mode ?? "swarm" : undefined;
  }

  const row = (id: number) => { const found = captain(id); if (!found) throw new Error("This Captain ended."); return found; };
  const rpc = {
    getCaptains: () => list(),
    getCaptain: ({ threadId }: { threadId: string }) => view(threadId),
    getCaptainTalk: async ({ captainId, cursor }: { captainId: number; cursor?: number }) => talk(captainId, cursor),
    createCaptain: create,
    turnIntoCaptain: async ({ threadId, name, purpose }: { threadId: string; name: string; purpose: string }) => { await become(threadId, name, purpose); return { ok: true as const }; },
    updateCaptain: async ({ captainId, ...input }: { captainId: number; name?: string; purpose?: string; maxRunning?: number; paused?: boolean }) => { await set(row(captainId), input, true); return { ok: true as const }; },
    endCaptain: async ({ captainId }: { captainId: number }) => { await end(row(captainId)); return { ok: true as const }; },
    saveCaptainRules: async ({ captainId, document, text, revision }: { captainId: number; document: "rules" | "crewRules"; text: string; revision: number }) => write(row(captainId).id, document, text, revision, true),
    changeCrewItem: async ({ captainId, itemId, change }: { captainId: number; itemId: number; change: "release" | "retry" }) => {
      const item = crew.active(row(captainId).id).find(item => item.id === itemId);
      if (!item) throw new Error("This item left the Crew.");
      if (change === "retry") await crew.retry(captainId, item.name);
      else {
        crew.release(item);
        teams.tellCaptain(talkId(captainId), BOARD, `The user took ${item.name} out of your Crew. ${item.thread_id ? "Its work goes on for the user." : "It had not started and is cancelled."}`, 1000);
        await crew.startDue(captainId);
      }
      return { ok: true as const };
    },
    answerCaptainRequest: ({ requestId, ...answer }: { requestId: number; option?: number; text?: string }) => requests.answer(requestId, answer),
    dismissCaptainRequest: ({ requestId }: { requestId: number }) => requests.dismiss(requestId),
    mergeCaptainRequest: ({ requestId, ...seen }: { requestId: number; number: number; headSha: string }) => requests.merge(requestId, seen),
  };

  return { rpc, act, control, step, reader, isCaptain, refuse, context, stageNote, mode, fromCrew, tickAll, onThread, onProgress, onCard };
}
