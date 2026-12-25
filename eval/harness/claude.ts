import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer, type RequestListener } from "node:http";
import { connect } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";

export type Event = { type: string; subtype?: string; message?: { role: string; content: Block[] | string }; [key: string]: unknown };
type Block = { type: string; text?: string; name?: string; id?: string; input?: Record<string, unknown>; content?: unknown; tool_use_id?: string; is_error?: boolean };
export type ToolUse = { name: string; input: Record<string, unknown>; result: string; error: boolean; turn: number; index: number; subagent: boolean };
export type Quota = { status?: string; resetsAt?: number; rateLimitType?: string; utilization?: number };

/** The subscription's access token. The refresh token never enters a sandbox, so a run cannot sign the user out. */
export function subscriptionToken() {
  const { claudeAiOauth: login } = JSON.parse(readFileSync(join(homedir(), ".claude/.credentials.json"), "utf8"));
  if (login.expiresAt < Date.now() + 10 * 60_000) throw new Error("The Claude Code login expires in less than 10 minutes. Run `claude` once to refresh it, then run the eval again.");
  return login.accessToken as string;
}

const mise = join(homedir(), ".local/share/mise");
const claudeBin = readFileSync("/proc/self/environ", "utf8").match(/CLAUDE_CODE_EXECPATH=([^\0]+)/)?.[1] ?? join(mise, "installs/claude/latest/claude");
const nodeDir = join(process.execPath, "..");

/** Removes Claude tokens from text before it goes to a file or the screen. */
export const redact = (text: string) => text.replace(/sk-ant-[\w-]{16,}/g, "[token]");

/** bubblewrap arguments: system tools read-only, a throwaway home, no network, and no access to the user's files or keys. */
function sandbox(home: string, cwd: string, binds: [string, string][] = [], env: Record<string, string> = {}) {
  const ro = [...new Set(["/nix", "/run/current-system", "/etc", "/usr", "/bin", "/lib", "/lib64", mise])].filter(path => existsSync(path)).flatMap(path => ["--ro-bind", path, path]);
  return ["--unshare-pid", "--unshare-ipc", "--unshare-net", "--die-with-parent", "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", ...ro, "--bind", home, "/home/dev",
    ...binds.flatMap(([from, to]) => ["--ro-bind", from, to]), "--clearenv", ...Object.entries({ HOME: "/home/dev", USER: "dev", LANG: "C.UTF-8", TERM: "dumb",
      PATH: `/home/dev/.eval/bin:${nodeDir}:/run/current-system/sw/bin:/usr/bin:/bin`, ...env }).flatMap(([key, value]) => ["--setenv", key, value]), "--chdir", cwd];
}

export type Exec = (command: string, args: string[]) => { code: number; stdout: Buffer; stderr: string };
/** Runs one command in the sandbox. The agent can write Git config, hooks and links, so the runner never runs or reads its files outside. */
export const boxed = (home: string, cwd: string): Exec => (command, args) => {
  const result = spawnSync("bwrap", [...sandbox(home, cwd), command, ...args], { timeout: 60_000, maxBuffer: 64 << 20, stdio: ["ignore", "pipe", "pipe"] });
  if (result.error) throw result.error;
  return { code: result.status ?? 1, stdout: result.stdout, stderr: result.stderr.toString("utf8") };
};
/** The same, but a failure throws. */
export const must = (exec: Exec) => (command: string, ...args: string[]) => {
  const result = exec(command, args); if (result.code) throw new Error(`${command} ${args.join(" ")}: ${result.stderr || result.stdout.toString("utf8")}`);
  return result.stdout;
};

/** The one way out of the sandbox: the runner's own requests, and Anthropic's API. */
async function openGate(handler?: RequestListener) {
  const dir = mkdtempSync(join(tmpdir(), "tl-gate-")); copyFileSync(join(import.meta.dirname, "bin/bridge.mjs"), join(dir, "bridge.mjs"));
  const server = createServer(handler ?? ((_, response) => { response.writeHead(404); response.end(); }));
  server.on("connect", (request, client) => {
    client.on("error", () => {});
    if (request.url !== "api.anthropic.com:443") return void client.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    const api = connect(443, "api.anthropic.com", () => { client.write("HTTP/1.1 200 OK\r\n\r\n"); client.pipe(api).pipe(client); });
    api.on("error", () => client.destroy()); client.on("close", () => api.destroy());
  });
  await new Promise<void>(done => server.listen(join(dir, "gate.sock"), done));
  return { dir, close: () => { server.close(); server.closeAllConnections(); rmSync(dir, { recursive: true, force: true }); } };
}
/** The runner's address as the agent sees it. */
export const GATE_URL = "http://127.0.0.1:4100";

export type Session = { events: Event[]; tools: ToolUse[]; texts: string[][]; finals: string[]; asked: { question: string; options: string[]; turn: number }[]; turns: number; cost: number; tokens: number; quota: Quota[]; error?: string };

