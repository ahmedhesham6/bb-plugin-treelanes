import { z } from "zod";
import { noInput } from "./rpc-input";
import { MODES, REASONING_LEVELS } from "./step-execution";
import { memberNameSchema } from "./team-contract";

export const DEFAULT_MAX_RUNNING = 3;
/** The realtime channel of every view below. It carries { threadId } of the Captain. */
export const CAPTAIN_CHANGED = "captain-changed";

const text = (max: number) => z.string().trim().min(1).max(max);
const captainName = text(60);
const purpose = text(4000);
const maxRunning = z.number().int().min(1).max(20);
const document = z.string().max(32_000);
const execution = {
  providerId: text(128).optional(),
  model: text(128).optional(),
  reasoningLevel: z.enum(REASONING_LEVELS).optional(),
};
/** The name of a Crew item in messages and in `needs`. Unique in one Crew. */
const itemName = memberNameSchema;

export const newCrewItemSchema = z.object({
  name: itemName.describe("A short name for messages and needs, such as billing-export."),
  title: text(120).describe("What the user reads in the pane and the sidebar."),
  kind: z.enum(["card", "thread"]).describe("card: a Worktree Card with its own worktree, checks and pull request, for each code change. thread: a loose thread, for example for research or a review."),
  brief: text(16_000).describe("The full request: outcome, scope, accepted decisions and checks for a card; the question and the form of the answer for a thread."),
  projectId: text(128).optional().describe("Omit for the Captain's own project."),
  needs: z.array(itemName).max(32).optional().describe("Crew items that must finish before this one starts. A card with a pull request finishes when it is merged."),
  mode: z.enum(MODES).optional().describe("Cards only. Omit for swarm. Give workflow only when the user or a rule says so."),
  baseBranch: text(256).optional().describe("Cards only. Omit for the project's default branch."),
  ...execution,
}).strict();
export type NewCrewItem = z.infer<typeof newCrewItemSchema>;

export const requestOptionSchema = z.object({
  label: text(200),
  detail: text(500).optional(),
  recommended: z.boolean().optional(),
}).strict();
const options = z.array(requestOptionSchema).max(9)
  .refine(list => !list.length || list.filter(option => option.recommended).length === 1, "Mark exactly one option as recommended.");

export const DOCUMENTS = ["plan", "rules", "crewRules"] as const;
export type CaptainDocument = (typeof DOCUMENTS)[number];

/** What the Captain itself does, with the tool treelanes_captain or `bb treelanes captain '<JSON>'`. No action merges. */
export const captainActionSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("read"), messages: z.number().int().min(0).max(100).optional() }).strict(),
  z.object({ action: z.literal("start"), items: z.array(newCrewItemSchema).min(1).max(50) }).strict(),
  z.object({ action: z.literal("take"), name: itemName, threadId: text(128), title: text(120).optional() }).strict(),
  z.object({ action: z.literal("release"), item: itemName }).strict(),
  z.object({ action: z.literal("retry"), item: itemName }).strict(),
  z.object({ action: z.literal("message"), to: z.array(itemName).min(1).max(50), text: text(16_000) }).strict(),
  z.object({ action: z.literal("accept_design"), item: itemName,
    source: text(2000).describe("The part of the purpose, plan or rules, or the user's answer, that covers each choice.") }).strict(),
  z.object({ action: z.literal("ask"), title: text(200), body: text(8000), options: options.optional(), item: itemName.optional() }).strict(),
  z.object({ action: z.literal("request_merge"), item: itemName, body: text(8000).optional() }).strict(),
  z.object({ action: z.literal("withdraw"), request: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("write"), document: z.enum(DOCUMENTS), text: document,
    revision: z.number().int().min(0).describe("The revision that you read. An older one fails and returns the newer text.") }).strict(),
]);
export type CaptainAction = z.infer<typeof captainActionSchema>;

/** What the user does with a Captain, or an agent at the user's request with the same CLI command. A Captain cannot. */
export const captainControlSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), name: captainName, purpose, projectId: text(128).optional(), ...execution }).strict(),
  z.object({ action: z.literal("become"), name: captainName, purpose, threadId: text(128).optional() }).strict(),
  z.object({ action: z.literal("set"), name: captainName.optional(), purpose: purpose.optional(), maxRunning: maxRunning.optional(), paused: z.boolean().optional(),
    threadId: text(128).optional() }).strict(),
  z.object({ action: z.literal("end"), threadId: text(128).optional() }).strict(),
]);
export type CaptainControl = z.infer<typeof captainControlSchema>;

// ---- Views

/** planned: waits for a place or for other items. working: has a turn or a step that runs. asking: waits for an answer in its own thread.
 * ready: its pull request waits for the user's merge. finished: its turn or its local task ended. stopped: the user stopped it. */
export const CREW_STATES = ["planned", "starting", "working", "asking", "ready", "finished", "merged", "failed", "stopped"] as const;
export type CrewState = (typeof CREW_STATES)[number];
/** The states that take a place under the limit. */
export const RUNNING_STATES: readonly CrewState[] = ["starting", "working", "asking"];

export type PullRequestView =
  | { outcome: "available"; number: number; url: string; title: string; state: "draft" | "open" | "merged" | "closed"; checks: string; mergeable: string }
  /** The read failed. It says nothing about the pull request. */
  | { outcome: "unknown" };

