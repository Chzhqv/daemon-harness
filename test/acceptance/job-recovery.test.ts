/**
 * A real daemon is killed with `kill -9` while a member's command runs. The next start stops what
 * the command left, records the job's end on the board, and the member's run goes on.
 * Real processes, real signals, the fake model.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { createEnv, gateExists, isProcessAlive, readGatePid, releaseGate, slowCommand, waitFor } from "../helpers/harness.js";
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

describe("acceptance: a daemon killed mid-job", () => {
  it("9. kill -9 with a job running: the next start stops the job's tree, records its end as an event, and the run resumes", { timeout: 60_000 }, async () => {
    const e = (env = await createEnv());
    const records = join(e.stateDir, "process-groups");
    // The command prints a line, starts a child in a session of its own, and then runs until released.
    const child = `setsid sh -c 'echo $$ > ${e.gatesDir}/pid-child; exec sleep 300' >/dev/null 2>&1 &`;
    const command = `echo output-before-the-kill; ${child} ${slowCommand(e.gatesDir, "job")}`;
    e.fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "shell", arguments: { command } }] }, { text: "picked up after the restart" });

    const first = await e.startDaemon();
    const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--", "run the long job"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    const board = created.stdout.join("").trim();
    expect(board).toMatch(/^b\d+$/);

    // The job runs: its leader and its session child are alive, and the record names both.
    await waitFor(() => gateExists(e.gatesDir, "started", "job") && existsSync(join(e.gatesDir, "pid-child")), 15_000, "the job to run");
    const leader = readGatePid(e.gatesDir, "job");
    const sessionChild = readGatePid(e.gatesDir, "child");
    const recordOf = (): string => {
      const name = existsSync(records) ? readdirSync(records).find((n) => n.startsWith(`${leader}-`)) : undefined;
      return name === undefined ? "" : readFileSync(join(records, name), "utf8");
    };
    await waitFor(() => new RegExp(`^${sessionChild} \\d+$`, "m").test(recordOf()), 15_000, "the session child in the job's record");
    expect(recordOf()).toMatch(new RegExp(`^job ${board} 1$`, "m"));
    const before = await boardEvents(e, board);
    expect(ofType(before, "job_spawned")).toHaveLength(1);
    expect(ofType(before, "job_spawned")[0]).toMatchObject({ job: 1, owner: "lead", pid: leader, foreground: true });
    expect(ofType(before, "job_ended")).toEqual([]);
    const log = String(ofType(before, "job_spawned")[0]?.["log"]);
    expect(log).toBe(join(e.stateDir, "jobs", board, "j1.log"));

    // kill -9: the daemon is gone, its job is not.
    first.sendSignal("SIGKILL");
    await first.waitForExit(5000);
    expect(first.signalCode).toBe("SIGKILL");
    expect([isProcessAlive(leader), isProcessAlive(sessionChild)]).toEqual([true, true]);

    // The next start sweeps before it serves: once it answers, the job's tree is gone.
    const second = await e.startDaemon();
    expect([isProcessAlive(leader), isProcessAlive(sessionChild)]).toEqual([false, false]);
    expect(readdirSync(records)).toEqual([]);

    // The job's end is an event of its own on the board, readable by itself.
    const after = await boardEvents(e, board);
    const ends = ofType(after, "job_ended");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      job: 1,
      owner: "lead",
      command,
      cwd: e.workDir,
      ended: "stopped",
      exit_code: null,
      stopped_by: "system",
      reason: "the daemon was restarted while it ran",
      tail: "output-before-the-kill\n",
      log,
      delivered_to: [],
      remained: [],
    });
    expect(typeof ends[0]?.["ms"]).toBe("number");
    expect(readFileSync(log, "utf8")).toBe("output-before-the-kill\n");
    const daemonLog = readFileSync(join(e.stateDir, "daemon.log"), "utf8");
    expect(daemonLog).toMatch(new RegExp(`recovery: ${board} job j1: recorded its end`));

    // The run the kill cut short was closed, without moving the cursor, and the member ran again.
    await waitFor(async () => ofType(await trace(e, board, "lead"), "run_settled").length === 2, 20_000, "the resumed run to settle");
    const t = await trace(e, board, "lead");
    expect(ofType(t, "run_settled").map((ev) => ev["reason"])).toEqual(["interrupted", "done"]);
    expect(ofType(t, "run_started").map((ev) => (ev["trigger"] as { kind: string }).kind)).toEqual(["notified", "resumed"]);
    expect(ofType(t, "tool_result")[0]).toMatchObject({ call_id: "c1", is_error: true });
    expect(JSON.stringify(ofType(t, "assistant_message").at(-1))).toContain("picked up after the restart");
    // The command was not run a second time: one job on the board, and the gate was never released.
    expect(ofType(await boardEvents(e, board), "job_spawned")).toHaveLength(1);

    const stop = await e.run(["daemon", "stop"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await second.waitForExit(10_000);
  });

  it("C2. a write of a job's end that fails takes the daemon's fatal path: it stops as on SIGTERM and exits 1, and the next start records that job's end as recovery does", { timeout: 60_000 }, async () => {
    const e = (env = await createEnv());
    const command = slowCommand(e.gatesDir, "job");
    e.fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "shell", arguments: { command } }] }, { text: "picked up after the restart" });

    const first = await e.startDaemon();
    const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--", "run the job"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    const board = created.stdout.join("").trim();
    expect(board).toMatch(/^b\d+$/);
    await waitFor(() => gateExists(e.gatesDir, "started", "job"), 15_000, "the job to run");
    expect(ofType(await boardEvents(e, board), "job_spawned")).toHaveLength(1);

    // Another connection takes the database's write lock, so the daemon's next write fails at once:
    // its own connection does not wait for a lock. With the run waiting for its command, that next
    // write is the job's end.
    const db = new DatabaseSync(join(e.stateDir, "daemon.db"), { timeout: 5000 });
    let exit: { code: number | null; signal: string | null };
    try {
      db.exec("BEGIN IMMEDIATE");
      releaseGate(e.gatesDir, "job");
      exit = await first.waitForExit(15_000, "the daemon to end after a failed write of a job event");
    } finally {
      db.exec("ROLLBACK");
      db.close();
    }
    expect(exit).toEqual({ code: 1, signal: null });
    const firstLog = readFileSync(join(e.stateDir, "daemon.log"), "utf8");
    expect(firstLog).toMatch(new RegExp(`job ${board}/j1: could not record job_ended: database is locked`));
    expect(firstLog).toMatch(new RegExp(`shutting down: job ${board}/j1: could not record job_ended`));

    // The next start: the log still shows the job running, and recovery records its end.
    const second = await e.startDaemon();
    const ends = ofType(await boardEvents(e, board), "job_ended");
    expect(ends).toHaveLength(1);
    expect(ends[0]).toMatchObject({
      job: 1,
      owner: "lead",
      command,
      ended: "lost",
      exit_code: null,
      stopped_by: null,
      reason: "the daemon was not running when it ended, so how it ended is not known",
      delivered_to: [],
      owed: ["lead"],
      remained: [],
    });
    expect(readFileSync(join(e.stateDir, "daemon.log"), "utf8")).toMatch(new RegExp(`recovery: ${board} job j1: recorded its end`));

    // The run the failure cut short was closed without moving the cursor, and the member ran again.
    await waitFor(async () => ofType(await trace(e, board, "lead"), "run_settled").length === 2, 20_000, "the resumed run to settle");
    const t = await trace(e, board, "lead");
    expect(ofType(t, "run_settled").map((ev) => ev["reason"])).toEqual(["interrupted", "done"]);
    expect(ofType(t, "run_started").map((ev) => (ev["trigger"] as { kind: string }).kind)).toEqual(["notified", "resumed"]);
    expect(ofType(await boardEvents(e, board), "job_spawned")).toHaveLength(1);

    const stop = await e.run(["daemon", "stop"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await second.waitForExit(10_000);
  });
});