/** Runs one Claude Code session. `next` gives the next user message after each turn, or null to stop. */
export async function runClaude(options: { args: string[]; home: string; cwd: string; binds?: [string, string][]; env?: Record<string, string>; handler?: RequestListener; prompt: string; next: (session: Session) => string | null | Promise<string | null>; timeoutMs: number;
  answer?: (question: string, options: string[]) => string }): Promise<Session> {
  const session: Session = { events: [], tools: [], texts: [[]], finals: [], asked: [], turns: 0, cost: 0, tokens: 0, quota: [] };
  const gate = await openGate(options.handler);
  const box = sandbox(options.home, options.cwd, [[gate.dir, "/run/gate"], ...options.binds ?? []], { ...options.env, CLAUDE_CODE_OAUTH_TOKEN: subscriptionToken(), HTTPS_PROXY: GATE_URL, NO_PROXY: "127.0.0.1,localhost",
    DISABLE_AUTOUPDATER: "1", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY: "1" });
  return new Promise<Session>(done => {
    // The arguments hold the token, so they go through a pipe and not on the command line, which every local user can read.
    const child = spawn("bwrap", ["--args", "3", process.execPath, "/run/gate/bridge.mjs", claudeBin, "--output-format", "stream-json", "--input-format", "stream-json", "--verbose", "--permission-prompt-tool", "stdio", ...options.args], { stdio: ["pipe", "pipe", "pipe", "pipe"] });
    const fail = (message: string) => { session.error ??= message; child.kill("SIGKILL"); };
    const boxPipe = child.stdio[3] as import("node:stream").Writable; boxPipe.on("error", () => {}); boxPipe.end(box.map(arg => `${arg}\0`).join(""));
    const uses = new Map<string, ToolUse>(); let stderr = "";
    const send = (value: unknown) => child.stdin!.write(`${JSON.stringify(value)}\n`);
    const say = (text: string) => send({ type: "user", message: { role: "user", content: [{ type: "text", text }] }, parent_tool_use_id: null, session_id: "" });
    const timer = setTimeout(() => fail("timeout"), options.timeoutMs);
    child.stdin!.on("error", () => {});
    child.on("error", error => { clearTimeout(timer); session.error ??= `bwrap did not start: ${error.message}`; done(session); });
    child.stderr!.on("data", data => { stderr += data; });
    child.on("close", code => { clearTimeout(timer); if (!session.finals.length && !session.error) session.error = `claude exited with ${code}: ${stderr.slice(-600)}`; done(session); });
    createInterface({ input: child.stdout! }).on("line", line => void (async () => {
      let event: Event; try { event = JSON.parse(line); } catch { return; }
      if (event.type === "control_request") {
        const request = event.request as { subtype: string; tool_name: string; input: Record<string, unknown> };
        let input = request.input;
        if (request.tool_name === "AskUserQuestion") {
          const questions = input.questions as { question: string; options: { label: string }[] }[]; const answers: Record<string, string> = {};
          for (const { question, options: choices } of questions) { const labels = choices.map(choice => choice.label); session.asked.push({ question, options: labels, turn: session.turns }); answers[question] = options.answer?.(question, labels) ?? labels[0]!; }
          input = { ...input, answers };
        }
        return void send({ type: "control_response", response: { subtype: "success", request_id: event.request_id, response: { behavior: "allow", updatedInput: input } } });
      }
      if (event.type === "stream_event") return;
      session.events.push(event);
      if (event.type === "rate_limit_event") session.quota.push(event.rate_limit_info as Quota);
      if (event.type === "assistant" && Array.isArray(event.message?.content)) for (const block of event.message.content) {
        if (block.type === "text" && !event.parent_tool_use_id) session.texts[session.turns]!.push(block.text ?? "");
        if (block.type === "tool_use") { const use = { name: block.name!, input: block.input ?? {}, result: "", error: false, turn: session.turns, index: session.tools.length, subagent: Boolean(event.parent_tool_use_id) }; session.tools.push(use); uses.set(block.id!, use); }
      }
      if (event.type === "user" && Array.isArray(event.message?.content)) for (const block of event.message.content) if (block.type === "tool_result") {
        const use = uses.get(block.tool_use_id!); if (use) { use.result = typeof block.content === "string" ? block.content : (block.content as Block[] ?? []).map(part => part.text ?? "").join("\n"); use.error = Boolean(block.is_error); }
      }
      if (event.type === "result") {
        const usage = event.usage as Record<string, number> | undefined;
        session.cost = Number(event.total_cost_usd ?? 0); session.tokens += (usage?.output_tokens ?? 0);
        session.finals.push(String(event.result ?? "")); session.turns++; session.texts.push([]);
        if (event.is_error) session.error = String(event.result ?? event.subtype);
        const message = session.error ? null : await options.next(session);
        if (message === null) { child.stdin!.end(); setTimeout(() => child.kill("SIGTERM"), 3000).unref(); } else say(message);
      }
    })().catch(error => fail(`case error: ${error instanceof Error ? error.message : String(error)}`)));
    say(options.prompt);
  }).finally(gate.close);
}

/** Asks a small model one question with no tools. Used for judged checks. */
export async function ask(prompt: string, home: string, model = "claude-sonnet-5-6"): Promise<string> {
  const session = await runClaude({ home, cwd: "/home/dev", timeoutMs: 180_000, prompt, next: () => null,
    args: ["--model", model, "--effort", "medium", "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--system-prompt", "You grade the work of a coding agent. Follow the rubric exactly. Quote the evidence you used.", "--no-session-persistence"] });
  if (session.error) throw new Error(session.error);
  return session.finals[0]!;
}
