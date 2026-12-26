/**
 * Phase F: worktrees. A worker spawned with workspace "worktree" works in its own checkout on its own
 * branch; on retire, the worktree goes away only when nothing would be lost.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";
import { branchFor, cleanupWorktree, createWorktree } from "./worktree.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let repo: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let logs: string[];
/** The project's `worktree_setup`. */
let setup: string | undefined;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();

async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-wt-"));
  repo = join(root, "repo");
  await mkdir(repo);
  git(repo, "init", "-q", "-b", "main");
  // An identity of the repository's own, which its worktrees share: a worker's own `git commit` runs
  // with the test's environment, so the file passes with no ~/.gitconfig.
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  await writeFile(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  logs = [];
  setup = undefined;
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: (m) => logs.push(m),
    worktreeSetup: (r) => (r === repo ? setup : undefined),
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("createWorktree / cleanupWorktree", () => {
  it("makes a checkout on a new branch, and removes it once merged and clean", async () => {
    const wt = await createWorktree({ from: repo, stateDir: paths.stateDir, board: 1, handle: "w1" });
    expect(wt.branch).toBe("daemon/b1/w1");
    expect(wt.path).toBe(join(paths.stateDir, "worktrees", "b1", "w1"));
    expect(wt.cwd).toBe(wt.path);
    expect(await readFile(join(wt.path, "a.txt"), "utf8")).toBe("one\n");
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("daemon/b1/w1");

    // Uncommitted work keeps it.
    await writeFile(join(wt.path, "b.txt"), "two\n");
    expect(await cleanupWorktree(wt)).toEqual({ removed: false, reason: expect.stringMatching(/uncommitted changes/) });
    // Committed but not merged keeps it.
    git(wt.path, "add", ".");
    git(wt.path, "commit", "-q", "-m", "work");
    expect(await cleanupWorktree(wt)).toEqual({ removed: false, reason: expect.stringMatching(/not merged into main.*git merge daemon\/b1\/w1/) });
    // Merged and clean: removed, branch too.
    git(repo, "merge", "-q", "daemon/b1/w1");
    expect(await cleanupWorktree(wt)).toEqual({ removed: true });
    expect(existsSync(wt.path)).toBe(false);
    expect(git(repo, "branch", "--list", "daemon/*")).toBe("");
  });

  it("a worktree with no new commits is removed straight away", async () => {
    const wt = await createWorktree({ from: repo, stateDir: paths.stateDir, board: 1, handle: "w1" });
    expect(await cleanupWorktree(wt)).toEqual({ removed: true });
  });

  it("keeps the member's place inside the repository", async () => {
    await mkdir(join(repo, "pkg"));
    await writeFile(join(repo, "pkg", "x.txt"), "x");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "pkg");
    const wt = await createWorktree({ from: join(repo, "pkg"), stateDir: paths.stateDir, board: 2, handle: "w1" });
    expect(wt.repo).toBe(repo);
    expect(wt.cwd).toBe(join(wt.path, "pkg"));
  });

  it("explains when there is no repository", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    await expect(createWorktree({ from: plain, stateDir: paths.stateDir, board: 1, handle: "w1" })).rejects.toThrow(/not inside a git repository/);
  });
});

