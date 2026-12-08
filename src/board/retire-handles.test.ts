/**
 * Part 8a, D. Retired is final. A spawn of a retired handle gets the next free `<base>-<n>`, and
 * the spawn's reply, its brief and its worktree use the handle it got; a spawn of an active handle,
 * or of one a spawn holds while its worktree is made, is refused; a wake of a retired handle is
 * refused and names its successor, a member of the same base that joined after the retire; the
 * retired member's trace is still read. The daemon driver against the fake model.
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
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { boardTool } from "./member.js";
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
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-handles-")));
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
    modelTier: () => 2,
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

const signal = new AbortController().signal;
const settles = (b: BoardRuntime, h: string): number => store.traceEnvelopes(b.id, h).filter((t) => t.event.type === "run_settled").length;
const handles = (b: BoardRuntime): string[] => b.members().map((m) => `${m.handle}:${m.status.state}`);
const wakeOf = (b: BoardRuntime, h: string) => () => b.post({ author: "lead", thread: "general", body: "more", wake: [h] });

function board(): BoardRuntime {
  const b = hub.create({ cwd: repo, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  return b;
}

/** The lead spawns `handle` with `brief`; the worker it got runs for the brief, and the reply is returned. */
async function spawn(b: BoardRuntime, handle: string, brief: string, got: string, extra: Record<string, unknown> = {}): Promise<string> {
  fake.enqueueFor(`You are @${got},`, { text: `${got} read it` });
  const r = await boardTool(b, "lead", "member_spawn", { handle, brief, ...extra }, signal);
  await until(() => settles(b, got) === 1, `@${got}'s run for its brief`);
  return r!.text;
}

describe("D. retired is final", () => {
  it("a retired handle respawns as <base>-2, then <base>-3; the reply, the brief and the worktree use the handle it got", async () => {
    const b = board();
    expect(await spawn(b, "env", "task one", "env")).toMatch(/^spawned @env \(fake\/fake-model\); brief posted #\d+ in #general$/);
    await b.retire("env", "lead");

    const two = await spawn(b, "env", "task two", "env-2");
    expect(two).toMatch(/^spawned @env-2 \(fake\/fake-model\) \(@env is retired, so the new worker is @env-2\); brief posted #\d+ in #general$/);
    const brief = b.posts().find((p) => p.body === "task two")!;
    expect(brief.wake).toEqual(["env-2"]);
    await b.retire("env-2", "lead");

    // In a worktree: it is made for the handle the worker got.
    const three = await spawn(b, "env", "task three", "env-3", { workspace: "worktree" });
    expect(three).toContain("spawned @env-3 (fake/fake-model) (@env is retired, so the new worker is @env-3); it works on branch daemon/b1/env-3 at ");
    const wt = b.worktreeOf("env-3")!;
    expect(wt.branch).toBe("daemon/b1/env-3");
    expect(existsSync(wt.path)).toBe(true);
    expect(git(wt.path, "rev-parse", "--abbrev-ref", "HEAD")).toBe("daemon/b1/env-3");
    expect(b.posts().find((p) => p.body.startsWith("task three"))!.wake).toEqual(["env-3"]);
    // A retired suffixed handle respawns from its base too.
    await b.retire("env-3", "lead");
    expect(b.addMember({ handle: "env-2", permission: "worker", owner: "lead" }).handle).toBe("env-4");
    expect(handles(b)).toEqual(["lead:waiting", "env:retired", "env-2:retired", "env-3:retired", "env-4:waiting"]);
  });

  it("an active handle is refused, and so is one a spawn holds while its worktree is made", async () => {
    const b = board();
    b.addMember({ handle: "env", permission: "worker", owner: "lead" });
    expect(() => b.addMember({ handle: "env", permission: "worker", owner: "lead" })).toThrow(/^member @env is active on b1; pick another handle$/);
    await expect(boardTool(b, "lead", "member_spawn", { handle: "env", brief: "again" }, signal)).rejects.toThrow(/^member @env is active on b1; pick another handle$/);

    const first = b.spawnMember({ handle: "wt", permission: "worker", owner: "lead", workspace: "worktree" });
    await expect(b.spawnMember({ handle: "wt", permission: "worker", owner: "lead", workspace: "worktree" })).rejects.toThrow(/^member @wt is active on b1; pick another handle$/);
    expect((await first).handle).toBe("wt");
    expect(handles(b)).toEqual(["lead:waiting", "env:waiting", "wt:waiting"]);
    // Nothing was posted for the refused spawns.
    expect(b.posts()).toEqual([]);
  });

  it("a wake of a retired handle is refused, naming a successor only when one joined after the retire", async () => {
    const b = board();
    b.addMember({ handle: "env", permission: "worker", owner: "lead" });
    // env-2 joined before env retired: it is no successor of env.
    b.addMember({ handle: "env-2", permission: "worker", owner: "lead" });
    await b.retire("env", "lead");
    expect(wakeOf(b, "env")).toThrow(/^@env is retired and cannot be woken: spawn a fresh worker for new work$/);

    expect(b.addMember({ handle: "env", permission: "worker", owner: "lead" }).handle).toBe("env-3");
    expect(wakeOf(b, "env")).toThrow(/^@env is retired and cannot be woken: its successor is @env-3; wake that handle$/);
    // A member tool's wake is refused the same way.
    await expect(boardTool(b, "lead", "board_post", { thread: "general", body: "more", wake: ["env"] }, signal)).rejects.toThrow(/its successor is @env-3; wake that handle$/);
    expect(b.posts().some((p) => p.body === "more")).toBe(false);
  });

  it("the retired member's trace is still read, and the worker that got its base has a trace of its own", async () => {
    const b = board();
    await spawn(b, "env", "task one", "env");
    await b.retire("env", "lead");
    await spawn(b, "env", "task two", "env-2");

    // As the daemon's trace.events reads it.
    type Event = { type: string };
    const old = store.readTrace(b.id, "env", 0, 500).map((t) => t["event"] as Event);
    expect(old.map((e) => e.type)).toContain("run_settled");
    expect(old.some((e) => e.type === "assistant_message" && JSON.stringify(e).includes("env read it"))).toBe(true);
    const fresh = store.readTrace(b.id, "env-2", 0, 500).map((t) => t["event"] as Event);
    expect(fresh.some((e) => JSON.stringify(e).includes("env read it"))).toBe(false);
    expect(fresh.some((e) => e.type === "assistant_message" && JSON.stringify(e).includes("env-2 read it"))).toBe(true);
    expect(b.members().find((m) => m.handle === "env")!.status).toMatchObject({ state: "retired", by: "lead", reason: "done" });
  });
});
