import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import type { CaptainRequestView, CrewRef } from "./captain-contract";
import { pullRequestSchema } from "./captain-crew";
import { errorText } from "./team";

type Db = ReturnType<BbPluginApi["storage"]["database"]>;
type RequestRow = { id: number; captain_id: number; crew_id: number | null; kind: "question" | "merge" | "problem"; title: string; body: string; options_json: string;
  pull_request_json: string | null; status: CaptainRequestView["status"]; answer: string | null; note: string | null; claim: number; claimed_at: number; created_at: number; ended_at: number | null };
type Options = CaptainRequestView["options"];
/** accepted is false when something else ended or changed the request first. request is then what counts. */
type Settled = { accepted: boolean; request: CaptainRequestView };
/** A row of bb--github-pr-status. */
type PullRequest = NonNullable<CaptainRequestView["pullRequest"]>;
type PullRequestRow = { outcome: "available"; pullRequest: Record<string, unknown> } | { outcome: "absent" } | { outcome: "unavailable"; message: string };

export const captainRequestsMigration = `CREATE TABLE captain_requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT, captain_id INTEGER NOT NULL, crew_id INTEGER, kind TEXT NOT NULL, problem_key TEXT,
  title TEXT NOT NULL, body TEXT NOT NULL, options_json TEXT NOT NULL DEFAULT '[]', pull_request_json TEXT,
  status TEXT NOT NULL DEFAULT 'open', answer TEXT, note TEXT,
  claim INTEGER NOT NULL DEFAULT 0, claimed_at INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, ended_at INTEGER
);
CREATE INDEX captain_requests_time_idx ON captain_requests(captain_id, created_at);
CREATE UNIQUE INDEX captain_requests_problem_idx ON captain_requests(captain_id, problem_key);
CREATE UNIQUE INDEX captain_requests_merge_idx ON captain_requests(crew_id) WHERE kind = 'merge' AND status IN ('open', 'merging');`;

const mergeSchema = pullRequestSchema.omit({ mergeability: true });
/** What GitHub and the worktree say now. unknown: a read failed, which says nothing about the pull request. */
type Look = { state: "draft" | "open" | "merged" | "closed"; pullRequest: PullRequest } | { state: "absent" } | { state: "unknown"; /** For the user only. It can hold the words of GitHub, so no error or log gets it. */ reason: string };
const METHODS = ["merge", "squash", "rebase"] as const;
/** What GitHub says, and with it merges nothing, when the repository does not allow a method. The RPC names no allowed methods. */
const OTHER_METHOD = /\b(?:merge commits|squash merges|rebase merges) are not allowed\b/i;
/** Longer than one merge call of bb (90 s) with the reads around it. */
const MERGE_LEASE_MS = 5 * 60_000;