describe("worktree workers on a board", () => {
  let b: BoardRuntime;
  beforeEach(() => {
    b = hub.create({ cwd: repo, lead: false });
  });

  it("two workers edit the same file on their own branches without touching each other or the repo", async () => {
    const w1 = await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
    const w2 = await b.spawnMember({ handle: "w2", permission: "worker", workspace: "worktree" });
    expect(w1.cwd).not.toBe(w2.cwd);
    await writeFile(join(w1.cwd, "a.txt"), "from w1\n");
    await writeFile(join(w2.cwd, "a.txt"), "from w2\n");
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("one\n");
    expect(b.worktreeOf("w1")).toMatchObject({ repo, branch: branchFor(b.id, "w1"), path: w1.cwd });
    // The event log records it, so a restart knows where the member works.
    const added = store.boardEnvelopes(b.id).map((e) => e.event).find((e) => e.type === "member_added" && e.handle === "w2");
    expect(added).toMatchObject({ cwd: w2.cwd, options: { worktree: { branch: branchFor(b.id, "w2") } } });
  });

  it("a worker's tools run in its worktree", async () => {
    fake.enqueueFor(
      "You are @w1",
      { toolCalls: [{ id: "c1", name: "shell", arguments: { command: "git rev-parse --abbrev-ref HEAD && echo hi > new.txt && git add . && git commit -qm w1" } }] },
      { text: "committed" },
    );
    await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => fake.requests.length === 2 && b.working === 0, "w1 to finish");
    const result = store.traceEnvelopes(b.id, "w1").find((t) => t.event.type === "tool_result")!.event;
    expect(JSON.stringify(result)).toContain(branchFor(b.id, "w1"));
    expect(existsSync(join(repo, "new.txt"))).toBe(false);
    expect(git(repo, "log", "--oneline", branchFor(b.id, "w1"))).toMatch(/w1/);
  });

  it("retire removes a clean, merged worktree, and keeps unmerged work with a note to the retirer", async () => {
    const lead = b.addMember({ handle: "lead", permission: "orchestrator" });
    expect(lead.handle).toBe("lead");
    const w1 = await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree", owner: "lead" });
    const w2 = await b.spawnMember({ handle: "w2", permission: "worker", workspace: "worktree", owner: "lead" });
    await writeFile(join(w2.cwd, "b.txt"), "unmerged\n");
    git(w2.cwd, "add", ".");
    git(w2.cwd, "commit", "-q", "-m", "w2 work");

    await b.retire("w1", "human");
    expect(existsSync(w1.cwd)).toBe(false);

    await b.retire("w2", "human");
    expect(existsSync(w2.cwd)).toBe(true);
    const note = b.posts({}).at(-1)!;
    expect(note.author).toBe("system");
    expect(note.body).toMatch(/\[worktree\][\s\S]*@w2: branch `daemon\/b\d+\/w2`[\s\S]*not merged/);

    // Once merged, the next tidy (a retire, or daemon start) removes it.
    git(repo, "merge", "-q", branchFor(b.id, "w2"));
    await hub.tidyWorktrees();
    expect(existsSync(w2.cwd)).toBe(false);
  });

  it("refuses a worktree outside a repository, and leaves nothing behind for a refused member", async () => {
    const plain = join(root, "plain");
    await mkdir(plain);
    const pb = hub.create({ cwd: plain, lead: false });
    await expect(pb.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" })).rejects.toThrow(/not inside a git repository/);
    expect(pb.members()).toEqual([]);

    // A bad model is refused after the worktree was made: the worktree is removed again.
    const strict = new BoardHub({
      ...NO_WAKE_DELAY,
      store,
      paths,
      logMessage: () => {},
      resolveModel: (m?: string): ResolvedModel => {
        if (m === "nope") throw new Error("unknown model nope");
        return { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
      },
    });
    const sb = strict.create({ cwd: repo, lead: false });
    await expect(sb.spawnMember({ handle: "w9", permission: "worker", workspace: "worktree", model: "nope" })).rejects.toThrow(/nope/);
    expect(existsSync(join(paths.stateDir, "worktrees", `b${sb.id}`, "w9"))).toBe(false);
    expect(git(repo, "branch", "--list", "daemon/*")).toBe("");
    await strict.interruptAll();
    strict.closeAll();
  });
});

describe("what is left of a board's worktrees", () => {
  it("says of each branch what is unmerged, uncommitted and how large it is, and the merge command works", async () => {
    const b = hub.create({ cwd: repo, lead: false });
    const add = (handle: string) => b.spawnMember({ handle, permission: "worker", workspace: "worktree" });
    b.addMember({ handle: "shared", permission: "worker" });
    const [w1, w2] = [await add("w1"), await add("w2")];
    await writeFile(join(w1.cwd, "a.txt"), "two\n");
    git(w1.cwd, "commit", "-qam", "work");
    await writeFile(join(w1.cwd, "new.txt"), "x\n");
    const before = await b.branches();
    expect(before.map((s) => s.handle)).toEqual(["w1", "w2"]);
    expect(before[0]).toMatchObject({ retired: false, branch: "daemon/b1/w1", target: "main", path: w1.cwd, ahead: 1, uncommitted: 1, merge: `git -C ${repo} merge daemon/b1/w1` });
    expect(before[0]!.bytes).toBeGreaterThan(0);
    expect(before[1]).toMatchObject({ ahead: 0, uncommitted: 0, path: w2.cwd, merge: null });
    expect(before.map((s) => s.merge_check)).toEqual([{ state: "clean" }, null]);

    execFileSync("sh", ["-c", before[0]!.merge!], { stdio: "pipe" });
    expect(await readFile(join(repo, "a.txt"), "utf8")).toBe("two\n");
    await rm(join(w1.cwd, "new.txt"));
    await b.retire("w1", "human");
    // Merged, clean and retired: nothing is left of it to list.
    expect((await b.branches()).map((s) => s.handle)).toEqual(["w2"]);
  });

  it("lists a branch whose folder was deleted by hand", async () => {
    const b = hub.create({ cwd: repo, lead: false });
    const w = await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
    await writeFile(join(w.cwd, "a.txt"), "two\n");
    git(w.cwd, "commit", "-qam", "work");
    await rm(w.cwd, { recursive: true });
    expect(await b.branches()).toMatchObject([{ handle: "w1", path: null, bytes: null, uncommitted: 0, ahead: 1 }]);
  });
});

describe("a project's worktree setup", () => {
  const add = (handle = "w1") => hub.get(1).spawnMember({ handle, permission: "worker", workspace: "worktree" });
  beforeEach(async () => {
    hub.create({ cwd: repo, lead: false });
    await writeFile(join(repo, ".gitignore"), "/deps\n");
    git(repo, "add", ".");
    git(repo, "commit", "-q", "-m", "ignore");
    await mkdir(join(repo, "deps"));
    await writeFile(join(repo, "deps", "big"), "shared\n");
  });

  it("runs in the new worktree before the member is added, with the repository in DAEMON_REPO; removing the worktree leaves what it linked", async () => {
    setup = 'ln -s "$DAEMON_REPO/deps" deps';
    const w = await add();
    expect(await readFile(join(w.cwd, "deps", "big"), "utf8")).toBe("shared\n");
    expect(git(w.cwd, "status", "--porcelain")).toBe("");
    await hub.get(1).retire("w1", "human");
    expect(existsSync(w.cwd)).toBe(false);
    expect(await readFile(join(repo, "deps", "big"), "utf8")).toBe("shared\n");
    // Its log is not kept, and it is no job of the board.
    expect(existsSync(join(paths.jobsDir, "b1-setup-w1"))).toBe(false);
    expect(hub.get(1).fold.lastJob).toBe(0);
  });

  it.each([
    ["fails", "echo no network >&2; echo half > deps; exit 3", /failed \(exit 3\).*no network/],
    ["leaves files that git does not ignore", "echo x > stray", /does not ignore.*stray/],
  ])("refuses the spawn when the command %s, and leaves no worktree, branch or member", async (_what, command, message) => {
    setup = command;
    await expect(add()).rejects.toThrow(message);
    expect(hub.get(1).members()).toEqual([]);
    expect(git(repo, "branch", "--list", "daemon/*")).toBe("");
    expect(existsSync(join(paths.stateDir, "worktrees", "b1", "w1"))).toBe(false);
    setup = undefined;
    expect((await add()).handle).toBe("w1");
  });

  it("takes over a worktree that a crash left before its member was added, but not one that holds work", async () => {
    const left = await createWorktree({ from: repo, stateDir: paths.stateDir, board: 1, handle: "w1" });
    expect((await add("w1")).cwd).toBe(left.path);
    const work = await createWorktree({ from: repo, stateDir: paths.stateDir, board: 1, handle: "w2" });
    await writeFile(join(work.path, "a.txt"), "mine\n");
    await expect(add("w2")).rejects.toThrow(/already exists/);
    expect(await readFile(join(work.path, "a.txt"), "utf8")).toBe("mine\n");
  });

  it("is found in the config by the repository's folder, ~/ and links included", async () => {
    const plain = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, defaultDriver: "claude" });
    await mkdir(join(paths.home, ".daemon"), { recursive: true });
    await rename(repo, join(paths.home, "app"));
    await symlink(join(paths.home, "app"), repo);
    await writeFile(paths.configFile, '[projects."~/app"]\nworktree_setup = "touch deps"\n');
    const b = plain.create({ cwd: repo, lead: false });
    const w = await b.spawnMember({ handle: "w1", permission: "worker", workspace: "worktree" });
    expect(existsSync(join(w.cwd, "deps"))).toBe(true);
    plain.closeAll();
  });
});
