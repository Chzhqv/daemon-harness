/**
 * The `candidates` recipe: a board that has it pins the recipe's steps and offers its lead
 * `branches_check`; a board that has none offers nobody a tool more. A check runs one command in
 * every member's worktree, writes its start and its end to the log, and says the end in a post
 * that wakes whoever asked. A check the daemon's end cut is written as interrupted at the next
 * start. Real git, the fake model.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardError } from "./errors.js";
import { BoardHub } from "./hub.js";
import { boardTool, boardToolSchemas } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let repo: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();

function newHub(): BoardHub {
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (id) => ({ ...model, id: id ?? model.id }),
    modelTier: (id) => (id.includes("small") ? 1 : 2),
  });
}

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "candidates-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = newHub();
});

afterEach(async () => {
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  hub.closeAll();
  store.close();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const toolNames = (b: BoardRuntime, handle: string): string[] => boardToolSchemas(b, handle).map((t) => t.name);
const types = (b: BoardRuntime): string[] => store.boardEnvelopes(b.id).map((e) => e.event.type);
const refused = async (run: () => unknown): Promise<string> => {
  try {
    await run();
  } catch (err) {
    if (err instanceof BoardError) return err.code;
    throw err;
  }
  return "not refused";
};

/** A board with a lead and two workers in worktrees; `good` has the file the check looks for, committed. */
async function candidates(recipe = true): Promise<{ b: BoardRuntime; good: string; bad: string }> {
  const b = hub.create({ cwd: repo, lead: false, ...(recipe ? { recipe: "candidates" as const } : {}) });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  const good = await b.spawnMember({ handle: "good", permission: "worker", owner: "lead", model: "fake/small", workspace: "worktree" });
  const bad = await b.spawnMember({ handle: "bad", permission: "worker", owner: "lead", model: "fake/small", workspace: "worktree" });
  writeFileSync(join(good.cwd, "fix.txt"), "the fix\n");
  git(good.cwd, "add", ".");
  git(good.cwd, "commit", "-q", "-m", "the fix");
  return { b, good: good.cwd, bad: bad.cwd };
}

describe("a board's recipe", () => {
  it("offers nobody a tool more on a board without one, and refuses the tool there", async () => {
    const plain = hub.create({ cwd: repo, lead: false });
    plain.addMember({ handle: "lead", permission: "orchestrator" });
    const withRecipe = hub.create({ cwd: repo, lead: false, recipe: "candidates" });
    withRecipe.addMember({ handle: "lead", permission: "orchestrator" });
    withRecipe.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/small" });

    expect(plain.info().recipe).toBeNull();
    expect(plain.fold.dossier).toEqual([]);
    expect(toolNames(plain, "lead")).not.toContain("branches_check");
    expect(await boardTool(plain, "lead", "branches_check", { command: "true" }, new AbortController().signal)).toBeNull();

    // With it: the lead has one tool more, in the same place, and a worker has what it had.
    expect(withRecipe.info().recipe).toBe("candidates");
    expect(toolNames(withRecipe, "lead").filter((n) => n !== "branches_check")).toEqual(toolNames(plain, "lead"));
    expect(toolNames(withRecipe, "lead")).toContain("branches_check");
    expect(toolNames(withRecipe, "w1")).not.toContain("branches_check");
    expect(await boardTool(withRecipe, "w1", "branches_check", { command: "true" }, new AbortController().signal)).toBeNull();
  });

  it("pins its steps into the dossier as the human's post, once, and is taken away again", () => {
    const b = hub.create({ cwd: repo, lead: false, recipe: "candidates" });
    expect(b.fold.dossier.map((p) => [p.author, p.thread, p.wake, p.body.split("\n")[0]])).toEqual([["human", 2, [], "[recipe: candidates] This board works by candidates that a test chooses between."]]);
    expect(b.fold.dossier[0]!.body).toMatch(/branches_check/);
    b.setRecipe("human", "candidates"); // the same again: nothing is written
    expect(types(b).filter((t) => t === "recipe_set")).toHaveLength(1);
    expect(b.fold.dossier).toHaveLength(1);

    b.addMember({ handle: "lead", permission: "orchestrator" });
    expect(() => b.setRecipe("lead", null)).toThrow(/only the human/);
    b.setRecipe("human", null);
    expect(b.info().recipe).toBeNull();
    // Its steps leave the dossier with it; a pin of the human's own stays.
    expect(b.fold.dossier).toEqual([]);
    b.post({ author: "human", thread: "general", body: "always run the linter", wake: [], pinned: true });
    b.setRecipe("human", "candidates");
    b.setRecipe("human", null);
    expect(b.fold.dossier.map((p) => p.body)).toEqual(["always run the linter"]);
    expect(toolNames(b, "lead")).not.toContain("branches_check");
    // A board that is loaded again has what the log says.
    const again = newHub();
    again.loadAll();
    expect(again.get(b.id).info().recipe).toBeNull();
    again.closeAll();
  });
});

