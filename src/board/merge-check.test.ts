/**
 * Would a member's branch merge? The parsing on its own, then the check against real repositories,
 * and against a stand-in for git where the installed one cannot be made to fail.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rm, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { alternateEntry, branchState, createWorktree, mergeCheck, parseConflicts, type WorktreeInfo } from "./worktree.js";

const TREE = "a".repeat(40);

describe("reading git's answer", () => {
  it("takes the names after the tree, each once and in path order, as they are", () => {
    expect(parseConflicts(`${TREE}\0`)).toEqual([]);
    expect(parseConflicts(`${TREE}\0src/b\0a "b"\nc\0src/b\0 lead\0`)).toEqual([" lead", 'a "b"\nc', "src/b"]);
  });

  it("quotes an object folder that git would not read as one entry of its list", () => {
    expect(["/a b/objects", "/a:b/objects", '/a:"b\\c'].map(alternateEntry)).toEqual(["/a b/objects", '"/a:b/objects"', '"/a:\\"b\\\\c"']);
  });
});

describe("a merge that is only tried", () => {
  let root: string;
  let repo: string;
  let scratch: string;
  let w: WorktreeInfo;
  const savedPath = process.env["PATH"];

  const git = (cwd: string, ...args: string[]): string => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const commit = (cwd: string): void => {
    git(cwd, "add", "-A");
    git(cwd, "commit", "-q", "-m", "work");
  };
  /** Commits `files` in the main checkout and in the worktree, each with its own content. */
  const both = async (...files: string[]): Promise<void> => {
    for (const [dir, text] of [[repo, "main\n"], [w.path, "branch\n"]] as const) {
      for (const f of files) await writeFile(join(dir, f), text);
      commit(dir);
    }
  };
  const check = () => mergeCheck(repo, w.branch, scratch);
  /** Every file of the repository's own folder, with its size and when it was last written. */
  const held = (dir = join(repo, ".git")): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .map((f) => ({ f, s: statSync(join(dir, f)) }))
      .filter(({ s }) => s.isFile())
      .map(({ f, s }) => `${f} ${s.size} ${s.mtimeMs}`)
      .sort();
  /** Makes `command` answer `git merge-tree`; every other git command goes to the real one. */
  const standIn = async (command: string): Promise<void> => {
    const bin = join(root, "bin");
    await mkdir(bin);
    await writeFile(join(bin, "git"), `#!/bin/sh\ncase " $* " in *" merge-tree "*) echo "$GIT_OBJECT_DIRECTORY" >> '${root}/calls'; ${command};; esac\nPATH='${savedPath}' exec git "$@"\n`, { mode: 0o755 });
    process.env["PATH"] = `${bin}:${savedPath}`;
  };
  const calls = (): string[] => readFileSync(join(root, "calls"), "utf8").trim().split("\n");

  beforeEach(async () => {
    root = await mkdtemp("/tmp/daemon-merge-");
    repo = join(root, "repo");
    scratch = join(root, "tmp");
    await mkdir(repo);
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@t");
    await writeFile(join(repo, "a.txt"), "one\n");
    await writeFile(join(repo, "b.txt"), "1\n2\n3\n4\n5\n");
    commit(repo);
    w = await createWorktree({ from: repo, stateDir: join(root, "state"), board: 1, handle: "w1" });
  });
  afterEach(async () => {
    process.env["PATH"] = savedPath;
    await rm(root, { recursive: true, force: true });
  });

  it("is clean when the two changed different files, and writes nothing into the repository", async () => {
    await writeFile(join(repo, "main.txt"), "m\n");
    commit(repo);
    await writeFile(join(w.path, "a.txt"), "two\n");
    commit(w.path);
    const before = held();
    expect(await check()).toEqual({ state: "clean" });
    expect([held(), readdirSync(scratch)]).toEqual([before, []]);
    // The same command without the folder of its own does store objects: the comparison would show it.
    git(repo, "merge-tree", "--write-tree", "HEAD", w.branch);
    expect(held().length).toBeGreaterThan(before.length);
  });

  it("names the file of a conflict, as the merge itself then does, and writes nothing into the repository", async () => {
    await both("a.txt");
    const before = held();
    expect(await check()).toEqual({ state: "conflicts", files: ["a.txt"], files_more: 0 });
    expect([held(), readdirSync(scratch)]).toEqual([before, []]);
    expect(spawnSync("git", ["-C", repo, "merge", w.branch]).status).toBe(1);
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("a.txt");
  });

  it("names at most 20 files and counts the rest", async () => {
    const names = Array.from({ length: 23 }, (_, i) => `f${String(i).padStart(2, "0")}`);
    await both(...names);
    expect(await check()).toEqual({ state: "conflicts", files: names.slice(0, 20), files_more: 3 });
  });

  it("gives names with a blank and a newline as they are", async () => {
    await both("a b", " c\nd\n");
    expect(await check()).toEqual({ state: "conflicts", files: [" c\nd\n", "a b"], files_more: 0 });
  });

  it("finds a file renamed on the branch and deleted in the main checkout", async () => {
    git(repo, "rm", "-q", "b.txt");
    commit(repo);
    git(w.path, "mv", "b.txt", "c.txt");
    commit(w.path);
    expect(await check()).toEqual({ state: "conflicts", files: ["c.txt"], files_more: 0 });
  });

  it("names a file whose path became a folder in the main checkout as the merge itself then does", async () => {
    await mkdir(join(repo, "cart"));
    await writeFile(join(repo, "cart", "x"), "x\n");
    commit(repo);
    await writeFile(join(w.path, "cart"), "a file\n");
    commit(w.path);
    expect(await check()).toEqual({ state: "conflicts", files: ["cart~daemon_b1_w1"], files_more: 0 });
    expect(spawnSync("git", ["-C", repo, "merge", w.branch]).status).toBe(1);
    expect(git(repo, "diff", "--name-only", "--diff-filter=U")).toBe("cart~daemon_b1_w1");
  });

  it("does not look at what is not committed on either side", async () => {
    await writeFile(join(w.path, "a.txt"), "two\n");
    commit(w.path);
    await writeFile(join(repo, "a.txt"), "main, not committed\n");
    await writeFile(join(w.path, "b.txt"), "branch, not committed\n");
    expect(await check()).toEqual({ state: "clean" });
  });

  it("finds the objects of a linked worktree, and of a repository whose path has a colon and a quote", async () => {
    await both("a.txt");
    // Here HEAD is the worktree's, and its objects are in the main checkout.
    expect(await mergeCheck(w.path, "main", scratch)).toEqual({ state: "conflicts", files: ["a.txt"], files_more: 0 });
    const odd = join(root, 'o:d"d');
    git(root, "clone", "-q", repo, odd);
    git(odd, "branch", w.branch, `origin/${w.branch}`);
    expect(await mergeCheck(odd, w.branch, scratch)).toEqual({ state: "conflicts", files: ["a.txt"], files_more: 0 });
  });

  it("is not known for histories with no common commit", async () => {
    git(w.path, "checkout", "-q", "--orphan", "other");
    await writeFile(join(w.path, "own.txt"), "x\n"); // else it is the first commit again, made in the same second
    commit(w.path);
    git(w.path, "branch", "-f", w.branch, "other");
    expect(await check()).toEqual({ state: "unknown", reason: "the two have no common commit" });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("is not known, and no conflict, when the branch went meanwhile: git then ends as for a conflict, with nothing printed", async () => {
    expect(await mergeCheck(repo, "daemon/b1/gone", scratch)).toEqual({ state: "unknown", reason: "git failed: merge-tree: daemon/b1/gone - not something we can merge" });
    expect(readdirSync(scratch)).toEqual([]);
  });

  it("is part of a branch's state: null once it is merged, and there when only the branch is left", async () => {
    await writeFile(join(w.path, "a.txt"), "two\n");
    commit(w.path);
    expect(await branchState(w, scratch)).toMatchObject({ ahead: 1, merge_check: { state: "clean" } });
    await rm(w.path, { recursive: true });
    expect(await branchState(w, scratch)).toMatchObject({ path: null, ahead: 1, merge_check: { state: "clean" } });
    git(repo, "merge", "-q", w.branch);
    expect(await branchState(w, scratch)).toMatchObject({ ahead: 0, merge: null, merge_check: null });
  });

  it("is not known when git fails, with the first line it said, and the rest of the state is there", async () => {
    await both("a.txt");
    await standIn('echo half > "$GIT_OBJECT_DIRECTORY/half"; echo "fatal: no luck" >&2; echo more >&2; exit 128');
    expect(await branchState(w, scratch)).toMatchObject({ target: "main", ahead: 1, merge_check: { state: "unknown", reason: "git failed: fatal: no luck" } });
    expect([calls().length, readdirSync(scratch)]).toEqual([1, []]);
  });

  it("cuts a long reason", async () => {
    await both("a.txt");
    await standIn(`echo ${"x".repeat(300)} >&2; exit 128`);
    expect(await check()).toEqual({ state: "unknown", reason: `git failed: ${"x".repeat(187)}…` });
  });

  it("is not known when git takes too long, and the temporary folder goes then too", async () => {
    await both("a.txt");
    await standIn('echo half > "$GIT_OBJECT_DIRECTORY/half"; exec sleep 60');
    expect(await mergeCheck(repo, w.branch, scratch, 2000)).toEqual({ state: "unknown", reason: "git gave no answer within 2 s" });
    expect([calls()[0]!.startsWith(`${scratch}/merge-`), existsSync(calls()[0]!), readdirSync(scratch)]).toEqual([true, false, []]);
  });

  it("is not known when no temporary folder can be made, or the repository is gone", async () => {
    await both("a.txt");
    await writeFile(scratch, "a file");
    expect(await check()).toEqual({ state: "unknown", reason: expect.stringMatching(/^no temporary folder: E/) });
    await unlink(scratch);
    expect(await mergeCheck(join(root, "none"), w.branch, scratch)).toEqual({ state: "unknown", reason: expect.stringMatching(/^git failed: fatal: /) });
  });

  it("asks a git that does not know the option once, and never again", async () => {
    await both("a.txt");
    await standIn('echo "usage: git merge-tree <base> <one> <two>" >&2; exit 129');
    vi.resetModules(); // what it learns is kept for the life of the process: here, of this copy
    const fresh = await import("./worktree.js");
    const answer = { state: "unknown", reason: "this git cannot try a merge; git 2.38 or later can" };
    expect(await fresh.mergeCheck(repo, w.branch, scratch)).toEqual(answer);
    expect(await fresh.mergeCheck(repo, w.branch, scratch)).toEqual(answer);
    expect([calls().length, readdirSync(scratch)]).toEqual([1, []]);
  });
});
