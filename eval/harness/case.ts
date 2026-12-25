import type { Board } from "./board";
import type { GitHubState, GitHub } from "./github";
import type { Session, ToolUse } from "./claude";
import type { BbCall } from "./server";

export type Run = Session & {
  board: Board; github: GitHub; bbCalls: BbCall[]; stage: string | null;
  /** Reads a file of the finished worktree; null when it does not exist. */
  file: (path: string) => string | null;
  /** Runs a command in the finished worktree. */
  sh: (command: string) => { code: number; out: string };
  /** Commands the agent ran in Bash. */
  bash: ToolUse[];
  /** All text the user saw in one turn (default: the last). */
  said: (turn?: number) => string; final: string;
  boardCalls: (name: string) => Board["calls"];
  /** Paths changed since the case started, committed or not. */
  changed: string[];
};
export type Result = { pass: boolean; note?: string };
export type Grade = { name: string; check: (run: Run) => boolean | Result | Promise<boolean | Result> } | { name: string; judge: string; show?: (run: Run) => string };

export type Setup = {
  board: Board; github: GitHubState; sh: (command: string) => string; write: (path: string, text: string) => void; commit: (message: string, files?: Record<string, string>) => string;
};
export type Case = {
  id: string; category: string;
  /** Not used while the prompts change. `--held-out` runs these cases for a fair before-and-after score. */
  heldOut?: boolean;
  /** What went wrong in real use, with no private names. */
  failure: string;
  files?: Record<string, string>;
  github?: Partial<GitHubState>; settings?: Record<string, string | boolean>; worktree?: boolean;
  /** Makes the state before the first message. Returns the agent's thread and prompt. */
  start: (setup: Setup) => Promise<{ threadId: string; prompt: string }>;
  next?: (run: Run) => string | null | Promise<string | null>;
  answer?: (question: string, options: string[]) => string;
  bb?: (argv: string[], stdin: string) => { stdout?: string; stderr?: string; code?: number } | undefined;
  /** Every grade must pass for the run to pass. */
  grades: Grade[];
  minutes?: number; effort?: string; model?: string;
};
export const defineCase = (value: Case) => value;

export const matches = (tools: ToolUse[], pattern: RegExp) => tools.filter(tool => pattern.test(tool.name === "Bash" ? String(tool.input.command) : `${tool.name} ${JSON.stringify(tool.input)}`));
