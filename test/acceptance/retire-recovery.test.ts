/**
 * Part 8a, J. A real daemon is killed with `kill -9` in the middle of a worker's retire: before the
 * retire is written (the worker in a command), and after `member_retired` but before the tidy (its
 * command ignores SIGTERM, so stopping it takes the grace). The next start leaves no process of the
 * worker, and its retire completes when asked again, or by itself at the start: the temp folder and
 * the clean, merged worktree are gone. Real processes, real signals, the fake model.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEnv, gateExists, isProcessAlive, readGatePid, slowCommand, waitFor } from "../helpers/harness.js";
import type { TestEnv } from "../helpers/harness.js";

let env: TestEnv | undefined;

afterEach(async () => {
  const e = env;
  env = undefined;
  if (e) await e.teardown();
});

type Row = { seq: number; event: Record<string, unknown> };

async function jsonLines(e: TestEnv, args: string[]): Promise<Row[]> {
  const r = await e.run(args);
  if (r.code !== 0) throw new Error(`daemon ${args.join(" ")} exited ${String(r.code)}: ${r.stderr.join("\n")}`);
  return r.stdout.filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Row);
}
const boardEvents = (e: TestEnv, board: string): Promise<Row[]> => jsonLines(e, ["board", "watch", board, "--json", "--no-follow"]);
const trace = (e: TestEnv, board: string, handle: string): Promise<Row[]> => jsonLines(e, ["trace", board, handle, "--json"]);
const ofType = (rows: Row[], type: string): Record<string, unknown>[] => rows.map((r) => r.event).filter((ev) => ev["type"] === type);

async function ok(e: TestEnv, args: string[]): Promise<string> {
  const r = await e.run(args);
  expect(r.code, `daemon ${args.join(" ")}: ${r.stderr.join("\n")}`).toBe(0);
  return r.stdout.join("\n").trim();
}

async function status(e: TestEnv, board: string, handle: string): Promise<Record<string, unknown>> {
  const shown = JSON.parse(await ok(e, ["board", "show", board, "--json"])) as { members: { handle: string; status: Record<string, unknown> }[] };
  return shown.members.find((m) => m.handle === handle)!.status;
}

const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" },
  }).trim();

/** A board with no lead, in a git repository, and worker `handle` in a worktree of its own. Returns the board and the worktree. */
async function workerBoard(e: TestEnv, handle: string): Promise<{ board: string; worktree: string }> {
  git(e.workDir, "init", "-q", "-b", "main");
  writeFileSync(join(e.workDir, "a.txt"), "one\n");
  git(e.workDir, "add", ".");
  git(e.workDir, "commit", "-q", "-m", "first");
  const board = await ok(e, ["board", "new", "--cwd", e.workDir, "--no-lead"]);
  expect(board).toMatch(/^b\d+$/);
  const added = await ok(e, ["member", "add", board, handle, "--driver", "daemon", "--worktree"]);
  const worktree = /working in (\S+)$/.exec(added)?.[1];
  expect(worktree, added).toBeDefined();
  expect(existsSync(worktree!)).toBe(true);
  return { board, worktree: worktree! };
}

/** The worker's command: it notes its TMPDIR, writes a file there, and runs until released (or killed). */
function command(e: TestEnv, handle: string, ignoreTerm: boolean): string {
  return `echo "$TMPDIR" > ${e.gatesDir}/tmp-${handle}; echo scratch > "$TMPDIR/scratch"; ${ignoreTerm ? "trap '' TERM; " : ""}${slowCommand(e.gatesDir, handle)}`;
}

