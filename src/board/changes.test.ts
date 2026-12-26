/**
 * What a member's branch changed: the parsing of git's output on its own, then the whole against a
 * real repository and a real worktree.
 */
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { branchChanges, changedFiles, parseCommits, parseDiff, parseNames, parseStatus, type DiffEntry } from "./changes.js";
import { branchState, createWorktree, type WorktreeInfo } from "./worktree.js";

const z = (...fields: string[]): string => fields.map((f) => `${f}\0`).join("");
const A = "a".repeat(40);
const NONE = "0".repeat(40);

describe("reading git's output", () => {
  it("reads a diff: every state, the counts, a rename's two paths and names that git would quote", () => {
    const out = z(
      `:100644 100644 ${A} ${NONE} M`, 'a "b" c',
      `:000000 100644 ${NONE} ${A} A`, "new\nline",
      `:100644 000000 ${A} ${NONE} D`, "gone",
      `:100644 100644 ${A} ${A} R087`, "old é", "dir/new\té",
      `:100644 100755 ${A} ${NONE} M`, "mode",
      `:100644 100644 ${A} ${A} M`, "image",
      '3\t1\ta "b" c', "2\t0\tnew\nline", "0\t5\tgone", "1\t1\t", "old é", "dir/new\té", "-\t-\timage",
    );
    expect(parseDiff(out)).toEqual([
      { path: 'a "b" c', state: "changed", oid: A, unread: true, added: 3, removed: 1 },
      { path: "new\nline", state: "added", oid: NONE, unread: false, added: 2, removed: 0 },
      { path: "gone", state: "deleted", oid: A, unread: false, added: 0, removed: 5 },
      { path: "dir/new\té", from: "old é", state: "renamed", oid: A, unread: false, added: 1, removed: 1 },
      { path: "mode", state: "changed", oid: A, unread: false, added: 0, removed: 0 },
      { path: "image", state: "changed", oid: A, unread: false, added: null, removed: null },
    ]);
    expect(parseDiff("")).toEqual([]);
  });

  it("reads names, commits and a status", () => {
    expect(parseNames(`${z("M", "a b", "A", " c")}\0${z("\nMM", "d\ne")}`)).toEqual(["a b", " c", "d\ne"]);
    expect(parseNames("")).toEqual([]);
    expect(parseCommits(z(A, "1700000000", 'say "hi"', "b".repeat(40), "1600000000", ""))).toEqual([
      { sha: A, at_ms: 1_700_000_000_000, subject: 'say "hi"' },
      { sha: "b".repeat(40), at_ms: 1_600_000_000_000, subject: "" },
    ]);
    expect(parseCommits("")).toEqual([]);
    const mode = "100644 100644 100644";
    expect(parseStatus(z(`1 .M N... ${mode} ${A} ${A} a  b`, `u UU N... ${mode} 100644 ${A} ${A} ${A} in conflict`, "? new\nfile", "? 1 x"))).toEqual({ changed: ["a  b", "in conflict"], untracked: ["new\nfile", "1 x"] });
    expect(parseStatus("")).toEqual({ changed: [], untracked: [] });
  });

  it("puts the files together in path order, and leaves out those that read as before", () => {
    const entry = (path: string, over: Partial<DiffEntry> = {}): DiffEntry => ({ path, state: "changed", oid: A, unread: false, added: 1, removed: 0, ...over });
    const files = changedFiles(
      [entry("z"), entry("touched", { unread: true, added: 0 }), entry("image", { unread: true, added: null, removed: null }), entry("new", { state: "renamed", from: "old" }), entry("loose", { state: "deleted" })],
      new Set(["image"]),
      new Set(["z", "old"]),
      { changed: ["new"], untracked: ["loose", "b"] },
    );
    expect(files).toEqual([
      { path: "b", state: "added", added: null, removed: null, committed: false, uncommitted: true },
      { path: "loose", state: "changed", added: null, removed: null, committed: false, uncommitted: true },
      { path: "new", from: "old", state: "renamed", added: 1, removed: 0, committed: true, uncommitted: true },
      { path: "z", state: "changed", added: 1, removed: 0, committed: true, uncommitted: false },
    ]);
  });
});

