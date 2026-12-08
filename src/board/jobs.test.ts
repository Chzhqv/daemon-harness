/**
 * Jobs on a board: their facts are board events, written through the store; a restart records the
 * end of each job that was running; a retired member's and an archived board's jobs are stopped.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { processStartTime, recordText } from "../agent/tools/processes.js";
import type { ResolvedModel } from "../config.js";
import { sweepOrphans, type SweptJob } from "../daemon/orphans.js";
import { statePaths, type StatePaths } from "../paths.js";
import { BoardEventSchema, type BoardEvent } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let logs: string[];
const stores: BoardStore[] = [];
const hubs: BoardHub[] = [];
const bystanders: ChildProcess[] = [];

const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };

function openHub(): { hub: BoardHub; store: BoardStore } {
  const store = BoardStore.open(paths.db);
  const hub = new BoardHub({ store, paths, logMessage: (m) => logs.push(m), resolveModel: (id) => ({ ...model, id: id ?? model.id }), modelTier: (id) => (id.includes("small") ? 1 : 2) });
  stores.push(store);
  hubs.push(hub);
  return { hub, store };
}

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "board-jobs-")));
  work = join(root, "work");
  mkdirSync(work);
  paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  logs = [];
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) {
    await hub.jobs.close("system", "the test is over");
    hub.closeAll();
  }
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {
      // closed by the test
    }
  }
  for (const c of bystanders.splice(0)) {
    try {
      process.kill(-(c.pid as number), "SIGKILL");
    } catch {
      // gone
    }
  }
  rmSync(root, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const events = (store: BoardStore, board: number): BoardEvent[] => store.boardEnvelopes(board).map((e) => e.event);
const jobEvents = (store: BoardStore, board: number): BoardEvent[] => events(store, board).filter((e) => e.type.startsWith("job_"));
const alive = (pid: number): boolean => processStartTime(pid) !== null;

function background(b: BoardRuntime, owner: string, command: string) {
  const scope = b.jobScope(owner);
  return scope.engine.start({ scope: scope.scope, book: scope.book, owner, command, cwd: work, foreground: false }).job;
}

describe("jobs on a board", () => {
  it("writes a job's facts as board events through the store, numbered per board, and wakes nobody with them", async () => {
    const { hub, store } = openHub();
    const b = hub.create({ cwd: work, lead: false });
    const other = hub.create({ cwd: work, lead: false });
    const first = background(b, "w1", "echo one");
    const second = background(b, "w2", "echo two; exit 4");
    const elsewhere = background(other, "w1", "echo three");
    await Promise.all([first.ended(), second.ended(), elsewhere.ended()]);
    expect([first.id, second.id, elsewhere.id]).toEqual([1, 2, 1]); // each board counts its own
    expect(first.logPath).toBe(join(paths.jobsDir, `b${b.id}`, "j1.log"));
    const all = jobEvents(store, b.id);
    for (const e of all) expect(BoardEventSchema.parse(e).type).toBe(e.type);
    expect(all.map((e) => `${e.type} ${String(e["job"])}`).sort()).toEqual(["job_ended 1", "job_ended 2", "job_spawned 1", "job_spawned 2"]);
    expect(all.find((e) => e.type === "job_ended" && e.job === 2)).toMatchObject({ owner: "w2", cwd: work, ended: "exited", exit_code: 4, tail: "two\n", delivered_to: [], log: second.logPath });
    expect(jobEvents(store, other.id).map((e) => e.type)).toEqual(["job_spawned", "job_ended"]);
    // The fold has none running and knows the last number, so the count survives a restart.
    expect([b.fold.jobs.size, b.fold.lastJob, b.working]).toEqual([0, 2, 0]);
    const again = new BoardHub({ store, paths, logMessage: () => {}, resolveModel: () => model });
    hubs.push(again);
    again.loadAll();
    expect(again.get(b.id).fold.lastJob).toBe(2);
    const third = background(again.get(b.id), "w1", "true");
    expect(third.id).toBe(3);
    await third.ended();
  });

  it("9. restart: after the daemon is killed with jobs running, start-up kills only groups whose leader still has the recorded start time, and records each dead job as an event", async () => {
    // The daemon that will die: its own store handle and hub.
    const old = openHub();
    const b = old.hub.create({ cwd: work, lead: false });
    const pidFile = join(root, "child.pid");
    const running = background(b, "w1", `setsid sleep 300 & echo $! > '${pidFile}'; echo still running; sleep 300`);
    const gone = background(b, "w2", "echo second; sleep 300");
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "" && readFileSync(running.logPath, "utf8").includes("still running"), "the first job's output");
    await until(() => existsSync(gone.logPath) && readFileSync(gone.logPath, "utf8") === "second\n", "the second job's output");
    const child = Number(readFileSync(pidFile, "utf8"));
    await until(() => running.known.some((m) => m.pid === child), "the session child in the record");

    // A third job in the log whose pid is somebody else's process by now: same pid, another start time.
    const bystander = spawn("sleep", ["300"], { detached: true, stdio: "ignore" });
    bystanders.push(bystander);
    const bystanderStart = processStartTime(bystander.pid as number) as string;
    const stale = String(Number(bystanderStart) - 1);
    old.store.appendBoard(b.id, [
      { type: "job_spawned", job: 3, owner: "w3", command: "make", cwd: work, pid: bystander.pid as number, start: stale, log: join(paths.jobsDir, `b${b.id}`, "j3.log"), foreground: false, timeout_ms: null },
    ]);
    writeFileSync(join(paths.processGroupsDir, `${bystander.pid}-${stale}`), recordText(bystander.pid as number, [], "ee55", { scope: `b${b.id}`, id: 3 }));

    // The daemon dies: nothing it holds is written any more. The second job ends while it is down.
    old.store.close();
    process.kill(-gone.pid, "SIGKILL");
    await until(() => !alive(gone.pid), "the second job to die");
    expect([alive(running.pid), alive(child), alive(bystander.pid as number)]).toEqual([true, true, true]);
    expect(readdirSync(paths.processGroupsDir)).toContain(`${running.pid}-${running.start}`);

    // The next start: the sweep, then the boards are loaded.
    const swept: SweptJob[] = [];
    const sweepLog: string[] = [];
    await sweepOrphans(paths.processGroupsDir, (m) => sweepLog.push(m), { graceMs: 300, onJob: (j) => swept.push(j) });
    expect([alive(running.pid), alive(child)]).toEqual([false, false]); // stopped by the sweep, its session child too
    expect([bystander.exitCode, bystander.signalCode, processStartTime(bystander.pid as number)]).toEqual([null, null, bystanderStart]); // never signalled
    expect(readdirSync(paths.processGroupsDir)).toEqual([]);

    const next = openHub();
    const loaded = next.hub.loadAll(swept);
    expect(loaded.jobs).toBe(3);
    const ends = events(next.store, b.id).filter((e) => e.type === "job_ended");
    expect(ends.map((e) => e.type === "job_ended" && e.job).sort()).toEqual([1, 2, 3]);
    const end = (n: number) => ends.find((e) => e.type === "job_ended" && e.job === n);
    expect(end(1)).toMatchObject({
      owner: "w1",
      cwd: work,
      ended: "stopped",
      stopped_by: "system",
      reason: "the daemon was restarted while it ran",
      exit_code: null,
      tail: "still running\n",
      log: running.logPath,
      delivered_to: [],
      remained: [],
    });
    expect(typeof end(1)?.["ms"]).toBe("number");
    expect(end(2)).toMatchObject({ owner: "w2", ended: "lost", stopped_by: null, ms: null, tail: "second\n", reason: "the daemon was not running when it ended, so how it ended is not known" });
    expect(end(3)).toMatchObject({ owner: "w3", ended: "lost", ms: null, tail: "", log: null });
    for (const e of ends) expect(BoardEventSchema.parse(e).type).toBe("job_ended");
    expect(logs.filter((m) => m.includes("recorded its end")).length).toBe(3);

    // Nothing is left to record a second time, and the numbering goes on.
    const nb = next.hub.get(b.id);
    expect(nb.recover(swept).jobs).toEqual([]);
    expect([nb.fold.jobs.size, nb.fold.lastJob]).toEqual([0, 3]);
    const after = background(nb, "w1", "true");
    expect(after.id).toBe(4);
    await after.ended();
    expect(events(next.store, b.id).filter((e) => e.type === "job_ended").length).toBe(4);
  });

  it("9b. a stop that was recorded before the daemon died is still the reason after the restart", () => {
    const { hub, store } = openHub();
    const b = hub.create({ cwd: work, lead: false });
    store.appendBoard(b.id, [
      { type: "job_spawned", job: 1, owner: "w1", command: "npm test", cwd: work, pid: 4_000_000, start: "1", log: join(root, "none.log"), foreground: true, timeout_ms: 5000 },
      { type: "job_stop", job: 1, by: "lead", reason: "the wrong branch", timeout: false },
      { type: "job_spawned", job: 2, owner: "w1", command: "sleep 9", cwd: work, pid: 4_000_001, start: "1", log: join(root, "none.log"), foreground: true, timeout_ms: 5000 },
      { type: "job_stop", job: 2, by: "system", reason: "it ran past its time limit of 5000 ms", timeout: true },
    ]);
    expect(b.recover([]).jobs).toEqual([1, 2]);
    const ends = events(store, b.id).filter((e) => e.type === "job_ended");
    expect(ends[0]).toMatchObject({ job: 1, ended: "stopped", stopped_by: "lead", reason: "the wrong branch", ms: null });
    expect(ends[1]).toMatchObject({ job: 2, ended: "timed_out", stopped_by: "system", reason: "it ran past its time limit of 5000 ms" });
  });

  it("stops a retired member's jobs, an archived board's jobs, and every job when the daemon stops", async () => {
    const { hub, store } = openHub();
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.addMember({ handle: "w2", permission: "worker", owner: "w1", model: "fake/small" });
    const mine = background(b, "w1", "sleep 300");
    const below = background(b, "w2", "sleep 301");
    const leads = background(b, "lead", "sleep 302");

    // Retire: the member's jobs and those of the workers below it, before the retire is written.
    await b.retire("w1", "lead");
    expect([alive(mine.pid), alive(below.pid), alive(leads.pid)]).toEqual([false, false, true]);
    const order = events(store, b.id).map((e) => (e.type === "job_ended" ? `ended ${e.job} ${String(e.stopped_by)}: ${String(e.reason)}` : e.type === "member_retired" ? `retired ${e.handle}` : ""));
    const retired = order.indexOf("retired w2");
    expect(order.indexOf(`ended ${mine.id} lead: its member was retired`)).toBeGreaterThan(0);
    expect(order.indexOf(`ended ${mine.id} lead: its member was retired`)).toBeLessThan(retired);
    expect(order.indexOf(`ended ${below.id} lead: its member was retired`)).toBeLessThan(retired);

    // Archive: whatever is left on the board.
    await b.archive("human");
    expect(alive(leads.pid)).toBe(false);
    expect(events(store, b.id).find((e) => e.type === "job_ended" && e.job === leads.id)).toMatchObject({ ended: "stopped", stopped_by: "human", reason: "the board was archived" });

    // The daemon stopping: every board's jobs, and no new one afterwards.
    const other = hub.create({ cwd: work, lead: false });
    const last = background(other, "w9", "sleep 303");
    await hub.interruptAll();
    expect(alive(last.pid)).toBe(false);
    expect(events(store, other.id).find((e) => e.type === "job_ended")).toMatchObject({ ended: "stopped", stopped_by: "system", reason: "the daemon is stopping" });
    expect(() => background(other, "w9", "true")).toThrow(/the daemon is stopping/);
    expect(readdirSync(paths.processGroupsDir)).toEqual([]);
  });
});