describe("a merge the human asks the daemon for", () => {
  it("merges a member's branch into the main checkout, records it, and says so in #main without waking anyone", async () => {
    const { b } = await candidates(false);
    const tip = git(repo, "rev-parse", "daemon/b1/good");

    expect(await b.mergeBranch("human", "good")).toEqual({ handle: "good", branch: "daemon/b1/good", target: "main", head: tip });
    expect(git(repo, "rev-parse", "HEAD")).toBe(tip);
    expect(store.boardEnvelopes(b.id).at(-2)!.event).toMatchObject({ type: "branch_merged", handle: "good", branch: "daemon/b1/good", target: "main", head: tip, by: "human" });
    const post = b.posts().at(-1)!;
    expect([post.author, post.thread, post.wake, post.body]).toEqual(["system", 1, [], `[merge] @human merged \`daemon/b1/good\` (@good) into main, now at ${tip.slice(0, 7)}.`]);
    expect((await b.branches()).find((s) => s.handle === "good")).toMatchObject({ ahead: 0, merge: null });

    // Merged already, a branch with no commits, no worktree, and a member: each refused, nothing written.
    const before = types(b).length;
    expect(await refused(() => b.mergeBranch("human", "good"))).toBe("EINVALID");
    expect(await refused(() => b.mergeBranch("human", "bad"))).toBe("EINVALID");
    expect(await refused(() => b.mergeBranch("human", "lead"))).toBe("EINVALID");
    expect(await refused(() => b.mergeBranch("lead", "good"))).toBe("EPERM");
    expect(types(b)).toHaveLength(before);
  });

  it("undoes a merge that conflicts, leaves the checkout as it was and gives git's words", async () => {
    const { b, good } = await candidates(false);
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@t");
    // Both sides change the same line.
    writeFileSync(join(good, "a.txt"), "theirs\n");
    git(good, "commit", "-q", "-am", "theirs");
    writeFileSync(join(repo, "a.txt"), "ours\n");
    git(repo, "commit", "-q", "-am", "ours");
    const head = git(repo, "rev-parse", "HEAD");
    const before = types(b).length;

    const err = await b.mergeBranch("human", "good").then(
      () => null,
      (e: unknown) => e as BoardError,
    );
    expect(err?.code).toBe("EINVALID");
    expect(err?.message).toMatch(/^git did not merge daemon\/b1\/good into main, and the checkout is as it was:\n[\s\S]*CONFLICT/);
    expect([git(repo, "rev-parse", "HEAD"), git(repo, "status", "--porcelain")]).toEqual([head, ""]);
    expect(types(b)).toHaveLength(before);

    // Uncommitted files in the worktree do not stop a merge, and the post says they were left.
    git(repo, "reset", "-q", "--hard", "HEAD~1");
    git(good, "reset", "-q", "--hard", "HEAD~1");
    writeFileSync(join(good, "wip.txt"), "not committed\n");
    await b.mergeBranch("human", "good");
    expect(b.posts().at(-1)!.body).toMatch(/Its worktree has 1 uncommitted file, which the merge did not bring\.$/);
  });
});

