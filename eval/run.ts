/**
 * Replays real agent failures with Claude Code against this repo's tools, skills and prompts.
 *   npx vite-node eval/run.ts -- [case ...] [--trials 3] [--parallel 8] [--ref <git ref>] [--config <dir>] [--label name]
 */
import { execFileSync, execSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createBoard, repoRoot } from "./harness/board";
import { ask, boxed, GATE_URL, must, redact, runClaude, type Quota, type Session } from "./harness/claude";
import type { Case, Result, Run, Setup } from "./harness/case";
import { createGitHub, emptyGitHub } from "./harness/github";
import { serve } from "./harness/server";

const { values: flags, positionals } = parseArgs({ args: process.argv.slice(2).filter(arg => arg !== "--"), allowPositionals: true, options: {
  trials: { type: "string", default: "3" }, parallel: { type: "string", default: "8" }, ref: { type: "string" }, config: { type: "string" }, label: { type: "string" },
  model: { type: "string" }, "held-out": { type: "boolean" }, effort: { type: "string" }, "max-usage": { type: "string", default: "95" }, list: { type: "boolean" } } });

/** The tools, skills and prompts under test: this checkout, or a Git ref of it. */
function variant() {
  if (!flags.ref) return repoRoot;
  const sha = execFileSync("git", ["-C", repoRoot, "rev-parse", "--short", flags.ref], { encoding: "utf8" }).trim();
  const dir = join(tmpdir(), "treelanes-eval-variants", sha);
  if (!existsSync(dir)) {
    mkdirSync(dirname(dir), { recursive: true }); const part = mkdtempSync(`${dir}-`);
    execSync(`set -o pipefail; git -C "${repoRoot}" archive ${sha} | tar -x -C "${part}"`, { shell: "bash" }); symlinkSync(join(repoRoot, "node_modules"), join(part, "node_modules")); renameSync(part, dir);
  }
  return dir;
}
const variantDir = variant();
const configDir = resolve(flags.config ?? join(repoRoot, "eval/config"));
/** A config folder holds only the files it changes; the rest come from eval/config. */
const configFile = (name: string) => [configDir, join(repoRoot, "eval/config")].map(dir => join(dir, name)).find(existsSync)!;
const cases = (await Promise.all(readdirSync(join(repoRoot, "eval/cases")).filter(name => name.endsWith(".ts")).map(async name => (await import(/* @vite-ignore */ join(repoRoot, "eval/cases", name))).default as Case | Case[]))).flat()
  .filter(item => positionals.length ? positionals.some(name => item.id === name || item.category === name) : Boolean(item.heldOut) === Boolean(flags["held-out"])).sort((a, b) => a.id < b.id ? -1 : 1);
if (flags.list) { for (const item of cases) console.log(`${item.id.padEnd(30)} ${item.category.padEnd(26)} ${item.failure}`); process.exit(0); }

const label = flags.label ?? `${flags.ref ?? "worktree"}-${new Date().toISOString().slice(5, 16).replace(/\D/g, "")}`;
const out = join(repoRoot, "eval/results", label); mkdirSync(out, { recursive: true });
const userSkills = join(homedir(), ".claude/skills");
const quota: Quota[] = [];
type Row = { case: string; category: string; trial: number; valid: boolean; pass: boolean; grades: { name: string; pass: boolean; note?: string }[]; seconds: number; cost: number; tools: number; error?: string };