export type CrewItemView = {
  id: number;
  name: string;
  title: string;
  kind: "card" | "thread";
  state: CrewState;
  /** Why it waits, what failed, or the last words of its thread. */
  detail: string | null;
  needs: string[];
  projectId: string;
  projectName: string;
  /** The thread a click opens: the worker of the current step for a card. Null before its start. */
  threadId: string | null;
  environmentId: string | null;
  /** The label of the Worktree Stage. */
  stage: string | null;
  team: { members: number; working: number } | null;
  designAccepted: { source: string; at: number } | null;
  providerId: string | null;
  model: string | null;
  /** Null when the branch has no pull request. */
  pullRequest: PullRequestView | null;
  /** When the state last changed. */
  updatedAt: number;
};
export type CrewRef = Pick<CrewItemView, "id" | "name" | "title" | "kind" | "threadId">;

export type CaptainRequestView = {
  /** Negative for kind thread, which has no saved row. */
  id: number;
  /** thread: a Crew thread has an open question or approval of bb. The user answers it in that thread.
   * problem: the board could not go on, and no option is needed. */
  kind: "question" | "merge" | "problem" | "thread";
  item: CrewRef | null;
  title: string;
  /** Markdown. */
  body: string;
  options: z.infer<typeof requestOptionSchema>[];
  /** What the merge request is about: the number and head commit that the user sees. */
  pullRequest: { number: number; url: string; title: string; checks: string; headSha: string } | null;
  status: "open" | "merging" | "answered" | "dismissed" | "withdrawn" | "merged";
  answer: string | null;
  /** What GitHub said about the last Merge press, or what changed since the question. */
  note: string | null;
  createdAt: number;
  endedAt: number | null;
};

export type CaptainSummary = {
  id: number;
  threadId: string;
  projectId: string;
  name: string;
  /** 0-7: the color of its letter mark. */
  color: number;
  paused: boolean;
  status: "working" | "waiting-for-input" | "idle" | "failed";
  /** How many open requests need the user. */
  needsYou: number;
  /** The title of the oldest of them. An older server does not send it. */
  oldestRequest?: string | null;
  crew: (Pick<CrewItemView, "id" | "name" | "title" | "kind" | "state" | "threadId" | "environmentId"> & { /** An older server does not send it. */ projectId?: string })[];
};

export type DocumentView = { text: string; revision: number; updatedAt: number | null };
export type CaptainView = Omit<CaptainSummary, "crew"> & {
  purpose: string;
  maxRunning: number;
  /** Items in RUNNING_STATES. */
  running: number;
  /** Open requests, oldest first. */
  requests: CaptainRequestView[];
  /** In the order they joined. */
  crew: CrewItemView[];
  documents: Record<CaptainDocument, DocumentView>;
};

export type CaptainTalkEntry =
  /** from and to hold "captain", "user", "board", a Crew item name, or "lead", "orchestrator" of item. */
  | { type: "message"; id: string; at: number; from: string; to: string[]; item: CrewRef | null; text: string; waitingFor: string[]; failedFor: string[] }
  /** A short line such as "3 cards finished" with the items it is about. */
  | { type: "update"; id: string; at: number; text: string; items: { item: CrewRef; state: CrewState; detail: string | null }[] }
  | { type: "request"; id: string; at: number; request: CaptainRequestView };
/** Oldest first. cursor reads the page before it. */
export type CaptainTalk = { entries: CaptainTalkEntry[]; cursor: number | null };

const captainId = { captainId: z.number().int().positive() };
const requestId = { requestId: z.number().int().positive() };
const ok = z.object({ ok: z.literal(true) });
/** accepted is false when another answer, dismissal or withdrawal came first. request is then what counts. */
type Settled = { accepted: boolean; request: CaptainRequestView };

/** RPC methods of the Captain views. Each call acts as the user. */
export const captainRpc = {
  getCaptains: { input: noInput, output: z.custom<{ captains: CaptainSummary[] }>() },
  /** Null when the thread is no Captain. */
  getCaptain: { input: z.object({ threadId: z.string().min(1) }).strict(), output: z.custom<CaptainView | null>() },
  getCaptainTalk: { input: z.object({ ...captainId, cursor: z.number().optional() }).strict(), output: z.custom<CaptainTalk>() },
  createCaptain: { input: z.object({ name: captainName, purpose, projectId: text(128), ...execution, serviceTier: text(64).optional() }).strict(), output: z.object({ threadId: z.string() }) },
  turnIntoCaptain: { input: z.object({ name: captainName, purpose, threadId: text(128) }).strict(), output: ok },
  updateCaptain: { input: z.object({ ...captainId, name: captainName.optional(), purpose: purpose.optional(), maxRunning: maxRunning.optional(), paused: z.boolean().optional() }).strict(), output: ok },
  /** "Turn back into a thread". */
  endCaptain: { input: z.object(captainId).strict(), output: ok },
  /** saved is false when revision is old. The result then has the newer text. */
  saveCaptainRules: { input: z.object({ ...captainId, document: z.enum(["rules", "crewRules"]), text: document, revision: z.number().int().min(0) }).strict(),
    output: z.custom<DocumentView & { saved: boolean }>() },
  changeCrewItem: { input: z.object({ ...captainId, itemId: z.number().int().positive(), change: z.enum(["release", "retry"]) }).strict(), output: ok },
  /** option is the index in options. Give option, text, or both. */
  answerCaptainRequest: { input: z.object({ ...requestId, option: z.number().int().min(0).optional(), text: text(8000).optional() }).strict()
    .refine(answer => answer.option !== undefined || answer.text !== undefined, "Choose an option or write an answer."), output: z.custom<Settled>() },
  dismissCaptainRequest: { input: z.object(requestId).strict(), output: z.custom<Settled>() },
  /** The only way this feature merges. number and headSha are what the user saw: a newer pull request or commit is not merged. request.status is merged, or note says why not. */
  mergeCaptainRequest: { input: z.object({ ...requestId, number: z.number().int().positive(), headSha: text(64) }).strict(), output: z.custom<Settled>() },
};
