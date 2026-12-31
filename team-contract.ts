import { z } from "zod";
import { REASONING_LEVELS } from "./step-execution";

/** The names below address the Stage Owner, the user and every member. A member or group cannot take them. */
export const LEAD = "lead";
export const USER = "user";
export const ALL = "all";
export const ORCHESTRATOR = "orchestrator";
/** The sender of notices that no member wrote, such as a task that became ready. */
export const BOARD = "board";
const RESERVED = [LEAD, USER, ALL, ORCHESTRATOR, BOARD];

const nameSchema = z.string().trim().toLowerCase().regex(/^[a-z][a-z0-9_-]{0,31}$/, "Use a lower-case name of at most 32 letters, digits, - or _.");
export const memberNameSchema = nameSchema.refine(name => !RESERVED.includes(name), "lead, user, all, orchestrator and board are reserved names.");
const groupsSchema = z.array(memberNameSchema).max(16);
const textSchema = z.string().trim().min(1).max(16_000);

/** One Team Member to start or, with threadId, an existing thread that joins. Omitted execution fields come from the lead. */
export const newMemberSchema = z.object({
  name: memberNameSchema,
  responsibility: z.string().trim().min(1).max(4096).describe("What this member alone is responsible for."),
  groups: groupsSchema.optional().describe("Groups this member belongs to. A message to a group reaches each member in it."),
  threadId: z.string().trim().min(1).max(128).optional().describe("An existing thread in this project that joins. Give your own thread ID to join yourself. Omit to start a new worker."),
  providerId: z.string().trim().min(1).max(128).optional(),
  model: z.string().trim().min(1).max(128).optional(),
  reasoningLevel: z.enum(REASONING_LEVELS).optional(),
  skills: z.array(z.string().trim().min(1).max(128)).max(8).optional(),
}).strict();
export type NewMember = z.infer<typeof newMemberSchema>;

/** Team Members saved in a Setup Step; the board starts them with the step's worker, who is the lead. */
export const stepTeamSchema = z.array(newMemberSchema.omit({ threadId: true })).max(100)
  .refine(team => new Set(team.map(member => member.name)).size === team.length, "Team Member names must be unique.");

export const messageSchema = z.object({
  to: z.array(nameSchema).min(1).max(100).describe("Member names, group names, lead, user, or all."),
  text: textSchema,
  replyTo: z.number().int().positive().optional().describe("The number of the message you answer."),
}).strict();
export type NewMessage = z.infer<typeof messageSchema>;

export const teamTaskSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("create"), title: z.string().trim().min(1).max(300), detail: z.string().trim().max(8000).optional(),
    for: nameSchema.optional().describe("The member who gets this task. Omit it to let any member claim it."),
    needs: z.array(z.number().int().positive()).max(32).optional().describe("Tasks that must end before this one is ready.") }).strict(),
  z.object({ action: z.literal("claim"), id: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("give"), id: z.number().int().positive(), to: nameSchema }).strict(),
  z.object({ action: z.literal("release"), id: z.number().int().positive() }).strict(),
  z.object({ action: z.literal("done"), id: z.number().int().positive(), result: z.string().trim().max(8000).optional() }).strict(),
  z.object({ action: z.literal("cancel"), id: z.number().int().positive(), result: z.string().trim().max(8000).optional() }).strict(),
]);
export type TeamTaskAction = z.infer<typeof teamTaskSchema>;

export const lessonSchema = z.object({
  add: z.string().trim().min(1).max(1000).optional().describe("One lesson that later workers in this project need."),
  remove: z.number().int().positive().optional().describe("The number of a lesson that is wrong or old."),
  query: z.string().trim().max(200).optional().describe("Words to find in the saved lessons."),
}).strict();

export type TeamMemberView = {
  name: string;
  isLead: boolean;
  responsibility: string;
  groups: string[];
  threadId: string | null;
  providerId: string | null;
  model: string | null;
  /** starting: no thread yet. working: has a turn. idle: costs nothing. failed: its start or turn failed. left: no longer in the team. */
  status: "starting" | "working" | "waiting-for-input" | "idle" | "failed" | "left";
  error: string | null;
  joinedAt: number;
};
export type TeamMessageView = {
  id: number;
  from: string;
  to: string[];
  text: string;
  replyTo: number | null;
  at: number;
  /** Members who have not received it yet: the card is paused, the user stopped them, or their thread has not started. */
  waitingFor: string[];
  /** Members whose thread refused it. */
  failedFor: string[];
};
export type TeamTaskView = {
  id: number;
  title: string;
  detail: string | null;
  /** waiting: a needed task has not ended. */
  status: "waiting" | "open" | "claimed" | "done" | "cancelled";
  assignee: string | null;
  needs: number[];
  createdBy: string;
  result: string | null;
  updatedAt: number;
};
export type LessonView = { id: number; text: string; by: string; at: number };
export type TeamView = {
  environmentId: string;
  /** Null when no Setup Step of this card has had a team. */
  team: { id: number; title: string; stage: string; /** False after the step ended: read only. */ current: boolean } | null;
  /** Earlier teams of this card, newest first, for reading. */
  earlier: { id: number; title: string; stage: string }[];
  /** True when the card's current step can take members. */
  canStart: boolean;
  paused: boolean;
  members: TeamMemberView[];
  /** Oldest first. At most 100; read older ones with beforeMessage. */
  messages: TeamMessageView[];
  hasOlder: boolean;
  tasks: TeamTaskView[];
  lessons: LessonView[];
};
/** The short form on the Worktree Card. Null when the current step has no team. */
export const cardTeamSchema = z.object({
  members: z.number(), working: z.number(),
  /** The lead is idle while a member works. This is normal, not a fault. */
  waitingForTeam: z.boolean(),
  /** The members' threads, without the lead. */
  memberThreads: z.array(z.string()),
}).nullable();

const card = { environmentId: z.string().min(1) };
const ok = z.object({ ok: z.literal(true) });
/** RPC methods of the Team tab. Each call acts as the user. The channel "team-changed" carries { environmentId }. */
export const teamRpc = {
  getTeam: { input: z.object({ ...card, teamId: z.number().optional(), beforeMessage: z.number().optional(),
    /** Only messages from or to this name. */ with: z.string().optional() }).strict(), output: z.custom<TeamView>() },
  sendTeamMessage: { input: messageSchema.extend(card), output: z.object({ id: z.number() }) },
  addTeamMembers: { input: z.object({ ...card, members: z.array(newMemberSchema).min(1).max(100) }).strict(), output: ok },
  removeTeamMember: { input: z.object({ ...card, name: nameSchema }).strict(), output: ok },
  changeTeamTask: { input: z.object({ ...card, change: teamTaskSchema }).strict(), output: ok },
  removeLesson: { input: z.object({ ...card, id: z.number() }).strict(), output: ok },
};
