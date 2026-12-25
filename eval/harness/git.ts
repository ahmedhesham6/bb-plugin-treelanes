import { must, type Exec } from "./claude";

/** Answers bb's Git plugin reads (`bb--git`) from a real worktree. */
export function gitPlugin(exec: Exec) {
  const buffer = (...args: string[]) => must(exec)("git", ...args);
  const git = (...args: string[]) => buffer(...args).toString("utf8");
  const base = () => git("merge-base", "origin/main", "HEAD").trim();
  const untracked = () => git("ls-files", "--others", "--exclude-standard", "-z").split("\0").filter(Boolean);
  const range = (type: string) => type === "uncommitted" ? ["HEAD"] : type === "branch_committed" ? [base(), "HEAD"] : [base()];
  const kinds: Record<string, string> = { A: "added", M: "modified", D: "deleted", T: "type_changed" };

  function files(type: string) {
    const rows = git("diff", "--no-renames", "--name-status", "-z", ...range(type)).split("\0").filter(Boolean);
    const list = [];
    for (let i = 0; i < rows.length; i += 2) list.push({ path: rows[i + 1]!, previousPath: null,
      changeKind: kinds[rows[i]![0]!] ?? "modified", additions: 0, deletions: 0, binary: false, origin: "tracked", loadMode: "auto" });
    if (type !== "branch_committed") for (const path of untracked()) {
      list.push({ path, previousPath: null, changeKind: "added", additions: 0, deletions: 0, binary: false, origin: "untracked", loadMode: "auto" });
    }
    return list.sort((a, b) => a.path < b.path ? -1 : 1);
  }
  const stats = (type: string) => ({ insertions: 0, deletions: 0, lineStatsComplete: true,
    files: files(type).map(file => ({ path: file.path, status: file.changeKind, insertions: null, deletions: null })) });

  return {
    workspaceStatus: () => {
      const uncommitted = stats("uncommitted");
      return { outcome: "available", workspace: {
        branch: { currentBranch: git("branch", "--show-current").trim() || null },
        checkout: { kind: "branch", headSha: git("rev-parse", "HEAD").trim() },
        mergeBase: { ...stats("branch_committed"), mergeBaseBranch: "main", baseRef: base(),
          commits: git("rev-list", `${base()}..HEAD`).split("\n").filter(Boolean) },
        workingTree: { ...uncommitted, hasUncommittedChanges: uncommitted.files.length > 0,
          state: uncommitted.files.length ? "dirty_uncommitted" : "clean" } } };
    },
    diff: ({ target }: { target: { type: string } }) => ({ outcome: "available", diff: {
      diff: git("diff", "--no-renames", ...range(target.type)), truncated: false, shortstat: "",
      files: git("diff", "--no-renames", "--name-only", ...range(target.type)),
      mergeBaseRef: target.type === "uncommitted" ? null : base() } }),
    files: ({ target }: { target: { type: string } }) => ({ outcome: "available", files: files(target.type), truncated: false,
      shortstat: "", mergeBaseRef: target.type === "uncommitted" ? null : base(), initialPatches: [] }),
    fileSide: ({ query }: { query: { target: string; path: string; side: string; mergeBaseRef: string } }) => {
      const ref = query.side === "old" ? query.mergeBaseRef : "HEAD";
      const bytes = query.side === "new" && query.target === "all" ? must(exec)("cat", "--", query.path) : buffer("show", `${ref}:${query.path}`);
      return { outcome: "available", file: { path: query.path, content: bytes.toString("base64"), contentEncoding: "base64", sizeBytes: bytes.length } };
    },
  };
}
