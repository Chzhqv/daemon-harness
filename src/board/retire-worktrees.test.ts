/**
 * Part 8a, G. At a retire, a worktree goes only when it is clean and its branch merged; a dirty one
 * and an unmerged one are kept, and one `[worktree]` note in #general names each and why, waking
 * the one who retired them. The retire takes the subtree; the note comes after the retire's own.
 * Once merged and clean, a kept one is removed at the next tidy (the daemon's start). Real git, the
 * fake model.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let repo: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-worktrees-")));
  repo = join(root, "repo");
  mkdirSync(repo);
  git(repo, "init", "-q", "-b", "main");
  writeFileSync(join(repo, "a.txt"), "one\n");
  git(repo, "add", ".");
  git(repo, "commit", "-q", "-m", "first");
  const paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (id) => ({ ...model, id: id ?? model.id }),
    modelTier: (id) => (id.includes("small") ? 1 : 2),
  });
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

const branches = (): string[] => git(repo, "branch", "--list", "daemon/*", "--format=%(refname:short)").split("\n").filter((l) => l !== "");

describe("G. a worktree goes only when clean and merged", () => {
  it("keeps a dirty and an unmerged worktree of the retired subtree and names them; a clean, merged one goes", async () => {
    const b = hub.create({ cwd: repo, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator" });
    const w1 = await b.spawnMember({ handle: "w1", permission: "worker", owner: "lead", workspace: "worktree" });
    const dirty = await b.spawnMember({ handle: "dirty", permission: "worker", owner: "w1", model: "fake/small", workspace: "worktree" });
    const ahead = await b.spawnMember({ handle: "ahead", permission: "worker", owner: "w1", model: "fake/small", workspace: "worktree" });
    writeFileSync(join(dirty.cwd, "wip.txt"), "not committed\n");
    writeFileSync(join(ahead.cwd, "b.txt"), "two\n");
    git(ahead.cwd, "add", ".");
    git(ahead.cwd, "commit", "-q", "-m", "ahead's work");
    fake.enqueueFor("You are @lead,", { text: "I will merge it" });

    expect(await b.retire("w1", "lead")).toEqual(["ahead", "dirty", "w1"]);
    expect(existsSync(w1.cwd)).toBe(false);
    expect([existsSync(dirty.cwd), existsSync(ahead.cwd)]).toEqual([true, true]);
    expect(branches()).toEqual(["daemon/b1/ahead", "daemon/b1/dirty"]);

    const notes = b.posts().filter((p) => p.author === "system");
    expect(notes.map((p) => [p.thread, p.wake])).toEqual([
      [2, []],
      [2, ["lead"]],
    ]);
    expect(notes[0]!.body).toBe("retired @w1 · by @lead (+2 workers)");
    expect(notes[1]!.body).toBe(
      [
        "[worktree] Retired members' work is still on disk:",
        `- @dirty: branch \`daemon/b1/dirty\` at ${dirty.cwd} is kept: it has uncommitted changes (${dirty.cwd})`,
        `- @ahead: branch \`daemon/b1/ahead\` at ${ahead.cwd} is kept: branch daemon/b1/ahead has commits not merged into main; merge it with: git merge daemon/b1/ahead`,
        "Merge or discard it; a merged, clean worktree is removed at the next retire or daemon start.",
      ].join("\n"),
    );
    await until(() => store.traceEnvelopes(b.id, "lead").some((t) => t.event.type === "run_settled"), "the lead's run for the note");

    // Merged and discarded: the next tidy removes both.
    git(repo, "merge", "-q", "daemon/b1/ahead");
    rmSync(join(dirty.cwd, "wip.txt"));
    expect(await b.tidyWorktrees()).toEqual([]);
    expect([existsSync(dirty.cwd), existsSync(ahead.cwd)]).toEqual([false, false]);
    expect(branches()).toEqual([]);
  });

  it("a later retire removes the worktree an earlier one kept, once it is merged, and names again nothing an earlier note named", async () => {
    const b = hub.create({ cwd: repo, lead: false });
    const first = await b.spawnMember({ handle: "first", permission: "worker", workspace: "worktree" });
    const second = await b.spawnMember({ handle: "second", permission: "worker", workspace: "worktree" });
    const third = await b.spawnMember({ handle: "third", permission: "worker", workspace: "worktree" });
    writeFileSync(join(first.cwd, "b.txt"), "two\n");
    git(first.cwd, "add", ".");
    git(first.cwd, "commit", "-q", "-m", "first's work");
    const worktreeNotes = (): string[] => b.posts().filter((p) => p.author === "system" && p.body.startsWith("[worktree]")).map((p) => p.body);

    await b.retire("first", "human");
    expect(existsSync(first.cwd)).toBe(true);
    expect(worktreeNotes()).toHaveLength(1);

    // Not merged yet: the next retire keeps it, and says nothing of it a second time.
    await b.retire("second", "human");
    expect([existsSync(first.cwd), existsSync(second.cwd)]).toEqual([true, false]);
    expect(worktreeNotes()).toHaveLength(1);

    git(repo, "merge", "-q", "daemon/b1/first");
    await b.retire("third", "human");
    expect([existsSync(first.cwd), existsSync(third.cwd)]).toEqual([false, false]);
    expect(branches()).toEqual([]);
    expect(worktreeNotes()).toHaveLength(1);
  });
});
