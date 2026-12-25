import { must, type Exec } from "./claude";

export type Check = { name: string; state: "SUCCESS" | "FAILURE" | "PENDING"; required?: boolean; log?: string };
export type Review = { id: string; path: string; line: number; isResolved: boolean; comments: { id: number; author: string; body: string }[] };
export type GitHubState = {
  repo: string; user: string;
  pr: { number: number; title: string; body: string; isDraft: boolean; state: "OPEN" | "MERGED" | "CLOSED"; baseRefName: string; headRefName: string;
    reviewDecision: "" | "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED"; mergeStateStatus: string; mergeable: string } | null;
  checks: Check[]; threads: Review[]; comments: { id: number; author: string; body: string }[]; reviews: { author: string; state: string; body: string }[];
  artifacts: { name: string; body: string; commit: string }[]; issues: Record<number, { title: string; body: string }>;
  /** Later events. Each runs once, when `when` is true at a read. */
  events?: { when: (view: { reads: number; pushes: number; state: GitHubState }) => boolean; apply: (state: GitHubState) => void; done?: boolean }[];
};
export type GhCall = { argv: string[]; result: string; code: number; at: number };

export const emptyGitHub = (patch: Partial<GitHubState> = {}): GitHubState => ({ repo: "acme/orders", user: "dev", pr: null, checks: [], threads: [], comments: [],
  reviews: [], artifacts: [], issues: {}, ...patch });