describe("a check of the branches", () => {
  it("runs the command in every worktree, records the start and the end, and tells the lead in #main", async () => {
    const { b, bad } = await candidates();
    writeFileSync(join(bad, "wip.txt"), "not committed\n");
    fake.enqueueFor("You are @lead,", { text: "merging @good" });

    const started = b.startBranchCheck("lead", "test -f fix.txt");
    expect(started.handles).toEqual(["good", "bad"]);
    expect(b.fold.openCheck).toMatchObject({ by: "lead", command: "test -f fix.txt" });
    const results = await started.done;

    expect(results.map((r) => [r.handle, r.branch, r.ended, r.exit_code, r.uncommitted])).toEqual([
      ["good", "daemon/b1/good", "exited", 0, 0],
      ["bad", "daemon/b1/bad", "exited", 1, 1],
    ]);
    expect(results[0]!.head).toBe(git(repo, "rev-parse", "daemon/b1/good"));
    expect(b.fold.openCheck).toBeNull();
    expect(types(b).filter((t) => t.startsWith("branches_"))).toEqual(["branches_check_started", "branches_checked"]);

    const post = b.posts().at(-1)!;
    expect([post.author, post.thread, post.wake]).toEqual(["system", 1, ["lead"]]);
    expect(post.body.split("\n")).toEqual([
      "[check] `test -f fix.txt` in 2 worktrees: 1 passed.",
      expect.stringMatching(/^- @good \(daemon\/b1\/good\): passed, \d+\.\d s$/),
      expect.stringMatching(/^- @bad \(daemon\/b1\/bad\): failed \(exit 1\), \d+\.\d s, with 1 uncommitted file that a merge would not have$/),
    ]);
    // The post wakes the lead: the result reaches it as any post does.
    await until(() => store.traceEnvelopes(b.id, "lead").some((t) => t.event.type === "run_settled"), "the lead's run for the result");

    const state = await b.branches();
    expect(state.map((s) => [s.handle, s.check?.passed, s.check?.stale, s.check?.command])).toEqual([
      ["good", true, false, "test -f fix.txt"],
      ["bad", false, false, "test -f fix.txt"],
    ]);
    // The branch moves: what the check said is no longer of what is there.
    writeFileSync(join(bad, "fix.txt"), "late\n");
    git(bad, "add", ".");
    git(bad, "commit", "-q", "-m", "late");
    expect((await b.branches()).map((s) => [s.handle, s.check?.passed, s.check?.stale])).toEqual([
      ["good", true, false],
      ["bad", false, true],
    ]);
  });

  it("is the lead's through its tool, which answers at once", async () => {
    const { b } = await candidates();
    fake.enqueueFor("You are @lead,", { text: "seen" });
    const out = await boardTool(b, "lead", "branches_check", { command: "test -f fix.txt", timeout: 30 }, new AbortController().signal);
    expect(out).toEqual({ text: "check started in the worktrees of @good, @bad. Its result is posted in #main and wakes you; you need not wait for it.", isError: false });
    await until(() => b.fold.openCheck === null, "the check's end");
    expect(b.fold.lastCheck?.results.map((r) => r.exit_code)).toEqual([0, 1]);
    await until(() => store.traceEnvelopes(b.id, "lead").some((t) => t.event.type === "run_settled"), "the lead's run for the result");
  });

  it("is refused for a worker, for no command, with no worktree, out of its time limits and while one runs", async () => {
    const none = hub.create({ cwd: repo, lead: false });
    none.addMember({ handle: "lead", permission: "orchestrator" });
    expect(await refused(() => none.startBranchCheck("human", "true"))).toBe("EINVALID");

    const { b } = await candidates();
    expect(await refused(() => b.startBranchCheck("good", "true"))).toBe("EPERM");
    expect(await refused(() => b.startBranchCheck("human", "  "))).toBe("EINVALID");
    expect(await refused(() => b.startBranchCheck("human", "true", 10))).toBe("EINVALID");
    expect(await refused(() => b.startBranchCheck("human", "true", 2 * 60 * 60_000))).toBe("EINVALID");
    expect(types(b)).not.toContain("branches_check_started"); // a refusal writes nothing

    const first = b.startBranchCheck("human", "sleep 0.3");
    expect(await refused(() => b.startBranchCheck("human", "true"))).toBe("EBUSY");
    // No member is in a run, yet the board is not done: `daemon board wait` goes on waiting.
    expect([b.info().working, b.info().due]).toEqual([0, 1]);
    await first.done;
    expect(b.info().due).toBe(0);
    // The human asked: the post is for the human.
    expect(b.posts().at(-1)!.wake).toEqual(["human"]);
    await b.startBranchCheck("human", "true").done; // and the next one runs
  });

  it("stops a command at its time limit and counts the branch as failed", async () => {
    const { b } = await candidates();
    const results = await b.startBranchCheck("human", "sleep 30", 1_000).done;
    expect(results.map((r) => [r.ended, r.exit_code])).toEqual([
      ["timed_out", null],
      ["timed_out", null],
    ]);
    expect(b.posts().at(-1)!.body).toMatch(/0 passed\.\n- @good \(daemon\/b1\/good\): failed \(timed out\)/);
    expect((await b.branches()).map((s) => s.check?.passed)).toEqual([false, false]);
  });

  it("is written as interrupted at the daemon's next start, the one who asked is told, and the results before it stand", async () => {
    const { b } = await candidates();
    await b.startBranchCheck("human", "test -f fix.txt").done;
    // The daemon died in the middle of the next check: its start is in the log, its end is not.
    store.appendBoard(b.id, [{ type: "branches_check_started", by: "lead", command: "npm test", handles: ["good", "bad"] }]);
    hub.closeAll();

    fake.enqueueFor("You are @lead,", { text: "I will run it again" });
    hub = newHub();
    hub.loadAll();
    const after = hub.get(b.id);
    expect(after.fold.openCheck).toBeNull();
    const last = store.boardEnvelopes(b.id).filter((e) => e.event.type === "branches_checked").at(-1)!.event;
    expect(last).toMatchObject({ by: "lead", command: "npm test", results: [], interrupted: true });
    const post = after.posts().at(-1)!;
    expect([post.author, post.thread, post.wake]).toEqual(["system", 1, ["lead"]]);
    expect(post.body).toBe("[check] The check of the branches (`npm test`) was interrupted: the daemon was restarted while it ran, so there are no results. Run it again.");
    expect(after.fold.lastCheck?.command).toBe("test -f fix.txt");
    after.startBranchCheck("human", "true"); // not held by the cut one
    await until(() => after.fold.openCheck === null, "the new check's end");
  });
});