async function runOne(item: Case, trial: number): Promise<Row> {
  const started = Date.now(); const root = mkdtempSync(join(tmpdir(), `treelanes-eval-${item.id}-`));
  const home = join(root, "home"); const seen = "/home/dev/worktrees/orders"; const workspace = join(home, "worktrees/orders");
  let close: (() => Promise<unknown>) | undefined;
  try {
    for (const dir of [".claude", ".eval/bin", ".eval/plugin/.claude-plugin", ".eval/plugin/skills", "worktrees", "remotes"]) mkdirSync(join(home, dir), { recursive: true });
    mkdirSync(workspace, { recursive: true });
    const exec = boxed(home, seen); const sh = (command: string) => must(exec)("bash", "-c", command).toString("utf8");
    const write = (path: string, text: string) => { mkdirSync(dirname(join(workspace, path)), { recursive: true }); writeFileSync(join(workspace, path), text); };
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = Dev\n\temail = dev@example.com\n[init]\n\tdefaultBranch = main\n[push]\n\tautoSetupRemote = true\n");
    const commit = (message: string, files: Record<string, string> = {}) => { for (const [path, text] of Object.entries(files)) write(path, text); sh("git add -A"); must(exec)("git", "commit", "-qm", message); return sh("git rev-parse HEAD").trim(); };
    sh("git init -q --bare -b main ~/remotes/orders.git && git init -q -b main"); commit("chore: start", { "README.md": "# Orders\n", ...item.files });
    sh("git remote add origin /home/dev/remotes/orders.git && git push -q origin main && git checkout -q -b feat/task");
    const state = emptyGitHub(structuredClone({ ...item.github, events: undefined })); state.events = item.github?.events?.map(event => ({ ...event }));
    const github = createGitHub(state, exec);
    const board = await createBoard({ variantDir, exec, sandboxPath: seen, skillsPath: "/home/dev/.eval/plugin/skills", settings: item.settings, worktree: item.worktree,
      pullRequest: () => state.pr ? { ...state.pr, url: `https://github.com/${state.repo}/pull/${state.pr.number}` } : null });
    const setup: Setup = { board, github: state, sh, write, commit };
    const { threadId, prompt } = await item.start(setup);
    const startRef = sh("git stash create").trim() || sh("git rev-parse HEAD").trim();
    const untracked = new Set(sh("git ls-files -o --exclude-standard").split("\n").filter(Boolean));
    board.calls.length = 0; github.begin();
    const server = await serve({ board, github, threadId, variantDir, bb: item.bb }); close = () => board.dispose();

    cpSync(configFile("CLAUDE.md"), join(home, ".claude/CLAUDE.md"));
    writeFileSync(join(home, ".claude/settings.json"), JSON.stringify({ includeCoAuthoredBy: false }));
    writeFileSync(join(home, ".eval/plugin/.claude-plugin/plugin.json"), JSON.stringify({ name: "bb-global-skills", version: "0.1.0", description: "Skills injected by bb.", author: { name: "bb" }, skills: "./skills" }));
    for (const name of server.config.skills) cpSync(join(variantDir, "skills", name), join(home, ".eval/plugin/skills", name), { recursive: true });
    for (const tool of ["bb", "gh"]) cpSync(join(repoRoot, "eval/harness/bin/shim.mjs"), join(home, ".eval/bin", tool));
    const tools = server.config.tools as unknown as Array<{ name: string; instructions: string | null }>;
    const system = readFileSync(configFile("system-prompt.md"), "utf8")
      .replace("{{tool_instructions}}", () => tools.filter(tool => tool.instructions).map(tool => `The following instructions come from the BB plugin "treelanes" for its tool "${tool.name}":\n\n${tool.instructions}`).join("\n\n"))
      .replace("{{plugin_instructions}}", () => server.config.instructions ?? "").replace("{{agents_md}}", () => readFileSync(configFile("AGENTS.md"), "utf8").trim());
    writeFileSync(join(home, ".eval/system.md"), system);
    writeFileSync(join(home, ".eval/mcp.json"), JSON.stringify({ mcpServers: { "bb-bridge": { type: "http", url: `${GATE_URL}/mcp` } } }));
    const binds: [string, string][] = existsSync(userSkills) ? readdirSync(userSkills).filter(name => name !== "synced").map(name => [realpathSync(join(userSkills, name)), `/home/dev/.claude/skills/${name}`]) : [];

    const view = (session: Session): Run => ({ ...session, board, github, bbCalls: server.bbCalls, stage: board.stage(), bash: session.tools.filter(tool => tool.name === "Bash"),
      file: path => { const result = exec("cat", ["--", path]); return result.code ? null : result.stdout.toString("utf8"); },
      sh: command => { const result = exec("bash", ["-c", command]); return { code: result.code, out: `${result.stdout}${result.stderr}` }; },
      said: (turn = session.finals.length - 1) => (session.texts[turn] ?? []).join("\n\n"), final: session.finals.at(-1) ?? "",
      boardCalls: name => board.calls.filter(call => call.name === `treelanes_${name}`),
      changed: [...sh(`git diff --name-only ${startRef}`).split("\n"), ...sh("git ls-files -o --exclude-standard").split("\n").filter(path => !untracked.has(path))].filter(Boolean) });
    const session = await runClaude({ home, cwd: seen, binds, handler: server.handler, prompt, answer: item.answer, timeoutMs: (item.minutes ?? 12) * 60_000, next: async current => item.next ? item.next(view(current)) : null,
      env: { EVAL_URL: GATE_URL, BB_THREAD_ID: threadId, BB_PROJECT_ID: "proj_eval", BB_ENVIRONMENT_ID: "env_eval" },
      args: ["--model", item.model ?? flags.model ?? "claude-opus-5-6", "--effort", item.effort ?? flags.effort ?? "high", "--permission-mode", "bypassPermissions", "--allow-dangerously-skip-permissions", "--setting-sources", "user,project,local",
        "--append-system-prompt-file", "/home/dev/.eval/system.md", "--mcp-config", "/home/dev/.eval/mcp.json", "--strict-mcp-config", "--plugin-dir", "/home/dev/.eval/plugin"] });
    quota.push(...session.quota);
    const run = view(session); const grades: Row["grades"] = [];
    // A stopped or refused session says nothing about the prompts, so it does not count.
    const invalid = session.error && session.error !== "timeout" ? session.error : undefined;
    if (!invalid) for (const grade of item.grades) {
      try {
        let result: boolean | Result;
        if ("check" in grade) result = await grade.check(run);
        else {
          const text = grade.show?.(run) ?? run.said();
          const reply = await ask(`<rubric>\n${grade.judge}\n</rubric>\n\n<work>\n${text.slice(0, 60_000)}\n</work>\n\nDoes the work meet the rubric? Give one or two sentences of evidence, then a last line that is only PASS or FAIL.`, mkdtempSync(join(root, "judge-")));
          const verdict = reply.trim().split("\n").at(-1)!.replace(/\W/g, ""); if (!/^(PASS|FAIL)$/.test(verdict)) throw new Error(`Judge gave no verdict: ${reply.slice(-200)}`);
          result = { pass: verdict === "PASS", note: reply.trim().split("\n").slice(0, -1).join(" ").slice(0, 600) };
        }
        grades.push({ name: grade.name, ...(typeof result === "boolean" ? { pass: result } : result) });
      } catch (error) { grades.push({ name: grade.name, pass: false, note: `grader error: ${error instanceof Error ? error.message : String(error)}` }); }
    }
    const row: Row = { case: item.id, category: item.category, trial, valid: !invalid && !grades.some(grade => grade.note?.startsWith("grader error")), pass: !invalid && grades.every(grade => grade.pass), grades,
      seconds: Math.round((Date.now() - started) / 1000), cost: session.cost, tools: session.tools.length, ...(session.error ? { error: session.error } : {}) };
    writeFileSync(join(out, `${item.id}.${trial}.json`), redact(JSON.stringify({ ...row, prompt, asked: session.asked, texts: session.texts, tools: session.tools, boardCalls: board.calls, bbCalls: server.bbCalls, ghCalls: github.calls, github: { ...github.state, events: undefined }, sends: board.sends, stage: board.stage(), changed: run.changed, diff: run.sh(`git diff ${startRef}`).out.slice(0, 60_000) }, null, 1)));
    return row;
  } catch (error) {
    return { case: item.id, category: item.category, trial, valid: false, pass: false, grades: [], seconds: Math.round((Date.now() - started) / 1000), cost: 0, tools: 0, error: error instanceof Error ? error.stack ?? error.message : String(error) };
  } finally { await close?.().catch(() => {}); rmSync(root, { recursive: true, force: true }); }
}

