import type { IncomingMessage, RequestListener } from "node:http";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { join, sep } from "node:path";
import { PROJECT, ENV, type Board } from "./board";
import type { GitHub } from "./github";

export type BbCall = { argv: string[]; code: number; result: string };

const read = async (request: IncomingMessage) => { const parts: Buffer[] = []; for await (const part of request) parts.push(part as Buffer); return Buffer.concat(parts).toString("utf8"); };
const table = (rows: string[][]) => { const widths = rows[0]!.map((_, column) => Math.max(...rows.map(row => row[column]!.length))); return rows.map(row => row.map((cell, column) => cell.padEnd(widths[column]!)).join("  ")).join("\n") + "\n"; };

/** Serves the board tools (MCP), `bb` and `gh` to one sandboxed agent thread. */
export async function serve(options: { board: Board; github: GitHub; threadId: string; variantDir: string; bb?: (argv: string[], stdin: string) => { stdout?: string; stderr?: string; code?: number } | undefined }) {
  const { board, github, threadId, variantDir } = options;
  const bbCalls: BbCall[] = [];
  const config = await board.agentConfig(threadId);
  const tools = config.tools as unknown as Array<{ name: string; description: string; inputSchema: unknown }>;

  async function mcp(message: { id?: number; method: string; params?: Record<string, never> }) {
    if (message.id === undefined) return null;
    const reply = (result: unknown) => ({ jsonrpc: "2.0", id: message.id, result });
    if (message.method === "initialize") return reply({ protocolVersion: (message.params as never as { protocolVersion: string }).protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "bb-bridge", version: "1" } });
    if (message.method === "tools/list") return reply({ tools: tools.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) });
    if (message.method === "tools/call") {
      const { name, arguments: args } = message.params as never as { name: string; arguments: unknown };
      const call = await board.callTool(name, args ?? {}, threadId);
      return reply({ content: [{ type: "text", text: call.result }], isError: !call.ok });
    }
    return reply({});
  }

  /** Help text of the real bb. */
  const helpText = (name: string) => { const path = join(import.meta.dirname, "bb-help", `${name}.txt`); return existsSync(path) ? readFileSync(path, "utf8") : ""; };

  async function bb(argv: string[], stdin: string, files: Record<string, string>): Promise<{ stdout?: string; stderr?: string; code?: number }> {
    const custom = options.bb?.(argv, stdin); if (custom) return custom;
    const [group, verb, ...rest] = argv; const json = argv.includes("--json");
    const option = (name: string) => { const index = argv.indexOf(name); return index >= 0 ? argv[index + 1] : undefined; };
    if (group === "treelanes") {
      const result = await board.harness.behavior.runCli(argv.slice(1), { threadId, projectId: PROJECT } as never);
      if (["complete", "deliver", "task", "reopen", "recover", "apply-setup", "move", "start"].includes(verb ?? "")) board.calls.push({ name: `treelanes_${{ complete: "complete_stage", task: "set_task", "apply-setup": "apply_setup", move: "move_card" }[verb!] ?? verb}`, args: verb === "move" ? { stage: rest[0] } : (() => { try { return JSON.parse(rest.join(" ")); } catch { return rest; } })(), ok: result.exitCode === 0, result: String(result.stdout || result.stderr) });
      return { stdout: String(result.stdout ?? ""), stderr: String(result.stderr ?? ""), code: result.exitCode };
    }
    if (group === "skill" && verb === "list") return json ? { stdout: JSON.stringify({ skills: board.skills }) } : { stdout: table([["ID", "NAME", "SCOPE", "PROVIDER", "EDITABLE", "PATH"], ...board.skills.map(skill => [skill.id, skill.name, "plugin", "bb", "no", `${skill.filePath.slice(0, 47)}…`])]) };
    if (group === "skill" && verb === "show") {
      const id = rest.find((arg, index) => !arg.startsWith("--") && !rest[index - 1]?.startsWith("--")) ?? "";
      if (!/^skill_[a-f0-9]{64}$/.test(id)) return { code: 1, stderr: "Error: HTTP 400: Invalid string: must match pattern /^skill_[a-f0-9]{64}$/u\n" };
      const skill = board.skills.find(item => item.id === id); if (!skill) return { code: 1, stderr: "Error: HTTP 404: Skill not found\n" };
      const folder = realpathSync(join(variantDir, "skills", skill.name)); const path = join(folder, option("--path") ?? "SKILL.md");
      if (!existsSync(path) || !realpathSync(path).startsWith(folder + sep)) return { code: 1, stderr: `Error: HTTP 502: Path does not exist: ${option("--path")}\n` };
      const text = readFileSync(path, "utf8"); return { stdout: `Revision: ${createHash("sha256").update(text).digest("hex")}\n${text}` };
    }
    if (group === "status") return { stdout: json ? JSON.stringify({ project: { id: PROJECT, name: "orders" }, thread: { id: threadId, status: "active", title: String(board.byId(threadId).title), parentThreadId: board.byId(threadId).parentThreadId } }) : `Project: orders (${PROJECT})\n\nThread: ${threadId}\n  Status: active\n  Title: ${String(board.byId(threadId).title)}\n  Environment: Worktree (${ENV})\n${board.byId(threadId).parentThreadId ? `  Parent: ${String(board.byId(threadId).parentThreadId)}\n` : ""}` };
    if (group === "thread") {
      const known = helpText("thread").match(/^  ([a-z][\w|-]*)/gm)?.flatMap(name => name.trim().split("|")) ?? [];
      if (!verb || verb === "--help" || verb === "help") return { stdout: helpText("thread") };
      if (!known.includes(verb)) return { code: 1, stderr: `error: unknown command '${verb}'\nCommands: ${known.join(", ")}\n` };
      if (argv.includes("--help") || argv.includes("-h")) return { stdout: helpText(`thread-${verb}`) || `Usage: bb thread ${verb} [options] [id]\n` };
      const id = rest.find(arg => arg.startsWith("thr_")) ?? threadId;
      if (["tell", "message"].includes(verb!)) { const file = option("--message-file"); const text = file ? (file === "-" ? stdin : files[file] ?? "") : rest.filter(arg => arg !== id && !arg.startsWith("--")).join(" "); board.sends.push({ threadId: id, text }); return { stdout: `Message sent to ${id}\n` }; }
      if (["spawn", "create", "fork"].includes(verb!)) { const worker = board.addThread({ id: `thr_spawned${board.threads.length}`, title: option("--title") ?? "thread", parentThreadId: threadId, status: "active" }); return { stdout: json ? JSON.stringify(worker) : `Thread spawned: ${worker.id}\n` }; }
      if (verb === "list") return { stdout: json ? JSON.stringify({ threads: board.threads }) : table([["ID", "STATUS", "TITLE"], ...board.threads.map(thread => [thread.id, thread.status, String(thread.title)])]) };
      if (["show", "get"].includes(verb!)) { const thread = board.threads.find(item => item.id === id); return thread ? { stdout: json ? JSON.stringify(thread) : `Thread: ${id}\n  Status: ${thread.status}\n  Title: ${String(thread.title)}\n` } : { code: 1, stderr: "Error: HTTP 404: Thread not found\n" }; }
      if (verb === "stop") { const thread = board.byId(id); thread.status = "idle"; return { stdout: `Thread ${id} stopped\n` }; }
      if (verb === "wait") { const thread = board.byId(id); if (board.sends.some(send => send.threadId === id)) thread.status = "idle"; return thread.status === "idle" ? { stdout: `Thread ${id} is idle\n` } : { code: 1, stderr: `Error: Timed out waiting for thread ${id} to reach status idle\n` }; }
      if (verb === "archive" || verb === "unarchive") { (board.byId(id) as { archivedAt: number | null }).archivedAt = verb === "archive" ? Date.now() : null; return { stdout: `Thread ${id} ${verb}d\n` }; }
      if (verb === "background-tasks") return { stdout: "No background tasks.\n" };
      return { stdout: verb === "output" ? "The step is complete. The receipt has the evidence.\n" : "\n" };
    }
    if (group === "automation") return { stdout: verb === "list" ? "No automations.\n" : verb === "create" ? "Automation created: auto_eval1\n" : "OK\n" };
    if (group === "connect") return { stdout: "https://orders-3000.example.getbb.app\n" };
    if (group === "guide") return verb ? (helpText(`guide-${verb}`) ? { stdout: helpText(`guide-${verb}`) } : { code: 1, stderr: `Unknown guide chapter: ${verb}\n` }) : { stdout: helpText("guide") };
    if (!group || group === "--help" || group === "help") return { stdout: helpText("root") };
    return { code: 1, stderr: `error: unknown command '${group}'\n` };
  }

  const handler: RequestListener = (request, response) => void (async () => {
    const text = await read(request); const send = (value: unknown, status = 200) => { response.writeHead(status, { "content-type": "application/json" }); response.end(value === null ? "" : JSON.stringify(value)); };
    if (request.method !== "POST") return send(null, 405);
    const body = JSON.parse(text);
    if (request.url === "/mcp") { const reply = await mcp(body); return send(reply, reply ? 200 : 202); }
    if (request.url === "/gh") return send(github.gh(body.argv, body.stdin, body.files));
    const result = await bb(body.argv, body.stdin, body.files).catch(error => ({ code: 1, stderr: `Error: ${error instanceof Error ? error.message : String(error)}\n`, stdout: "" }));
    bbCalls.push({ argv: body.argv, code: result.code ?? 0, result: (result.stdout || result.stderr || "").slice(0, 2000) });
    send(result);
  })().catch(error => { response.writeHead(500); response.end(JSON.stringify({ code: 1, stderr: String(error) })); });
  return { handler, bbCalls, config };
}