describe("a member's branch in a real repository", () => {
  let root: string;
  let repo: string;
  let w: WorktreeInfo;

  const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const inTree = (name: string): string => join(w.path, name);
  /** Each file as `state path +added -removed flags`: c for committed, u for uncommitted. */
  const brief = async (): Promise<string[]> =>
    (await branchChanges(w)).files.map((f) => `${f.state} ${f.from !== undefined ? `${f.from} -> ` : ""}${f.path} +${f.added} -${f.removed} ${f.committed ? "c" : ""}${f.uncommitted ? "u" : ""}`);

  beforeEach(async () => {
    root = await mkdtemp("/tmp/daemon-changes-");
    repo = join(root, "repo");
    await mkdir(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@t");
    await writeFile(join(repo, "a.txt"), "one\ntwo\n");
    await writeFile(join(repo, "b.txt"), "b\n");
    await writeFile(join(repo, "long.txt"), "1\n2\n3\n4\n5\n6\n7\n8\n");
    await writeFile(join(repo, "image"), "x\0y");
    await writeFile(join(repo, ".gitignore"), "ignored\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "first");
    w = await createWorktree({ from: repo, stateDir: join(root, "state"), board: 1, handle: "w1" });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it("says that nothing differs of a new worktree", async () => {
    expect(await branchChanges(w)).toEqual({ branch: "daemon/b1/w1", elsewhere: null, target: "main", commits: [], commits_more: 0, files: [], files_more: 0 });
  });

  it("lists the commits newest first, and the files committed, not committed and both", async () => {
    await writeFile(inTree("a.txt"), "one\nTWO\nthree\n");
    git(w.path, "mv", "long.txt", "longer.txt");
    git(w.path, "commit", "-qam", 'one "quoted" subject');
    await writeFile(inTree("image"), "x\0z");
    git(w.path, "rm", "-q", "b.txt");
    git(w.path, "commit", "-qam", "two é");
    await writeFile(inTree("a.txt"), "one\nTWO\nthree\nfour\n");
    await writeFile(inTree("staged"), "s\n");
    git(w.path, "add", "staged");
    await writeFile(inTree("new"), "1\n2");
    await writeFile(inTree("ignored"), "no\n");
    // A commit on main that the branch does not have is no change of the branch.
    await writeFile(join(repo, "main-only"), "m\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "on main");

    const r = await branchChanges(w);
    expect(r.commits).toEqual(
      ["daemon/b1/w1", "daemon/b1/w1~1"].map((ref, i) => ({ sha: git(repo, "rev-parse", ref), subject: ["two é", 'one "quoted" subject'][i], at_ms: Number(git(repo, "log", "-1", "--format=%ct", ref)) * 1000 })),
    );
    expect([r.commits_more, r.files_more]).toEqual([0, 0]);
    expect(r.files).toEqual([
      { path: "a.txt", state: "changed", added: 3, removed: 1, committed: true, uncommitted: true },
      { path: "b.txt", state: "deleted", added: 0, removed: 1, committed: true, uncommitted: false },
      { path: "image", state: "changed", added: null, removed: null, committed: true, uncommitted: false },
      { path: "longer.txt", from: "long.txt", state: "renamed", added: 0, removed: 0, committed: true, uncommitted: false },
      { path: "new", state: "added", added: 2, removed: 0, committed: false, uncommitted: true },
      { path: "staged", state: "added", added: 1, removed: 0, committed: false, uncommitted: true },
    ]);

    // Merged: only what is not committed is left.
    git(repo, "merge", "-q", "--no-edit", "daemon/b1/w1");
    const merged = await branchChanges(w);
    expect(merged.commits).toEqual([]);
    expect(merged.files.map((f) => [f.path, f.added, f.committed, f.uncommitted])).toEqual([["a.txt", 1, false, true], ["new", 2, false, true], ["staged", 1, false, true]]);
  });

  it("gives names with blanks, quotes, newlines and other letters as they are, committed or not", async () => {
    const names = [" lead", 'say "hi"', "två\tfiler é", "new\nline", ":(top)x", "-dash"];
    for (const name of names) await writeFile(inTree(name), "x\n");
    const all = (how: string): string[] => [...names].sort().map((n) => `added ${n} +1 -0 ${how}`);
    expect(await brief()).toEqual(all("u"));
    git(w.path, "add", ".");
    expect(await brief()).toEqual(all("u"));
    git(w.path, "commit", "-qm", "names");
    expect(await brief()).toEqual(all("c"));
  });

  it("leaves out files that were only touched or changed back, and does not write the index", async () => {
    await writeFile(inTree("a.txt"), "other\n");
    await writeFile(inTree("image"), "x\0z");
    git(w.path, "commit", "-qam", "change");
    await writeFile(inTree("a.txt"), "one\ntwo\n");
    await writeFile(inTree("image"), "x\0y");
    await utimes(inTree("b.txt"), 1, 1);
    await utimes(inTree("long.txt"), 1, 1);
    await chmod(inTree("long.txt"), 0o755);
    const index = git(w.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const state = async () => [await readFile(index), (await lstat(index)).mtimeMs, (await lstat(index)).ino, git(repo, "for-each-ref"), git(repo, "count-objects", "-v")];
    const before = await state();
    // The file's mode did change.
    expect(await brief()).toEqual(["changed long.txt +0 -0 u"]);
    expect(await state()).toEqual(before);
  });

  it("counts an untracked file as git would, and not a binary or a large one, a link or a repository", async () => {
    await writeFile(inTree("binary"), "a\0b\n");
    await writeFile(inTree("empty"), "");
    await writeFile(inTree("large"), "x\n".repeat(600_000));
    await writeFile(inTree("limit"), "x".repeat(1024 * 1024 - 1) + "\n");
    await symlink("/nowhere", inTree("link"));
    await mkdir(inTree("nested"));
    git(inTree("nested"), "init", "-q");
    expect(await brief()).toEqual(["added binary +null -null u", "added empty +0 -0 u", "added large +null -0 u", "added limit +1 -0 u", "added link +1 -0 u", "added nested/ +null -0 u"]);
  });

  it("shows a file that git no longer tracks but the folder still has once, and only when it differs", async () => {
    git(w.path, "rm", "-q", "--cached", "a.txt", "b.txt");
    await writeFile(inTree("a.txt"), "one\n2\n3\n");
    await utimes(inTree("long.txt"), 1, 1);
    const index = git(w.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const before = [await readFile(index), (await lstat(index)).ino];
    expect(await brief()).toEqual(["changed a.txt +2 -1 u"]);
    expect([await readFile(index), (await lstat(index)).ino]).toEqual(before);
  });

  it("reads a link in a file's place, and a merge of main that is still in conflict", async () => {
    await writeFile(inTree("a.txt"), "mine\n");
    git(w.path, "commit", "-qam", "mine");
    await unlink(inTree("b.txt"));
    await symlink("a.txt", inTree("b.txt"));
    await writeFile(join(repo, "a.txt"), "theirs\n");
    await writeFile(join(repo, "from-main"), "m\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "theirs");
    git(w.path, "stash", "-q");
    expect(() => git(w.path, "merge", "main")).toThrow();
    expect((await branchChanges(w)).files.map((f) => [f.state, f.path, f.committed, f.uncommitted])).toEqual([["changed", "a.txt", true, true], ["added", "from-main", false, true]]);
    // Settled by hand: the merge's own change of a.txt is the branch's, main's file is not.
    await writeFile(inTree("a.txt"), "both\n");
    git(w.path, "commit", "-qam", "merge main");
    expect(await brief()).toEqual(["changed a.txt +1 -1 c"]);
    git(w.path, "stash", "pop", "-q");
    expect((await branchChanges(w)).files.map((f) => [f.state, f.path, f.uncommitted])).toEqual([["changed", "a.txt", false], ["changed", "b.txt", true]]);
  });

  it("answers from the branch alone when the folder is gone, and refuses when both are", async () => {
    await writeFile(inTree("a.txt"), "one\n");
    git(w.path, "commit", "-qam", "less");
    await writeFile(inTree("new"), "x\n");
    await rm(w.path, { recursive: true });
    const r = await branchChanges(w);
    expect([r.commits.map((c) => c.subject), r.files]).toEqual([["less"], [{ path: "a.txt", state: "changed", added: 0, removed: 1, committed: true, uncommitted: false }]]);
    git(repo, "worktree", "prune");
    git(repo, "branch", "-q", "-D", "daemon/b1/w1");
    await expect(branchChanges(w)).rejects.toThrow("the worktree and its branch daemon/b1/w1 are gone");
  });

  it("lists at most 50 commits and 200 files, and counts the rest", async () => {
    for (let i = 0; i < 52; i++) git(w.path, "commit", "-q", "--allow-empty", "-m", `c${i}`);
    for (let i = 0; i < 203; i++) await writeFile(inTree(`f${String(i).padStart(3, "0")}`), "x\n");
    const r = await branchChanges(w);
    expect([r.commits.length, r.commits[0]!.subject, r.commits[49]!.subject, r.commits_more]).toEqual([50, "c51", "c2", 2]);
    expect([r.files.length, r.files[0]!.path, r.files[199]!.path, r.files_more]).toEqual([200, "f000", "f199", 3]);
    expect(r.files.every((f) => f.added === 1)).toBe(true);
  });

  it("says where the worktree is when the member switched it off its branch, and lists what the worktree holds", async () => {
    git(w.path, "switch", "-q", "-c", "feature");
    await writeFile(inTree("a.txt"), "mine\n");
    git(w.path, "commit", "-qam", "on another branch");
    const there = await branchChanges(w);
    expect([there.branch, there.elsewhere, there.commits.map((c) => c.subject)]).toEqual(["daemon/b1/w1", "feature", ["on another branch"]]);
    expect(await brief()).toEqual(["changed a.txt +1 -2 c"]);

    git(w.path, "switch", "-q", "--detach");
    expect((await branchChanges(w)).elsewhere).toBe(`a detached commit (${git(w.path, "rev-parse", "--short=7", "HEAD")})`);
    git(w.path, "switch", "-q", "daemon/b1/w1");
    expect([(await branchChanges(w)).elsewhere, await brief()]).toEqual([null, []]);
  });

  it("reads a link that git no longer tracks as the link it is, and one that leads nowhere spoils nothing", async () => {
    await symlink("a.txt", join(repo, "link"));
    await symlink("a.txt", join(repo, "moved"));
    await symlink("nowhere", join(repo, "dangling"));
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "links");
    git(w.path, "merge", "-q", "main");
    git(w.path, "rm", "-q", "--cached", "link", "moved", "dangling", "image");
    await unlink(inTree("moved"));
    await symlink("b.txt", inTree("moved"));
    expect((await branchChanges(w)).files.map((f) => [f.state, f.path])).toEqual([["changed", "moved"]]);
  });

  it("counts the files not committed as the branch's card does: each file of a new folder", async () => {
    await mkdir(inTree("cart"));
    for (const name of ["a", "b", "c"]) await writeFile(inTree(`cart/${name}`), "x\n");
    expect((await branchState(w))?.uncommitted).toBe(3);
    expect((await branchChanges(w)).files.filter((f) => f.uncommitted)).toHaveLength(3);
  });

  it("says what git said when it fails", async () => {
    await rm(join(repo, ".git"), { recursive: true });
    await expect(branchChanges(w)).rejects.toThrow(/^git rev-parse failed: .*not a git repository/);
  });
});