describe("J. a daemon killed mid-retire", () => {
  it("killed before the retire is written: the next start leaves no process of the worker, and its retire completes when asked again", { timeout: 60_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @w1,", { toolCalls: [{ id: "c1", name: "shell", arguments: { command: command(e, "w1", false) } }] }, { text: "picked up after the restart" });
    const first = await e.startDaemon();
    const { board, worktree } = await workerBoard(e, "w1");
    await ok(e, ["post", board, "--thread", "general", "--wake", "w1", "--", "run the long job"]);
    await waitFor(() => gateExists(e.gatesDir, "started", "w1"), 15_000, "the worker's command");
    const job = readGatePid(e.gatesDir, "w1");
    const tmp = readFileSync(join(e.gatesDir, "tmp-w1"), "utf8").trim();
    expect(readFileSync(join(tmp, "scratch"), "utf8")).toBe("scratch\n");

    first.sendSignal("SIGKILL");
    await first.waitForExit(5000);
    expect(isProcessAlive(job)).toBe(true);

    const second = await e.startDaemon();
    expect(isProcessAlive(job)).toBe(false);
    await waitFor(async () => ofType(await trace(e, board, "w1"), "run_settled").length === 2, 20_000, "the resumed run to settle");
    expect((await status(e, board, "w1"))["state"]).toBe("waiting");

    expect(await ok(e, ["member", "retire", board, "w1"])).toBe("retired @w1");
    expect(await status(e, board, "w1")).toMatchObject({ state: "retired", by: "human", reason: "done" });
    expect([existsSync(tmp), existsSync(worktree)]).toEqual([false, false]);
    const events = await boardEvents(e, board);
    expect(ofType(events, "member_retired")).toEqual([{ type: "member_retired", handle: "w1", by: "human", reason: "done" }]);
    expect(ofType(events, "posted").filter((p) => String(p["body"]).startsWith("retired @w1"))).toHaveLength(1);
    expect(isProcessAlive(job)).toBe(false);

    expect((await e.run(["daemon", "stop"])).code).toBe(0);
    await second.waitForExit(10_000);
  });

  it("killed after member_retired and before the tidy: the next start leaves no process of the worker and completes the retire", { timeout: 60_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @w2,", { toolCalls: [{ id: "c1", name: "shell", arguments: { command: command(e, "w2", true) } }] });
    const first = await e.startDaemon();
    const { board, worktree } = await workerBoard(e, "w2");
    await ok(e, ["post", board, "--thread", "general", "--wake", "w2", "--", "run the long job"]);
    await waitFor(() => gateExists(e.gatesDir, "started", "w2"), 15_000, "the worker's command");
    const job = readGatePid(e.gatesDir, "w2");
    const tmp = readFileSync(join(e.gatesDir, "tmp-w2"), "utf8").trim();

    // The retire is written at once; its command ignores SIGTERM, so it stops only after the grace,
    // and the tidy waits for that.
    const retire = e.spawn(["member", "retire", board, "w2"]);
    await waitFor(async () => ofType(await boardEvents(e, board), "member_retired").length === 1, 10_000, "member_retired");
    expect([existsSync(tmp), existsSync(worktree)], "the tidy had not run when the daemon was killed").toEqual([true, true]);
    first.sendSignal("SIGKILL");
    await first.waitForExit(5000);
    await retire.waitForExit(5000);
    expect(isProcessAlive(job)).toBe(true);

    const second = await e.startDaemon();
    expect(isProcessAlive(job)).toBe(false);
    expect(await status(e, board, "w2")).toMatchObject({ state: "retired", by: "human", reason: "killed" });
    await waitFor(() => !existsSync(tmp) && !existsSync(worktree), 10_000, "the start-up tidy of the retired worker's folders and worktree");

    // Asked again: it was complete.
    expect(await ok(e, ["member", "retire", board, "w2"])).toBe("already retired");
    const events = await boardEvents(e, board);
    expect(ofType(events, "member_retired")).toHaveLength(1);
    expect(ofType(events, "posted").filter((p) => String(p["body"]).startsWith("retired @w2"))).toHaveLength(1);
    expect(ofType(events, "job_ended")).toMatchObject([{ owner: "w2", ended: "stopped" }]);

    expect((await e.run(["daemon", "stop"])).code).toBe(0);
    await second.waitForExit(10_000);
  });
});
