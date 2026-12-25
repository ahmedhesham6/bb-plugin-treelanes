#!/usr/bin/env node
// Stand-in for `bb` and `gh` in the sandbox. It sends the command to the eval runner and prints the reply.
import { spawnSync, execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { basename } from "node:path";

const tool = basename(process.argv[1]).replace(/\.mjs$/, "");
const argv = process.argv.slice(2);
const files = {};
let stdin = "";
const wantsStdin = argv.some((arg, index) => arg === "-" || arg.endsWith("=@-") || arg.endsWith("=-") || (arg === "-" && index));
if (wantsStdin) stdin = readFileSync(0, "utf8");
for (const [index, arg] of argv.entries()) {
  const path = /^(--body-file|--input|--message-file|--prompt-file)$/.test(arg) || (arg === "-F" && tool === "gh" && !argv.includes("api")) ? argv[index + 1] : arg.match(/^--(?:body|message|prompt)-file=(.*)$/)?.[1] ?? arg.match(/^[\w.[\]]+=@(.+)$/)?.[1];
  if (path && path !== "-") try { files[path] = readFileSync(path, "utf8"); } catch { console.error(`open ${path}: no such file or directory`); process.exit(1); }
}
if (tool === "gh") try { files.HEAD_BRANCH = execFileSync("git", ["branch", "--show-current"], { encoding: "utf8" }); } catch {}
const reply = await fetch(`${process.env.EVAL_URL}/${tool}`, { method: "POST", body: JSON.stringify({ argv, stdin, files, cwd: process.cwd(), threadId: process.env.BB_THREAD_ID }) }).then(response => response.json());
let stdout = reply.stdout ?? "";
if (reply.json !== undefined) {
  const text = JSON.stringify(reply.json);
  if (reply.jq) {
    const result = spawnSync("jq", ["-r", reply.jq], { input: text, encoding: "utf8" });
    if (result.status) { process.stderr.write(result.stderr); process.exit(1); }
    stdout = result.stdout;
  } else stdout = `${text}\n`;
}
if (reply.stderr) process.stderr.write(reply.stderr);
process.stdout.write(stdout, () => process.exit(reply.code ?? 0));