export function createCaptainRequests(bb: BbPluginApi, db: Db, hooks: {
  /** An item of a Crew. captainId is null after it left. */
  item(itemId: number): (CrewRef & { captainId: number | null; environmentId: string | null }) | null;
  /** Saves a message to the Captain in the caller's transaction. */
  tell(captainId: number, text: string, from: "user" | "board"): void;
  changed(captainId: number): void;
  /** The pull request of a worktree, read from GitHub now. */
  pullRequest(environmentId: string): Promise<PullRequestRow>;
  /** The head commit of a worktree, or null when it cannot be read. */
  headSha(environmentId: string): Promise<string | null>;
  /** Moves the card to Done. */
  merged(environmentId: string): unknown;
  disposed(): boolean;
}) {
  const find = db.prepare("SELECT * FROM captain_requests WHERE id = ?");
  function read(id: number) {
    const row = find.get(id) as RequestRow | undefined;
    if (!row) throw new Error(`There is no request #${id}.`);
    return row;
  }
  function view(row: RequestRow): CaptainRequestView {
    const item = row.crew_id === null ? null : hooks.item(row.crew_id);
    return {
      id: row.id, kind: row.kind, item: item && { id: item.id, name: item.name, title: item.title, kind: item.kind, threadId: item.threadId },
      title: row.title, body: row.body, options: JSON.parse(row.options_json) as Options,
      pullRequest: row.pull_request_json ? JSON.parse(row.pull_request_json) as CaptainRequestView["pullRequest"] : null,
      status: row.status, answer: row.answer, note: row.note, createdAt: row.created_at, endedAt: row.ended_at,
    };
  }
  const settled = (accepted: boolean, id: number): Settled => ({ accepted, request: view(read(id)) });

  /** Two requests of a Captain never have the same time, so a page that starts at a time leaves none out. */
  const insert = db.prepare(`INSERT INTO captain_requests(captain_id, crew_id, kind, problem_key, title, body, options_json, pull_request_json, created_at)
    VALUES (@captain, @item, @kind, @key, @title, @body, @options, @pullRequest, MAX(@now, COALESCE((SELECT MAX(created_at) + 1 FROM captain_requests WHERE captain_id = @captain), 0)))`);
  function add(captainId: number, kind: RequestRow["kind"], request: { title: string; body: string; options?: Options; itemId?: number; key?: string; pullRequest?: CaptainRequestView["pullRequest"] }) {
    const { lastInsertRowid } = insert.run({ captain: captainId, item: request.itemId ?? null, kind, key: request.key ?? null, title: request.title, body: request.body,
      options: JSON.stringify(request.options ?? []), pullRequest: request.pullRequest ? JSON.stringify(request.pullRequest) : null, now: Date.now() });
    hooks.changed(captainId);
    return view(read(Number(lastInsertRowid)));
  }

  function ask(captainId: number, question: { title: string; body: string; options?: Options; itemId?: number }) {
    // A Captain that lost the reply of this call asks again.
    const same = db.prepare("SELECT * FROM captain_requests WHERE captain_id = ? AND kind = 'question' AND status = 'open' AND title = ? AND body = ? AND options_json = ? AND crew_id IS ?")
      .get(captainId, question.title, question.body, JSON.stringify(question.options ?? []), question.itemId ?? null) as RequestRow | undefined;
    return same ? view(same) : add(captainId, "question", question);
  }

  /** What the board could not do. A key names one problem: it shows once, and a dismissal holds until it is solved. */
  function problem(captainId: number, key: string, title: string, body: string, itemId?: number) {
    const known = db.prepare("SELECT * FROM captain_requests WHERE captain_id = ? AND problem_key = ?").get(captainId, key) as RequestRow | undefined;
    if (!known) return void add(captainId, "problem", { title, body, itemId, key });
    if (db.prepare("UPDATE captain_requests SET title = @title, body = @body WHERE id = @id AND status = 'open' AND (title != @title OR body != @body)").run({ id: known.id, title, body }).changes) hooks.changed(captainId);
  }
  function solved(captainId: number, key: string) {
    if (db.prepare(`UPDATE captain_requests SET problem_key = NULL, ended_at = COALESCE(ended_at, ?), status = CASE WHEN status = 'open' THEN 'withdrawn' ELSE status END
      WHERE captain_id = ? AND problem_key = ?`).run(Date.now(), captainId, key).changes) hooks.changed(captainId);
  }

  /** The first answer, dismissal or withdrawal counts. Its news to the Captain is saved with it. */
  function end(id: number, status: "answered" | "dismissed", answer: string | null, news: (row: RequestRow) => string): Settled {
    const row = read(id);
    const ended = db.transaction(() => {
      if (db.prepare("UPDATE captain_requests SET status = ?, answer = ?, ended_at = ? WHERE id = ? AND status = 'open'").run(status, answer, Date.now(), id).changes !== 1) return false;
      hooks.tell(row.captain_id, news(row), "user");
      return true;
    })();
    if (ended) hooks.changed(row.captain_id);
    return settled(ended, id);
  }
  function answer(id: number, { option, text }: { option?: number; text?: string }) {
    const choice = option === undefined ? undefined : (JSON.parse(read(id).options_json) as Options)[option];
    if (option !== undefined && !choice) throw new Error(`Request #${id} has no option ${option + 1}.`);
    const words = [choice?.label, text].filter(Boolean).join("\n\n");
    return end(id, "answered", words, row => `The user answered request #${id} "${row.title}":\n${words}`);
  }
  const dismiss = (id: number) => end(id, "dismissed", null, row => `The user dismissed request #${id} "${row.title}" without an answer.`);

  function withdraw(captainId: number, id: number): Settled {
    if (read(id).captain_id !== captainId) throw new Error(`This Captain has no request #${id}.`);
    const ended = db.prepare("UPDATE captain_requests SET status = 'withdrawn', ended_at = ? WHERE id = ? AND status = 'open'").run(Date.now(), id).changes === 1;
    if (ended) hooks.changed(captainId);
    return settled(ended, id);
  }
  /** The open requests of an item that leaves, or of a Captain that ends. */
  const withdrawAll = (column: "crew_id" | "captain_id") => {
    const end = db.prepare(`UPDATE captain_requests SET status = 'withdrawn', ended_at = ? WHERE ${column} = ? AND status IN ('open', 'merging')`);
    return (id: number) => { end.run(Date.now(), id); };
  };
  const withdrawItem = withdrawAll("crew_id");
  const endAll = withdrawAll("captain_id");

  // ---- Merge

  async function look(environmentId: string): Promise<Look> {
    try {
      const [row, headSha] = await Promise.all([hooks.pullRequest(environmentId), hooks.headSha(environmentId).catch(() => null)]);
      if (row.outcome === "unavailable") return { state: "unknown", reason: errorText(row.message) };
      if (row.outcome === "absent") return { state: "absent" };
      const { state, checks, ...pullRequest } = mergeSchema.parse(row.pullRequest);
      if (!headSha && (state === "open" || state === "draft")) return { state: "unknown", reason: "The head commit of the worktree could not be read." };
      return { state, pullRequest: { ...pullRequest, checks: checks.state, headSha: headSha ?? "" } };
    } catch (error) { return { state: "unknown", reason: errorText(error) }; }
  }
  const mergeTitle = (pullRequest: PullRequest) => `Merge #${pullRequest.number}: ${pullRequest.title}`;

  async function requestMerge(captainId: number, itemId: number, body = "") {
    const own = () => { const item = hooks.item(itemId); if (item?.captainId !== captainId) throw new Error("This item is not in the Crew."); return item; };
    const { name, environmentId, kind } = own();
    if (kind !== "card") throw new Error("Only a Worktree Card can have a merge request.");
    const now: Look = environmentId ? await look(environmentId) : { state: "absent" };
    const find = () => db.prepare("SELECT * FROM captain_requests WHERE crew_id = ? AND kind = 'merge' AND status IN ('open', 'merging')").get(itemId) as RequestRow | undefined;
    const before = find();
    if (before) await follow(before, environmentId!, now);
    own();
    if (now.state === "absent") throw new Error(`${name} has no pull request.`);
    if (now.state === "unknown") throw new Error(`The pull request or the head commit of ${name} could not be read, so nothing was saved. Find the cause with: bb pull-request show ${environmentId}`);
    if (now.state !== "open") throw new Error(`Pull request #${now.pullRequest.number} is ${now.state === "draft" ? "a draft" : now.state}. Only an open one can be merged.`);
    const known = find();
    return known ? view(known) : add(captainId, "merge", { title: mergeTitle(now.pullRequest), body, itemId, pullRequest: now.pullRequest });
  }

  const nameOf = (row: RequestRow) => (row.crew_id === null ? null : hooks.item(row.crew_id)?.name) ?? "the item";
  const worktreeOf = (row: RequestRow) => (row.crew_id === null ? null : hooks.item(row.crew_id)?.environmentId) ?? null;

  const shown = (row: RequestRow) => JSON.parse(row.pull_request_json!) as PullRequest;
  const isMergeOf = (row: RequestRow, now: Look): now is Extract<Look, { pullRequest: PullRequest }> => now.state === "merged" && now.pullRequest.url === shown(row).url;

  /** Saves what GitHub says now on a request that is open, or that this press holds. True when the press of the user no longer fits it.
   * A request is about one pull request, whose URL names it: a fork can have the same number. Another one gets a request of its own. */
  async function follow(row: RequestRow, environmentId: string, now: Look, claim?: number): Promise<boolean> {
    if (now.state === "absent" || now.state === "unknown") return false;
    const { pullRequest } = now;
    const held = claim === undefined ? "status = 'open'" : `status = 'merging' AND claim = ${claim}`;
    const save = (set: string, values: unknown[], news?: () => string) => {
      const saved = db.transaction(() => {
        if (db.prepare(`UPDATE captain_requests SET ${set} WHERE id = ? AND pull_request_json = ? AND ${held}`).run(...values, row.id, row.pull_request_json).changes !== 1) return false;
        if (news) hooks.tell(row.captain_id, news(), "board");
        return true;
      })();
      if (saved) hooks.changed(row.captain_id);
    };
    const before = shown(row);
    if (before.url !== pullRequest.url) {
      const change = `The branch now has pull request #${pullRequest.number} (${pullRequest.url}), which is ${now.state}, in place of #${before.number}.`;
      save("status = 'withdrawn', ended_at = ?, note = ?", [Date.now(), change], () => {
        const next = now.state === "open" ? add(row.captain_id, "merge", { title: mergeTitle(pullRequest), body: row.body, itemId: row.crew_id!, pullRequest }) : null;
        return `${nameOf(row)}: ${change} Merge request #${row.id} ended. ${next ? `Request #${next.id} asks the user for the new one. Withdraw it if that is not ready.` : "Ask again when its pull request is ready."}`;
      });
      return true;
    }
    if (now.state === "merged") { await endMerged(row, environmentId, pullRequest, claim); return true; }
    if (now.state !== "open") {
      const reason = now.state === "draft" ? "is a draft" : "was closed without a merge";
      save("status = 'withdrawn', ended_at = ?, note = ?", [Date.now(), `Pull request #${pullRequest.number} ${reason}.`],
        () => `Pull request #${pullRequest.number} of ${nameOf(row)} ${reason}. Merge request #${row.id} ended.`);
      return true;
    }
    const next = JSON.stringify(pullRequest);
    if (before.headSha !== pullRequest.headSha) {
      const change = `#${before.number} went from commit ${before.headSha.slice(0, 7)} to ${pullRequest.headSha.slice(0, 7)}`;
      save("status = 'open', title = ?, pull_request_json = ?, note = ?", [mergeTitle(pullRequest), next, `The pull request changed after the question: ${change}. Look at it again before you merge.`],
        () => `The pull request of ${nameOf(row)} changed while merge request #${row.id} waits for the user: ${change}. The user sees the new state. Withdraw the request if the change is not ready.`);
      return true;
    }
    if (next !== row.pull_request_json) save("title = ?, pull_request_json = ?", [mergeTitle(pullRequest), next]);
    return false;
  }

  /** A merge is true however the request ended meanwhile, so the press that did it also says so on a request that was withdrawn. */
  async function endMerged(row: RequestRow, environmentId: string, pullRequest: PullRequest, claim = -1) {
    if (db.prepare("UPDATE captain_requests SET status = 'merged', note = NULL, ended_at = ?, pull_request_json = ? WHERE id = ? AND (status IN ('open', 'merging') OR (status = 'withdrawn' AND claim = ?))")
      .run(Date.now(), JSON.stringify({ ...pullRequest, headSha: pullRequest.headSha || shown(row).headSha }), row.id, claim).changes !== 1) return;
    hooks.changed(row.captain_id);
    try { await hooks.merged(environmentId); } catch { bb.log.warn(`Request #${row.id} is merged, and the card of ${environmentId} did not move to Done. The next pass tries again.`); }
  }

  /** A press that a restart cut off holds its request until its merge call must have ended. */
  const reopen = db.prepare(`UPDATE captain_requests SET status = 'open', note = 'The last Merge press gave no result. If the pull request is still open, press Merge again.'
    WHERE captain_id = ? AND status = 'merging' AND claimed_at <= ?`);

  /** The Merge button. seen is the state on the screen of the user. Nothing else in Treelanes merges. */
  async function merge(id: number, seen: Pick<PullRequest, "number" | "headSha">): Promise<Settled> {
    reopen.run(read(id).captain_id, Date.now() - MERGE_LEASE_MS);
    const row = read(id);
    const environmentId = worktreeOf(row);
    if (row.kind !== "merge" || !environmentId) throw new Error(`Request #${id} has no pull request to merge.`);
    if (row.status === "merging") {
      const now = await look(environmentId);
      if (isMergeOf(row, now)) await endMerged(row, environmentId, now.pullRequest);
      return settled(false, id);
    }
    const saved = shown(row);
    const claim = row.claim + 1;
    if (seen.number !== saved.number || seen.headSha !== saved.headSha || db.prepare("UPDATE captain_requests SET status = 'merging', claim = ?, claimed_at = ?, note = NULL WHERE id = ? AND status = 'open' AND claim = ?")
      .run(claim, Date.now(), id, row.claim).changes !== 1) return settled(false, id);
    hooks.changed(row.captain_id);
    const note = await press(id, environmentId, claim);
    if (note === null) return settled(read(id).status === "merged", id);
    db.prepare("UPDATE captain_requests SET status = 'open', note = ? WHERE id = ? AND status = 'merging' AND claim = ?").run(note, id, claim);
    hooks.changed(row.captain_id);
    return settled(read(id).status === "open", id);
  }

  /** Why the request stays open, or null when its state is saved. */
  async function press(id: number, environmentId: string, claim: number): Promise<string | null> {
    const stopIfReloaded = () => { if (hooks.disposed()) throw new Error("Treelanes was reloaded. Press Merge again in some minutes."); };
    let refused = "";
    for (const method of METHODS) {
      // Each call gets its own look. A push after this look can still get in: the merge of bb takes no expected commit.
      const before = await look(environmentId);
      stopIfReloaded();
      const row = read(id);
      if (before.state === "unknown") return `Nothing was merged. The pull request could not be read: ${before.reason}`;
      if (before.state === "absent") return "Nothing was merged. The branch has no pull request now.";
      if (await follow(row, environmentId, before, claim)) return null;
      // The request can end while this press works: then it merges nothing.
      if (db.prepare("UPDATE captain_requests SET claimed_at = ? WHERE id = ? AND status = 'merging' AND claim = ?").run(Date.now(), id, claim).changes !== 1) return null;
      let error: string | null = null;
      try { await bb.sdk.plugins.callRpc({ pluginId: "bb--github-pr-status", method: "merge", input: { environmentId, method }, outputSchema: z.unknown() }); }
      catch (reason) { error = errorText(reason); }
      stopIfReloaded();
      refused = `GitHub did not merge it: ${error}`;
      if (error && OTHER_METHOD.test(error)) continue;
      // An error can hide a merge that worked, and a success can mean a merge queue or auto-merge. Only the read counts.
      const after = await look(environmentId);
      stopIfReloaded();
      if (isMergeOf(row, after)) { await endMerged(row, environmentId, after.pullRequest, claim); return null; }
      return error ? refused : "GitHub took the merge, and the pull request is not merged yet. It waits in a merge queue or for its checks. This request ends when it is merged.";
    }
    return refused;
  }

  /** Looks at the pull request of each open merge request. */
  async function observe(captainId: number) {
    if (reopen.run(captainId, Date.now() - MERGE_LEASE_MS).changes) hooks.changed(captainId);
    for (const row of db.prepare("SELECT * FROM captain_requests WHERE captain_id = ? AND kind = 'merge' AND status = 'open' ORDER BY id").all(captainId) as RequestRow[]) {
      const environmentId = worktreeOf(row);
      const now = environmentId ? await look(environmentId) : null;
      if (hooks.disposed()) return;
      if (now) await follow(row, environmentId!, now);
    }
  }

  const open = (captainId: number) => (db.prepare("SELECT * FROM captain_requests WHERE captain_id = ? AND status IN ('open', 'merging') ORDER BY created_at").all(captainId) as RequestRow[]).map(view);
  /** Each request, the newest first, from before a time. */
  const page = (captainId: number, before: number, limit: number) =>
    (db.prepare("SELECT * FROM captain_requests WHERE captain_id = ? AND created_at < ? ORDER BY created_at DESC LIMIT ?").all(captainId, before, limit) as RequestRow[]).map(view);

  return { ask, requestMerge, problem, solved, answer, dismiss, merge, withdraw, withdrawItem, endAll, observe, open, page };
}
