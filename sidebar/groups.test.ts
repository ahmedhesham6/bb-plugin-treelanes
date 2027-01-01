import { describe, expect, it } from "vitest";
import {
  buildGroups,
  buildTrees,
  groupAttention,
  worktreeKey,
  type ThreadNode,
} from "./groups";
import type { PluginSidebarThread } from "@get-bb/plugin-sdk";
import { fixture } from "./test-fixtures";
const empty = new Map();
describe("worktree grouping", () => {
  it("includes roots and deep descendants once, without crossing environments or projects", () => {
    const threads = [
      fixture("root"),
      fixture("child", "env", { parentThreadId: "root" }),
      fixture("deep", "env", { parentThreadId: "child" }),
      fixture("other", "second", { parentThreadId: "root" }),
      fixture("project2", "env", { projectId: "second" }),
      fixture("ordinary", null),
    ];
    const groups = buildGroups(threads, empty, empty, empty, () => "active");
    expect(groups.map((g) => g.members.length)).toEqual([3, 1, 1, 1]);
    expect(
      groups
        .flatMap((g) => g.members)
        .map((t) => t.id)
        .sort(),
    ).toEqual(threads.map((t) => t.id).sort());
    expect(threads[1]?.parentThreadId).toBe("root");
  });
  it("keeps a saved main despite a newer board choice, and replaces an archived main", () => {
    const a = fixture("a"),
      b = fixture("b", "env", { createdAt: 2 });
    const key = worktreeKey(a)!;
    expect(
      buildGroups(
        [a, b],
        new Map([[key, "b"]]),
        new Map([[key, "a"]]),
        empty,
        () => "active",
      )[0]?.main.id,
    ).toBe("b");
    expect(
      buildGroups(
        [{ ...b, isArchived: true }, a],
        new Map([[key, "b"]]),
        empty,
        empty,
        () => "active",
      )[0]?.main.id,
    ).toBe("a");
  });
  it("uses the board initiator before roots and handles cycles and missing parents", () => {
    const a = fixture("a", "env", { parentThreadId: "b" }),
      b = fixture("b", "env", { parentThreadId: "a" });
    expect(
      buildGroups([b, a], empty, empty, empty, () => "active")[0]?.main.id,
    ).toBe("a");
    expect(
      buildGroups(
        [a, b],
        empty,
        new Map([[worktreeKey(a)!, "b"]]),
        empty,
        () => "active",
      )[0]?.main.id,
    ).toBe("b");
    expect(
      buildGroups(
        [a, b, fixture("c", "env", { parentThreadId: "a" })],
        empty,
        new Map([[worktreeKey(a)!, "c"]]),
        empty,
        () => "active",
      )[0]?.main.id,
    ).toBe("c");
  });
  it("resolves a saved or board child main to its root in the group", () => {
    const root = fixture("root"),
      child = fixture("child", "env", { parentThreadId: "root", createdAt: 2 }),
      deep = fixture("deep", "env", { parentThreadId: "child", createdAt: 3 });
    const key = worktreeKey(root)!;
    const main = (mains: Map<string, string>, preferred: Map<string, string>) =>
      buildGroups(
        [root, child, deep],
        mains,
        preferred,
        empty,
        () => "active",
      )[0]?.main.id;
    expect(main(new Map([[key, "deep"]]), empty)).toBe("root");
    const self = fixture("self", "env", { parentThreadId: "self" });
    expect(
      buildGroups(
        [self],
        new Map([[key, "self"]]),
        empty,
        empty,
        () => "active",
      )[0]?.main.id,
    ).toBe("self");
    expect(main(empty, new Map([[key, "child"]]))).toBe("root");
  });
  it("keeps a settled root as main in an active group and raises pinned children", () => {
    const groups = buildGroups(
      [
        fixture("main"),
        fixture("child", "env", { parentThreadId: "main", isPinned: true }),
      ],
      new Map([[worktreeKey(fixture("main"))!, "child"]]),
      empty,
      empty,
      (t) => (t.id === "main" ? "settled" : "active"),
    );
    expect(groups[0]).toMatchObject({
      shelf: "active",
      pinned: true,
      main: { id: "main" },
    });
  });
  it("reports hidden child attention together with running work", () => {
    expect(
      groupAttention([
        fixture("a", "env", { hasPendingInteraction: true }),
        fixture("b", "env", { indicator: "runtime" }),
        fixture("c", "env", { indicator: "unread-error", isUnread: true }),
      ]),
    ).toBe("1 needs input · 1 failed · 1 running · 1 unread");
  });
});