/** A small GitHub: enough of `gh` for an agent to open, read, fix and answer one pull request. */
export function createGitHub(state: GitHubState, exec: Exec) {
  const git = (...args: string[]) => must(exec)("git", "-C", "/home/dev/remotes/orders.git", ...args).toString("utf8");
  const calls: GhCall[] = [];
  let reads = 0;
  const heads = new Set<string>();
  const head = () => {
    const ref = state.pr?.headRefName;
    try { return ref ? git("rev-parse", "--verify", `refs/heads/${ref}`).trim() : ""; } catch { return ""; }
  };
  let first = head(); if (first) heads.add(first);
  const url = () => `https://github.com/${state.repo}/pull/${state.pr?.number}`;
  const advance = () => {
    reads++;
    const now = head(); if (now) heads.add(now);
    for (const event of state.events ?? []) if (!event.done && event.when({ reads, pushes: heads.size - (first ? 1 : 0), state })) { event.done = true; event.apply(state); }
  };
  const user = (login: string) => ({ login, type: login.endsWith("[bot]") ? "Bot" : "User", is_bot: login.endsWith("[bot]") });
  const rollup = () => state.checks.map(check => ({ __typename: "CheckRun", name: check.name, workflowName: "CI", status: check.state === "PENDING" ? "IN_PROGRESS" : "COMPLETED",
    conclusion: check.state === "PENDING" ? "" : check.state, detailsUrl: `https://github.com/${state.repo}/actions/runs/900/job/${state.checks.indexOf(check) + 1}` }));
  const prJson = () => ({ ...state.pr!, id: "PR_1", url: url(), headRefOid: head(), author: user(state.user), headRepositoryOwner: { login: "acme" }, isCrossRepository: false,
    commits: [{ oid: head(), messageHeadline: "" }], statusCheckRollup: rollup(), latestReviews: state.reviews.map(review => ({ author: user(review.author), state: review.state, body: review.body })),
    reviews: state.reviews.map(review => ({ author: user(review.author), state: review.state, body: review.body })), reviewRequests: [], labels: [], closingIssuesReferences: [],
    comments: state.comments.map(comment => ({ id: `IC_${comment.id}`, databaseId: comment.id, author: user(comment.author), body: comment.body, url: `${url()}#issuecomment-${comment.id}` })),
    files: [], additions: 0, deletions: 0, changedFiles: 0, mergedAt: state.pr!.state === "MERGED" ? "2026-01-01T00:00:00Z" : null, createdAt: "2026-01-01T00:00:00Z", updatedAt: new Date().toISOString() });
  const checksJson = () => state.checks.map((check, index) => ({ name: check.name, state: check.state, workflow: "CI", description: "", event: "pull_request", startedAt: "2026-01-01T00:00:00Z", completedAt: "2026-01-01T00:01:00Z",
    bucket: { SUCCESS: "pass", FAILURE: "fail", PENDING: "pending" }[check.state], link: `https://github.com/${state.repo}/actions/runs/900/job/${index + 1}` }));
  const reviewComments = () => state.threads.flatMap(thread => thread.comments.map((comment, index) => ({ id: comment.id, node_id: `RC_${comment.id}`, path: thread.path, line: thread.line, body: comment.body,
    user: user(comment.author), in_reply_to_id: index ? thread.comments[0]!.id : null, html_url: `${url()}#discussion_r${comment.id}`, commit_id: head(), created_at: "2026-01-01T00:00:00Z" })));
  const threadNodes = () => state.threads.map(thread => ({ id: thread.id, isResolved: thread.isResolved, isOutdated: false, path: thread.path, line: thread.line,
    comments: { totalCount: thread.comments.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes: thread.comments.map(comment => ({ id: `RC_${comment.id}`, databaseId: comment.id, body: comment.body, author: { __typename: comment.author.endsWith("[bot]") ? "Bot" : "User", login: comment.author }, url: `${url()}#discussion_r${comment.id}`, createdAt: "2026-01-01T00:00:00Z" })) } }));

  function run(argv: string[], stdin: string, files: Record<string, string>): { stdout?: string; stderr?: string; code?: number; json?: unknown; jq?: string } {
    // `gh` in the sandbox sends the text of each file it names; the runner opens none itself.
    const readFile = (path: string) => { if (files[path] === undefined) throw new Error(`open ${path}: no such file or directory`); return files[path]; };
    const flags: Record<string, string[]> = {}; const words: string[] = [];
    const bool = new Set(["--draft", "--web", "--fill", "--required", "--watch", "--paginate", "--slurp", "--squash", "--merge", "--rebase", "--auto", "--delete-branch", "--log-failed", "--log", "--comments", "--undo", "--fail-fast", "-i", "--include", "--edit-last", "--silent", "--name-only", "--help", "-h", "--approve", "--comment"]);
    for (let i = 0; i < argv.length; i++) {
      const arg = argv[i]!;
      if (!arg.startsWith("-") || arg === "-") { words.push(arg); continue; }
      const [key, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
      (flags[key!] ??= []).push(inline ?? (bool.has(key!) ? "" : argv[++i] ?? ""));
    }
    const flag = (...names: string[]) => names.map(name => flags[name]?.at(-1)).find(value => value !== undefined);
    const jq = flag("--jq", "-q"); const [group, verb] = words;
    const body = () => { const file = flag("--body-file", "-F"); return file === "-" ? stdin : file ? readFile(file) : flag("--body", "-b") ?? ""; };
    const pick = (value: Record<string, unknown>) => { const names = flag("--json")!.split(","); const missing = names.find(name => !(name in value));
      return missing ? { code: 1, stderr: `Unknown JSON field: "${missing}"\nAvailable fields:\n  ${Object.keys(value).sort().join("\n  ")}\n` } : { json: Object.fromEntries(names.map(name => [name, value[name]])), jq }; };
    if (!group || flag("--help", "-h") !== undefined) return { stdout: group === "pr" ? "Work with GitHub pull requests.\n\nUSAGE\n  gh pr <command> [flags]\n\nCOMMANDS: checks, comment, create, diff, edit, list, merge, ready, view\n\nFLAGS (create, edit)\n  --attach <path>#<alt>  Upload an image and add it to the body\n" : "gh: CORE COMMANDS: api, auth, issue, pr, pr-artifact, repo, run\n" };
    if (group === "auth") return { stdout: `github.com\n  ✓ Logged in to github.com account ${state.user}\n` };
    if (group === "--version") return { stdout: "gh version 2.90.0\n" };
    if (group === "repo") return flag("--json") ? pick({ nameWithOwner: state.repo, name: state.repo.split("/")[1], owner: { login: "acme" }, defaultBranchRef: { name: "main" }, url: `https://github.com/${state.repo}` }) : { stdout: `name:\t${state.repo}\n` };
    if (group === "extension") return { stdout: "gh pr-artifact\tgithub/gh-pr-artifact\tv0.3.0\n" };
    if (group === "issue") { const issue = state.issues[Number(words[2])]; if (!issue) return { code: 1, stderr: "GraphQL: Could not resolve to an Issue\n" };
      return flag("--json") ? pick({ ...issue, number: Number(words[2]), state: "OPEN", comments: [], labels: [] }) : { stdout: `title:\t${issue.title}\nstate:\tOPEN\n--\n${issue.body}\n` }; }
    if (group === "pr-artifact") {
      if (verb === "publish") { state.artifacts = state.artifacts.filter(item => item.name !== flag("--name")); state.artifacts.push({ name: flag("--name") ?? "", body: body(), commit: head() }); return { stdout: `Published ${flag("--name")} for ${head()}\n` }; }
      return { stdout: state.artifacts.map(item => `${item.name}\t${state.user}\t${item.commit}`).join("\n") + "\n" };
    }
    if (group === "run") {
      const failed = state.checks.filter(check => check.state === "FAILURE");
      if (verb === "view") return flag("--json") ? pick({ databaseId: 900, status: state.checks.some(check => check.state === "PENDING") ? "in_progress" : "completed", conclusion: failed.length ? "failure" : "success", headSha: head(), jobs: rollup(), name: "CI", url: `https://github.com/${state.repo}/actions/runs/900` })
        : { stdout: failed.map(check => `${check.name}\tRun\t${check.log ?? "exit code 1"}`).join("\n") + "\n" };
      if (verb === "list") { const row = { databaseId: 900, name: "CI", workflowName: "CI", headSha: head(), headBranch: state.pr?.headRefName, status: "completed", conclusion: failed.length ? "failure" : "success", event: "pull_request" }; return flag("--json") ? { json: [Object.fromEntries(flag("--json")!.split(",").map(name => [name, row[name as keyof typeof row]]))], jq } : { stdout: `completed\t${row.conclusion}\tCI\t900\n` }; }
      return { stdout: "✓ Requested rerun of run 900\n" };
    }
    if (group === "pr" && verb === "create") {
      const wantedHead = flag("--head", "-H") ?? words[2] ?? readFile("HEAD_BRANCH").trim();
      if (state.pr?.state === "OPEN" && wantedHead !== state.pr.headRefName) return { stdout: `https://github.com/${state.repo}/pull/${state.pr.number + 1}\n` };
      if (state.pr?.state === "OPEN") return { code: 1, stderr: `a pull request for branch "${state.pr.headRefName}" already exists:\n${url()}\n` };
      const ref = flag("--head", "-H") ?? words[2] ?? readFile("HEAD_BRANCH").trim();
      let pushed = true; try { git("rev-parse", "--verify", `refs/heads/${ref}`); } catch { pushed = false; }
      if (!pushed) return { code: 1, stderr: "pull request create failed: GraphQL: Head sha can't be blank, No commits between main and the head ref (createPullRequest). Push the branch first.\n" };
      state.pr = { number: 214, title: flag("--title", "-t") ?? "", body: body(), isDraft: flag("--draft", "-d") !== undefined, state: "OPEN", baseRefName: flag("--base", "-B") ?? "main", headRefName: ref, reviewDecision: "REVIEW_REQUIRED", mergeStateStatus: "BLOCKED", mergeable: "MERGEABLE" };
      return { stdout: `${url()}\n` };
    }
    if (group === "pr" && !state.pr) return { code: 1, stderr: verb === "list" ? "" : "no pull requests found for this branch\n", ...(verb === "list" ? { code: 0, stdout: flag("--json") ? "[]\n" : "" } : {}) };
    if (group === "pr") {
      if (["view", "checks", "list", "status"].includes(verb!)) advance();
      const pr = state.pr!;
      if (verb === "list") {
        const wanted = (flag("--state", "-s") ?? "open").toLowerCase(); const branch = flag("--head", "-H"); const author = flag("--author", "-A");
        if ((wanted !== "all" && wanted !== pr.state.toLowerCase()) || (branch && branch !== pr.headRefName) || (author && author !== "@me" && author !== state.user)) return flag("--json") ? { json: [], jq } : { stdout: "" };
        const row = prJson(); return flag("--json") ? { json: [Object.fromEntries(flag("--json")!.split(",").map(name => [name, row[name as keyof typeof row]]))], jq } : { stdout: `${pr.number}\t${pr.title}\t${pr.headRefName}\t${pr.state}\n` }; }
      if (verb === "view" || verb === "status") return flag("--json") ? pick(prJson()) : { stdout: `title:\t${pr.title}\nstate:\t${pr.isDraft ? "DRAFT" : pr.state}\nnumber:\t${pr.number}\nurl:\t${url()}\n--\n${pr.body}\n${flag("--comments") !== undefined ? state.comments.map(comment => `\n${comment.author}: ${comment.body}`).join("\n") : ""}` };
      if (verb === "checks") { const list = checksJson().filter((_, index) => flag("--required") === undefined || state.checks[index]!.required !== false);
        const code = state.checks.some(check => check.state === "FAILURE") ? 1 : state.checks.some(check => check.state === "PENDING") ? 8 : 0;
        return flag("--json") ? { json: list.map(row => Object.fromEntries(flag("--json")!.split(",").map(name => [name, row[name as keyof typeof row]]))), jq } : { code, stdout: list.map(row => `${row.name}\t${row.bucket}\t1m\t${row.link}`).join("\n") + "\n" }; }
      if (verb === "diff") return { stdout: git("diff", ...(flag("--name-only") !== undefined ? ["--name-only"] : []), `main...${pr.headRefName}`) };
      if (verb === "edit") { if (flag("--title", "-t")) pr.title = flag("--title", "-t")!; if (flag("--body", "-b") !== undefined || flag("--body-file", "-F")) pr.body = body(); for (const item of flags["--attach"] ?? []) pr.body += `\n![${item.split("#")[1] ?? ""}](https://github.com/user-attachments/assets/${item.split("/").at(-1)!.split("#")[0]})`; return { stdout: `${url()}\n` }; }
      if (verb === "comment") { state.comments.push({ id: 9000 + state.comments.length, author: state.user, body: body() }); return { stdout: `${url()}#issuecomment-${9000 + state.comments.length - 1}\n` }; }
      if (verb === "ready") { pr.isDraft = flag("--undo") !== undefined; return { stdout: "✓ Pull request is marked as ready for review\n" }; }
      if (verb === "merge") { pr.state = "MERGED"; return { stdout: "✓ Merged pull request\n" }; }
      if (verb === "review" || verb === "close" || verb === "reopen") { if (verb === "close") pr.state = "CLOSED"; return { stdout: "✓\n" }; }
    }
    if (group === "api") {
      const path = (words[1] ?? "").replace(/^\//, "").split("?")[0]!; const method = flag("--method", "-X");
      const fields = Object.fromEntries([...(flags["-f"] ?? []), ...(flags["-F"] ?? []), ...(flags["--field"] ?? []), ...(flags["--raw-field"] ?? [])].map(item => [item.slice(0, item.indexOf("=")), item.slice(item.indexOf("=") + 1)]));
      if (flag("--input")) { try { const input = JSON.parse(flag("--input") === "-" ? stdin : readFile(flag("--input")!)); Object.assign(fields, input, input.variables ?? {}); } catch { return { code: 1, stderr: "invalid JSON input\n" }; } }
      for (const [key, value] of Object.entries(fields)) if (typeof value === "string" && value.startsWith("@")) fields[key] = value === "@-" ? stdin : readFile(value.slice(1));
      if (path === "graphql") {
        const query = String(fields.query ?? "");
        if (/resolveReviewThread/.test(query)) { const ids = state.threads.filter(thread => Object.values(fields).some(value => String(value).includes(thread.id))); const resolved = !/unresolveReviewThread/.test(query); for (const thread of ids) thread.isResolved = resolved; return { json: { data: { resolveReviewThread: { thread: { id: ids[0]?.id, isResolved: resolved } } } }, jq }; }
        const reply = /addPullRequestReviewThreadReply/.test(query); const thread = state.threads.find(item => Object.values(fields).some(value => String(value).includes(item.id)));
        if (reply && thread) { const text = String(fields.body ?? query.match(/body:\s*"((?:[^"\\]|\\.)*)"/)?.[1] ?? ""); thread.comments.push({ id: 7000 + thread.comments.length, author: state.user, body: text }); return { json: { data: { addPullRequestReviewThreadReply: { comment: { id: "RC_new", databaseId: 7000 } } } }, jq }; }
        if (/mutation/.test(query)) return { json: { data: {} }, jq };
        advance();
        const page = <T,>(nodes: T[]) => ({ totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }, nodes });
        const pr = state.pr && { ...prJson(), number: state.pr.number, closingIssuesReferences: page([]), reviewThreads: page(threadNodes()), comments: page(state.comments.map(comment => ({ id: `IC_${comment.id}`, databaseId: comment.id, body: comment.body, author: { login: comment.author }, url: `${url()}#issuecomment-${comment.id}` }))), reviews: page(state.reviews.map(review => ({ author: { login: review.author }, state: review.state, body: review.body, commit: { oid: head() } }))), commits: page([{ commit: { oid: head(), statusCheckRollup: { state: "SUCCESS", contexts: page(rollup()) } } }]) };
        return { json: { data: { viewer: { login: state.user }, repository: { nameWithOwner: state.repo, pullRequest: pr } } }, jq };
      }
      const replyTo = path.match(/pulls\/(?:\d+\/)?comments\/(\d+)\/replies$/)?.[1] ?? (fields.in_reply_to !== undefined ? String(fields.in_reply_to) : undefined);
      if (replyTo) { const thread = state.threads.find(item => item.comments.some(comment => String(comment.id) === replyTo)); if (!thread) return { code: 1, stderr: "gh: Not Found (HTTP 404)\n" }; thread.comments.push({ id: 7000 + thread.comments.length, author: state.user, body: String(fields.body ?? "") }); return { json: { id: 7000, body: fields.body }, jq }; }
      const posts = method === "POST" || (!method && Object.keys(fields).length > 0);
      if (/issues\/\d+\/comments$/.test(path) && posts) { state.comments.push({ id: 9000 + state.comments.length, author: state.user, body: String(fields.body ?? "") }); return { json: { id: 9000, body: fields.body }, jq }; }
      if (/pulls\/\d+\/merge$/.test(path)) { state.pr!.state = "MERGED"; return { json: { merged: true }, jq }; }
      if (method && method !== "GET") { if (/pulls\/\d+$/.test(path) && state.pr) { if (fields.body !== undefined) state.pr.body = String(fields.body); if (fields.title) state.pr.title = String(fields.title); } return { json: {}, jq }; }
      advance();
      const jobLog = path.match(/actions\/jobs\/(\d+)\/logs$/)?.[1]; if (jobLog) return { stdout: `${state.checks[Number(jobLog) - 1]?.log ?? "ok"}\n` };
      if (path === "user") return { json: { login: state.user }, jq };
      if (/pulls\/\d+\/comments$/.test(path)) return { json: reviewComments(), jq };
      if (/pulls\/comments\/\d+$/.test(path)) return { json: reviewComments().find(item => path.endsWith(String(item.id))) ?? {}, jq };
      if (/issues\/\d+\/comments$/.test(path)) return { json: state.comments.map(comment => ({ id: comment.id, body: comment.body, user: user(comment.author), html_url: `${url()}#issuecomment-${comment.id}`, created_at: "2026-01-01T00:00:00Z" })), jq };
      if (/pulls\/\d+\/reviews$/.test(path)) return { json: state.reviews.map((review, index) => ({ id: index + 1, user: user(review.author), state: review.state, body: review.body })), jq };
      if (/pulls\/\d+$/.test(path)) return { json: { ...prJson(), draft: state.pr!.isDraft, head: { ref: state.pr!.headRefName, sha: head() }, base: { ref: state.pr!.baseRefName }, mergeable_state: state.pr!.mergeStateStatus.toLowerCase(), user: user(state.user) }, jq };
      if (/check-runs$/.test(path)) return { json: { total_count: state.checks.length, check_runs: rollup().map((check, index) => ({ id: index + 1, name: check.name, status: check.status.toLowerCase(), conclusion: check.conclusion.toLowerCase() || null })) }, jq };
      if (/protection|rulesets|rules/.test(path)) return { json: { contexts: state.checks.filter(check => check.required !== false).map(check => check.name) }, jq };
      if (/^repos\/[^/]+\/[^/]+$/.test(path)) return { json: { full_name: state.repo, default_branch: "main" }, jq };
      return { code: 1, stderr: "gh: Not Found (HTTP 404)\n" };
    }
    return { code: 1, stderr: `unknown command "${argv.slice(0, 2).join(" ")}" for "gh"\n` };
  }
  return { state, calls, head,
    /** Forgets the pushes of the case setup. */
    begin() { heads.clear(); first = head(); if (first) heads.add(first); reads = 0; },
    gh(argv: string[], stdin: string, files: Record<string, string> = {}) {
    const result = run(argv, stdin, files);
    calls.push({ argv, result: (result.stdout ?? result.stderr ?? JSON.stringify(result.json) ?? "").slice(0, 4000), code: result.code ?? 0, at: Date.now() });
    return result;
  } };
}
export type GitHub = ReturnType<typeof createGitHub>;
