/**
 * What a member's branch changed: the parsing of git's output on its own, then the whole against a
 * real repository and a real worktree.
 */
import { execFileSync } from "node:child_process";
import { chmod, lstat, mkdir, mkdtemp, readFile, rm, symlink, unlink, utimes, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { branchChanges, branchDiff, changedFiles, DIFF_LINE_CHARS, DIFF_MAX_BYTES, DIFF_MAX_LINES, parseCommits, parseDiff, parseNames, parsePatch, parseStatus, type DiffEntry, type DiffHunk } from "./changes.js";
import { branchState, createWorktree, type WorktreeInfo } from "./worktree.js";

const z = (...fields: string[]): string => fields.map((f) => `${f}\0`).join("");
const A = "a".repeat(40);
const NONE = "0".repeat(40);

/** Hunks as the lines of a unified diff, to compare them at a glance. */
const unified = (hunks: readonly DiffHunk[]): string[] => hunks.flatMap((k) => [k.header, ...k.lines.map((l) => `${{ context: " ", added: "+", removed: "-", note: "\\ " }[l.kind]}${l.text}`)]);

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

describe("reading a patch", () => {
  const read = (lines: string[], most?: { lines: number; bytes: number }) => parsePatch(lines.map((l) => `${l}\n`).join(""), most);

  it("reads a renamed file's hunks, with what stands after a header's @@", () => {
    const hunks = ["@@ -1,3 +1,2 @@", " one", "-two", " three", "@@ -20 +19,2 @@ function cart() {", "-x", "+y", "+"];
    const r = read(["diff --git a/old b/new", "similarity index 80%", "rename from old", "rename to new", "index 1..2 100644", "--- a/old", "+++ b/new", ...hunks]);
    expect(r).toEqual({
      binary: false,
      cut: false,
      hunks: [
        { header: "@@ -1,3 +1,2 @@", lines: [{ kind: "context", text: "one" }, { kind: "removed", text: "two" }, { kind: "context", text: "three" }] },
        { header: "@@ -20 +19,2 @@ function cart() {", lines: [{ kind: "removed", text: "x" }, { kind: "added", text: "y" }, { kind: "added", text: "" }] },
      ],
    });
  });

  it("reads a deleted file, a missing last newline on both sides, and CRLF lines", () => {
    expect(unified(read(["diff --git a/f b/f", "deleted file mode 100644", "--- a/f", "+++ /dev/null", "@@ -1,2 +0,0 @@", "-a", "-b"]).hunks)).toEqual(["@@ -1,2 +0,0 @@", "-a", "-b"]);
    expect(read(["@@ -1 +1 @@", "-a", "\\ No newline at end of file", "+b", "\\ No newline at end of file"]).hunks[0]!.lines).toEqual([
      { kind: "removed", text: "a" },
      { kind: "note", text: "No newline at end of file" },
      { kind: "added", text: "b" },
      { kind: "note", text: "No newline at end of file" },
    ]);
    expect(read(["@@ -1,2 +1,2 @@", " same\r", "-a\r", "+a"]).hunks[0]!.lines.map((l) => l.text)).toEqual(["same\r", "a\r", "a"]);
  });

  it("takes lines of a hunk that look like headers for the lines they are, and reads both parts of a file that became a link", () => {
    const hunk = ["@@ -1,4 +1,4 @@", "--- a/f", "-@@ -1 +1 @@", "+++ b/f", "+Binary files a and b differ", " diff --git a/f b/f", " \\ x"];
    expect(unified(read(["--- a/f", "+++ b/f", ...hunk]).hunks)).toEqual(hunk);
    const parts = [["@@ -1 +0,0 @@", "-a"], ["@@ -0,0 +1 @@", "+target", "\\ No newline at end of file"]];
    expect(unified(read(["diff --git a/f b/f", "deleted file mode 100644", "--- a/f", "+++ /dev/null", ...parts[0]!, "diff --git a/f b/f", "new file mode 120000", "--- /dev/null", "+++ b/f", ...parts[1]!]).hunks)).toEqual(parts.flat());
  });

  it("has no hunks for a binary file, a rename alone and nothing", () => {
    expect(read(["diff --git a/i b/i", "index 1..2 100644", "Binary files a/i and b/i differ"])).toEqual({ binary: true, hunks: [], cut: false });
    expect(read(["diff --git a/o b/n", "similarity index 100%", "rename from o", "rename to n"])).toEqual({ binary: false, hunks: [], cut: false });
    expect(parsePatch("")).toEqual({ binary: false, hunks: [], cut: false });
  });

  it("stops at the limit of lines, headers counted, and of bytes, with no header left alone, and shortens a long line", () => {
    const two = ["@@ -0,0 +1,2 @@", "+a", "+b", "@@ -9,0 +12 @@", "+c"];
    const at = (lines: number, bytes = 1000) => {
      const r = read(two, { lines, bytes });
      return [unified(r.hunks), r.cut];
    };
    expect(at(5)).toEqual([two, false]);
    expect(at(4)).toEqual([two.slice(0, 3), true]); // the second header would have no line
    expect(at(2)).toEqual([two.slice(0, 2), true]);
    // A header of 15 characters and a line of one, each with its newline: 18 bytes. "b" passes them.
    expect(at(5, 18)).toEqual([two.slice(0, 2), true]);
    expect(at(5, 17)).toEqual([[], true]);
    expect(read(["@@ -0,0 +1 @@", "+éé"], { lines: 5, bytes: 18 }).cut).toBe(true); // bytes, not characters
    const long = read(["@@ -0,0 +1,2 @@", `+${"x".repeat(DIFF_LINE_CHARS)}`, `+${"y".repeat(DIFF_LINE_CHARS + 1)}`]);
    expect([long.cut, long.hunks[0]!.lines.map((l) => l.text)]).toEqual([false, ["x".repeat(DIFF_LINE_CHARS), `${"y".repeat(DIFF_LINE_CHARS - 1)}…`]]);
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
    expect((await branchState(w, join(root, "tmp")))?.uncommitted).toBe(3);
    expect((await branchChanges(w)).files.filter((f) => f.uncommitted)).toHaveLength(3);
  });

  /** One file's diff as text, with its state, and `binary` and `cut` when they are set. */
  const diff = async (name: string): Promise<string[]> => {
    const d = await branchDiff(w, name);
    return [`${d.state} ${d.from !== undefined ? `${d.from} -> ` : ""}${d.path}`, ...(d.binary ? ["binary"] : []), ...unified(d.hunks), ...(d.cut ? ["cut"] : [])];
  };

  it("gives one file's diff from the merge base to what the worktree holds, whatever the user's git config says", async () => {
    for (const [key, value] of [["diff.context", "0"], ["diff.noprefix", "true"], ["diff.suppressBlankEmpty", "true"], ["color.ui", "always"], ["diff.external", "false"]]) git(repo, "config", key!, value!);
    await writeFile(join(repo, "blank"), "\n\n1\n\n\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "blank lines");
    git(w.path, "merge", "-q", "main");

    await writeFile(inTree("a.txt"), "one\nTWO\n");
    await writeFile(inTree("blank"), "\n\n2\n\n\n");
    await writeFile(inTree("image"), "x\0z");
    git(w.path, "rm", "-q", "b.txt");
    git(w.path, "mv", "long.txt", "longer.txt");
    git(w.path, "commit", "-qam", "work");
    await writeFile(inTree("a.txt"), "one\nTWO\nthree"); // and more that is not committed
    await writeFile(inTree("longer.txt"), "1\n2\n3\n4\n5\n6\n7\neight\n");
    await writeFile(inTree("staged"), "s\n");
    git(w.path, "add", "staged");
    // On main since: no part of the member's diff.
    await writeFile(join(repo, "a.txt"), "zero\none\ntwo\n");
    git(repo, "commit", "-qam", "on main");

    expect(await branchDiff(w, "a.txt")).toEqual({
      branch: "daemon/b1/w1",
      elsewhere: null,
      target: "main",
      path: "a.txt",
      state: "changed",
      binary: false,
      hunks: [
        {
          header: "@@ -1,2 +1,3 @@",
          lines: [
            { kind: "context", text: "one" },
            { kind: "removed", text: "two" },
            { kind: "added", text: "TWO" },
            { kind: "added", text: "three" },
            { kind: "note", text: "No newline at end of file" },
          ],
        },
      ],
      cut: false,
    });
    expect(await diff("blank")).toEqual(["changed blank", "@@ -1,5 +1,5 @@", " ", " ", "-1", "+2", " ", " "]);
    expect(await diff("image")).toEqual(["changed image", "binary"]);
    expect(await diff("b.txt")).toEqual(["deleted b.txt", "@@ -1 +0,0 @@", "-b"]);
    expect(await diff("longer.txt")).toEqual(["renamed long.txt -> longer.txt", "@@ -5,4 +5,4 @@", " 5", " 6", " 7", "-8", "+eight"]);
    expect(await diff("staged")).toEqual(["added staged", "@@ -0,0 +1 @@", "+s"]);
  });

  it("shows an untracked file as all added, and says which has no lines to show", async () => {
    await writeFile(inTree("new"), "1\n2");
    await writeFile(inTree("one"), "x\r\n");
    await writeFile(inTree("empty"), "");
    await writeFile(inTree("binary"), "a\0b\n");
    await writeFile(inTree("large"), "x\n".repeat(600_000));
    await mkdir(inTree("nested"));
    git(inTree("nested"), "init", "-q");
    await chmod(inTree("a.txt"), 0o755);
    expect(await diff("new")).toEqual(["added new", "@@ -0,0 +1,2 @@", "+1", "+2", "\\ No newline at end of file"]);
    expect(await diff("one")).toEqual(["added one", "@@ -0,0 +1 @@", "+x\r"]);
    expect(await diff("empty")).toEqual(["added empty"]);
    expect(await diff("binary")).toEqual(["added binary", "binary"]);
    expect(await diff("large")).toEqual(["added large", "cut"]);
    expect(await diff("nested/")).toEqual(["added nested/"]);
    expect(await diff("a.txt")).toEqual(["changed a.txt"]); // only its mode
    // The same words as git has once the file is added.
    const before = [await diff("new"), await diff("one")];
    git(w.path, "add", "new", "one");
    expect([await diff("new"), await diff("one")]).toEqual(before);
    // Root reads any file, so there the read cannot fail this way.
    if (process.getuid?.() !== 0) {
      await chmod(inTree("large"), 0);
      await expect(branchDiff(w, "large")).rejects.toThrow(/^the file cannot be read: EACCES/);
    }
  });

  it("shows a file that git no longer tracks but the folder still has against what it was", async () => {
    git(w.path, "rm", "-q", "--cached", "a.txt", "b.txt");
    await writeFile(inTree("a.txt"), "one\n2\n");
    expect(await diff("a.txt")).toEqual(["changed a.txt", "@@ -1,2 +1,2 @@", " one", "-two", "+2"]);
    await expect(branchDiff(w, "b.txt")).rejects.toThrow('"b.txt" does not differ on daemon/b1/w1');
  });

  it("takes a path as it is: one with a star, a blank, quotes or a newline names that file alone", async () => {
    const names = ["*", "a*", "a b", 'say "hi"', "new\nline", ":(top)x", "-dash", "[a]", "\\a"];
    for (const name of [...names, "ab", "abc", "x"]) await writeFile(inTree(name), `${name.length}\n`);
    const all = async (): Promise<string[][]> => Promise.all(names.map(diff));
    const want = names.map((name) => [`added ${name}`, "@@ -0,0 +1 @@", `+${name.length}`]);
    expect(await all()).toEqual(want);
    git(w.path, "add", ".");
    expect(await all()).toEqual(want);
    git(w.path, "commit", "-qm", "names");
    expect(await all()).toEqual(want);
    // A pattern that matches files, but is the name of none.
    for (const pattern of ["a?", "*b", ":(glob)*", "."]) await expect(branchDiff(w, pattern)).rejects.toThrow(`${JSON.stringify(pattern)} does not differ on daemon/b1/w1`);
  });

  it("refuses the diff of a file whose name is not UTF-8, which it could only ask git for by another name", async () => {
    // The name as bytes: Latin-1 "café.txt". Read as UTF-8 it has U+FFFD where the é was.
    execFileSync("sh", ["-c", `printf 'x\\n' > "$(printf 'caf\\351.txt')"`], { cwd: w.path });
    const listed = (await branchChanges(w)).files.map((f) => f.path);
    expect(listed).toEqual(["caf\uFFFD.txt"]);
    await expect(branchDiff(w, listed[0]!)).rejects.toThrow(/is not UTF-8/);
  });

  it("keeps a file apart from the files of a folder that took its place, or whose place it took", async () => {
    await mkdir(join(repo, "dir"));
    await writeFile(join(repo, "dir/x"), "dir x\n");
    await writeFile(join(repo, "dir/y"), "a\nb\nc\nd\n");
    await writeFile(join(repo, "file"), "e\nf\ng\nh\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "a folder and a file");
    git(w.path, "merge", "-q", "main");
    // The folder becomes a file, one of its files moves away; the file moves into a folder of its name.
    git(w.path, "mv", "dir/y", "y");
    git(w.path, "rm", "-q", "dir/x");
    await writeFile(inTree("dir"), "now a file\n");
    git(w.path, "mv", "file", "tmp");
    await mkdir(inTree("file"));
    git(w.path, "mv", "tmp", "file/moved");
    await writeFile(inTree("file/moved"), "e\nf\ng\nH\n");
    await writeFile(inTree("file/other"), "other\n");
    git(w.path, "add", ".");
    const check = async (): Promise<void> => {
      expect(await diff("dir")).toEqual(["added dir", "@@ -0,0 +1 @@", "+now a file"]);
      expect(await diff("dir/x")).toEqual(["deleted dir/x", "@@ -1 +0,0 @@", "-dir x"]);
      expect(await diff("y")).toEqual(["renamed dir/y -> y"]);
      expect(await diff("file/moved")).toEqual(["renamed file -> file/moved", "@@ -1,4 +1,4 @@", " e", " f", " g", "-h", "+H"]);
      expect(await diff("file/other")).toEqual(["added file/other", "@@ -0,0 +1 @@", "+other"]);
    };
    await check();
    git(w.path, "commit", "-qm", "swap");
    await check();
    await rm(w.path, { recursive: true });
    await check();
  });

  it("refuses a path that is none of the files, and reads nothing outside the worktree", async () => {
    await writeFile(join(root, "secret"), "secret\n");
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside/b"), "secret\n");
    await writeFile(inTree("new"), "x\n");
    const up = "../../../../secret"; // the worktree is state/worktrees/b1/w1
    expect(await readFile(inTree(up), "utf8")).toBe("secret\n");
    for (const name of [up, `./${up}`, join(root, "secret"), inTree("new"), "./new", "new/../new", "", "nowhere", "b.txt", ".git", "new\0"])
      await expect(branchDiff(w, name)).rejects.toThrow(`${JSON.stringify(name)} does not differ on daemon/b1/w1`);

    // A link is its target's path, in git or not, and in a file's place; what is behind it is not read.
    await symlink(join(root, "secret"), inTree("link"));
    await symlink(join(root, "outside"), inTree("folder"));
    await unlink(inTree("b.txt"));
    await symlink(join(root, "secret"), inTree("b.txt"));
    const link = (name: string, target: string): string[] => [`added ${name}`, "@@ -0,0 +1 @@", `+${join(root, target)}`, "\\ No newline at end of file"];
    const links = async (): Promise<void> => {
      expect(await diff("link")).toEqual(link("link", "secret"));
      expect(await diff("folder")).toEqual(link("folder", "outside"));
      expect(await diff("b.txt")).toEqual(["changed b.txt", "@@ -1 +0,0 @@", "-b", "@@ -0,0 +1 @@", `+${join(root, "secret")}`, "\\ No newline at end of file"]);
      await expect(branchDiff(w, "folder/b")).rejects.toThrow('"folder/b" does not differ on daemon/b1/w1');
    };
    await links();
    git(w.path, "add", ".");
    await links();
  });

  it("shows a tracked file as deleted when a link to a folder outside took its folder's place", async () => {
    await mkdir(join(repo, "sub"));
    await writeFile(join(repo, "sub/b"), "mine\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "sub");
    git(w.path, "merge", "-q", "main");
    await mkdir(join(root, "outside"));
    await writeFile(join(root, "outside/b"), "secret\n");
    await rm(inTree("sub"), { recursive: true });
    await symlink(join(root, "outside"), inTree("sub"));
    expect(await diff("sub/b")).toEqual(["deleted sub/b", "@@ -1 +0,0 @@", "-mine"]);
    git(w.path, "rm", "-q", "--cached", "sub/b");
    expect(await diff("sub/b")).toEqual(["deleted sub/b", "@@ -1 +0,0 @@", "-mine"]);
  });

  it("cuts a long diff, tracked or not, and a line too long to read whole", async () => {
    const rows = Array.from({ length: 2500 }, (_, i) => String(i));
    await writeFile(inTree("rows"), rows.map((r) => `${r}\n`).join(""));
    await writeFile(inTree("wide"), `${"w".repeat(1000)}\n`.repeat(500));
    const check = async (): Promise<void> => {
      const [long, wide] = [await branchDiff(w, "rows"), await branchDiff(w, "wide")];
      expect([long.cut, long.hunks.length, long.hunks[0]!.header]).toEqual([true, 1, "@@ -0,0 +1,2500 @@"]);
      expect(long.hunks[0]!.lines.map((l) => l.text)).toEqual(rows.slice(0, DIFF_MAX_LINES - 1)); // the header is one of them
      expect([wide.cut, wide.hunks[0]!.lines.length]).toEqual([true, Math.floor((DIFF_MAX_BYTES - "@@ -0,0 +1,500 @@\n".length) / 1001)]);
    };
    await check();
    git(w.path, "add", ".");
    await check();
    // Past what is read of git's patch (4 MiB): one line that never ends there, then many short ones.
    await writeFile(inTree("one-line"), "z".repeat(5 * 1024 * 1024));
    await writeFile(inTree("many"), "0123456\n".repeat(700_000));
    git(w.path, "add", ".");
    expect((await branchDiff(w, "one-line")).hunks).toEqual([{ header: "@@ -0,0 +1 @@", lines: [{ kind: "added", text: `${"z".repeat(DIFF_LINE_CHARS - 1)}…` }] }]);
    expect((await branchDiff(w, "one-line")).cut).toBe(true);
    const many = await branchDiff(w, "many");
    expect([many.cut, many.hunks[0]!.lines.length]).toEqual([true, DIFF_MAX_LINES - 1]);
  });

  it("gives the diff of a file past the 200 that are listed", async () => {
    for (let i = 0; i < 203; i++) await writeFile(inTree(`f${String(i).padStart(3, "0")}`), "x\n");
    expect((await branchChanges(w)).files.some((f) => f.path === "f202")).toBe(false);
    expect(await diff("f202")).toEqual(["added f202", "@@ -0,0 +1 @@", "+x"]);
  });

  it("gives a diff from the branch alone when the folder is gone, and says where a worktree is that left its branch", async () => {
    git(w.path, "switch", "-q", "-c", "feature");
    await writeFile(inTree("a.txt"), "there\n");
    git(w.path, "commit", "-qam", "on another branch");
    expect([(await branchDiff(w, "a.txt")).elsewhere, await diff("a.txt")]).toEqual(["feature", ["changed a.txt", "@@ -1,2 +1 @@", "-one", "-two", "+there"]]);
    await expect(branchDiff(w, "b.txt")).rejects.toThrow('"b.txt" does not differ on feature');

    git(w.path, "switch", "-q", "daemon/b1/w1");
    await writeFile(inTree("a.txt"), "one\n");
    git(w.path, "commit", "-qam", "less");
    await writeFile(inTree("a.txt"), "not committed\n");
    await writeFile(inTree("new"), "x\n");
    await rm(w.path, { recursive: true });
    expect([(await branchDiff(w, "a.txt")).elsewhere, await diff("a.txt")]).toEqual([null, ["changed a.txt", "@@ -1,2 +1 @@", " one", "-two"]]);
    await expect(branchDiff(w, "new")).rejects.toThrow('"new" does not differ on daemon/b1/w1');
    git(repo, "worktree", "prune");
    git(repo, "branch", "-q", "-D", "daemon/b1/w1");
    await expect(branchDiff(w, "a.txt")).rejects.toThrow("the worktree and its branch daemon/b1/w1 are gone");
  });

  it("writes no index, ref or object for a diff", async () => {
    await writeFile(inTree("a.txt"), "other\n");
    await writeFile(inTree("new"), "x\n");
    git(w.path, "rm", "-q", "--cached", "b.txt");
    await writeFile(inTree("b.txt"), "changed\n");
    await utimes(inTree("long.txt"), 1, 1);
    const index = git(w.path, "rev-parse", "--path-format=absolute", "--git-path", "index");
    const state = async () => [await readFile(index), (await lstat(index)).mtimeMs, (await lstat(index)).ino, git(repo, "for-each-ref"), git(repo, "count-objects", "-v")];
    const before = await state();
    for (const name of ["a.txt", "new", "b.txt"]) expect((await branchDiff(w, name)).hunks).toHaveLength(1);
    expect(await state()).toEqual(before);
  });

  it("says what git said when it fails", async () => {
    await rm(join(repo, ".git"), { recursive: true });
    await expect(branchChanges(w)).rejects.toThrow(/^git rev-parse failed: .*not a git repository/);
    await expect(branchDiff(w, "a.txt")).rejects.toThrow(/^git rev-parse failed: .*not a git repository/);
  });
});