describe("thread trees", () => {
  const show = (node: ThreadNode): string =>
    node.thread.id +
    (node.children.length ? `(${node.children.map(show).join(" ")})` : "");
  const trees = (threads: PluginSidebarThread[], settled: string[] = []) =>
    buildTrees(
      buildGroups(threads, empty, empty, empty, (t) =>
        settled.includes(t.id) ? "settled" : "active",
      ),
    );
  const all = (threads: PluginSidebarThread[]) => trees(threads).map(show);

  it("puts each member below its lead and the lead below the main thread", () => {
    expect(
      all([
        fixture("main"),
        fixture("lead", "env", { parentThreadId: "main", createdAt: 2 }),
        fixture("m1", "env", { parentThreadId: "lead", createdAt: 3 }),
        fixture("m2", "env", { parentThreadId: "lead", createdAt: 4 }),
        fixture("review", "env", { parentThreadId: "main", createdAt: 5 }),
        fixture("loose", "env", { createdAt: 6 }),
      ]),
    ).toEqual(["main(loose review lead(m2 m1))"]);
  });
  it("puts a worktree below the thread that started it, unless it is pinned or in another project", () => {
    const threads = (own: Partial<PluginSidebarThread>) => [
      fixture("main"),
      fixture("lead", "env", { parentThreadId: "main" }),
      fixture("other", "two", { parentThreadId: "lead", ...own }),
      fixture("deep", "two", { parentThreadId: "other", projectId: own.projectId ?? "project" }),
    ];
    expect(all(threads({}))).toEqual(["main(lead(other(deep)))"]);
    expect(all(threads({ isPinned: true }))).toEqual(["main(lead)", "other(deep)"]);
    expect(all(threads({ projectId: "second" }))).toEqual(["main(lead)", "other(deep)"]);
  });
  it("puts threads with no worktree below their parent too", () => {
    expect(
      all([fixture("a", null), fixture("b", null, { parentThreadId: "a" }), fixture("c", "two", { parentThreadId: "a" })]),
    ).toEqual(["a(b c)"]);
  });
  it("loses no thread when parents are missing, archived or form a ring", () => {
    expect(
      all([
        fixture("a", "env", { parentThreadId: "b" }),
        fixture("b", "env", { parentThreadId: "a" }),
        fixture("c", "env", { parentThreadId: "b" }),
      ]),
    ).toEqual(["a(b c)"]);
    expect(
      all([
        fixture("a", "one", { parentThreadId: "b" }),
        fixture("b", "two", { parentThreadId: "a" }),
        fixture("c", "three", { parentThreadId: "b" }),
      ]),
    ).toEqual(["a", "b(c)"]);
    expect(
      all([fixture("a", "one", { isArchived: true }), fixture("b", "two", { parentThreadId: "a" }), fixture("c", "two", { parentThreadId: "gone" })]),
    ).toEqual(["b(c)"]);
  });
  it("stays active while a worktree below it is active", () => {
    const threads = [fixture("main"), fixture("other", "two", { parentThreadId: "main" })];
    expect(trees(threads, ["main"])[0]?.shelf).toBe("active");
    expect(trees(threads, ["main", "other"])[0]?.shelf).toBe("settled");
  });
});