const jobs = Array.from({ length: Number(flags.trials) }, (_, trial) => cases.map(item => () => runOne(item, trial + 1))).flat();
const rows: Row[] = [];
let stopped = false;
await Promise.all(Array.from({ length: Number(flags.parallel) }, async () => {
  while (jobs.length && !stopped) {
    const row = await jobs.shift()!(); rows.push(row);
    console.log(redact(`${row.valid ? row.pass ? "PASS" : "FAIL" : "VOID"} ${row.case}#${row.trial} ${row.seconds}s ${row.tools} tools ${row.valid ? row.grades.filter(grade => !grade.pass).map(grade => grade.name).join("; ") : (row.error ?? row.grades.find(grade => grade.note)?.note ?? "").slice(0, 700)}`));
    const last = quota.at(-1);
    if (last?.status === "rejected" || (last?.utilization ?? 0) * 100 >= Number(flags["max-usage"])) { stopped = true; console.log(`STOP: subscription limit ${last?.rateLimitType} at ${Math.round((last?.utilization ?? 1) * 100)}%`); }
  }
}));

const summary = cases.map(item => { const own = rows.filter(row => row.case === item.id && row.valid); return { case: item.id, category: item.category, passed: own.filter(row => row.pass).length, valid: own.length,
  grades: item.grades.map(grade => ({ name: grade.name, passed: own.filter(row => row.grades.find(result => result.name === grade.name)?.pass).length })) }; });
const valid = summary.filter(item => item.valid);
const score = valid.length ? 100 * valid.reduce((sum, item) => sum + item.passed / item.valid, 0) / valid.length : 0;
writeFileSync(join(out, "summary.json"), redact(JSON.stringify({ label, ref: flags.ref ?? "worktree", config: configDir, score, trials: Number(flags.trials), summary, rows, quota: quota.at(-1) }, null, 1)));
console.log(`\n${"case".padEnd(32)}passed  weakest grade`);
for (const item of summary) { const weak = [...item.grades].sort((a, b) => a.passed - b.passed)[0]; console.log(`${item.case.padEnd(32)}${`${item.passed}/${item.valid}`.padEnd(8)}${weak && weak.passed < item.valid ? `${weak.name} (${weak.passed}/${item.valid})` : ""}`); }
console.log(`\nScore ${score.toFixed(0)}  (${rows.filter(row => row.valid).length} valid runs, ${rows.filter(row => !row.valid).length} void)  ${out}`);
process.exit(0);
