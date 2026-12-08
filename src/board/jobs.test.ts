/**
 * Jobs on a board: their facts are board events, written through the store; a restart records the
 * end of each job that was running; a retired member's and an archived board's jobs are stopped.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { processStartTime, recordText } from "../agent/tools/processes.js";
import type { ResolvedModel } from "../config.js";
import { sweepOrphans, type SweptJob } from "../daemon/orphans.js";
import { INTERRUPT_CAP_MS } from "../daemon/main.js";
import { Jobs, STOP_GRACE_MS } from "../jobs/jobs.js";
import { statePaths, type StatePaths } from "../paths.js";
import { BoardEventSchema, type BoardEvent } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { deliverable } from "./fold.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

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
  const hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: (m) => logs.push(m), resolveModel: (id) => ({ ...model, id: id ?? model.id }), modelTier: (id) => (id.includes("small") ? 1 : 2) });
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
  it("writes a job's facts as board events through the store, numbered per board", async () => {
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
    const again = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => model });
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

  it("removes all of a board's job logs when the board is archived, and leaves another board's alone", async () => {
    const { hub, store } = openHub();
    const b = hub.create({ cwd: work, lead: false });
    const other = hub.create({ cwd: work, lead: false });
    const done = background(b, "w1", "echo kept for later");
    const elsewhere = background(other, "w1", "echo of another board");
    await Promise.all([done.ended(), elsewhere.ended()]);
    const running = background(b, "w2", "echo started; exec sleep 300");
    await until(() => existsSync(running.logPath) && readFileSync(running.logPath, "utf8") === "started\n", "the running job's output");
    // Nobody was given either output, so both files are kept until now.
    const dir = join(paths.jobsDir, `b${b.id}`);
    expect(readdirSync(dir).sort()).toEqual(["j1.log", "j2.log"]);
    expect(readFileSync(done.logPath, "utf8")).toBe("kept for later\n");

    await b.archive("human");
    expect(alive(running.pid)).toBe(false);
    expect(existsSync(dir)).toBe(false);
    // What the files held last is still in the board's log: each end carries its last lines.
    expect(events(store, b.id).find((e) => e.type === "job_ended" && e.job === done.id)).toMatchObject({ ended: "exited", tail: "kept for later\n" });
    expect(events(store, b.id).find((e) => e.type === "job_ended" && e.job === running.id)).toMatchObject({ ended: "stopped", reason: "the board was archived", tail: "started\n" });
    expect(readFileSync(elsewhere.logPath, "utf8")).toBe("of another board\n");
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

    // Retire: the retire is written first, then the member's jobs and those of the workers below it
    // are stopped; the retire returns once they have ended.
    await b.retire("w1", "lead");
    expect([alive(mine.pid), alive(below.pid), alive(leads.pid)]).toEqual([false, false, true]);
    const order = events(store, b.id).map((e) => (e.type === "job_ended" ? `ended ${e.job} ${String(e.stopped_by)}: ${String(e.reason)}` : e.type === "member_retired" ? `retired ${e.handle}` : ""));
    const retired = order.indexOf("retired w2");
    expect(retired).toBeGreaterThan(0);
    expect(order.indexOf(`ended ${mine.id} lead: its member was retired`)).toBeGreaterThan(retired);
    expect(order.indexOf(`ended ${below.id} lead: its member was retired`)).toBeGreaterThan(retired);

    // Archive: whatever is left on the board.
    await b.archive("human");
    expect(alive(leads.pid)).toBe(false);
    expect(events(store, b.id).find((e) => e.type === "job_ended" && e.job === leads.id)).toMatchObject({ ended: "stopped", stopped_by: "human", reason: "the board was archived" });

    // The daemon stopping: every board's jobs; once the engine is closed it starts nothing.
    const other = hub.create({ cwd: work, lead: false });
    const last = background(other, "w9", "sleep 303");
    await hub.interruptAll();
    expect(alive(last.pid)).toBe(false);
    expect(events(store, other.id).find((e) => e.type === "job_ended")).toMatchObject({ ended: "stopped", stopped_by: "system", reason: "the daemon is stopping" });
    await hub.jobs.close();
    expect(() => background(other, "w9", "true")).toThrow(/the daemon is stopping/);
    expect(readdirSync(paths.processGroupsDir)).toEqual([]);
  });
});

describe("a member's shell tool on a board", () => {
  let fake: FakeModel;

  beforeEach(async () => {
    fake = await startFakeModel();
  });

  afterEach(async () => {
    for (const hub of hubs) await hub.interruptAll();
    await fake.close();
  });

  /** A hub whose members call the fake model, on an engine that cuts a wait after `foregroundWaitMs`. */
  function fakeHub(foregroundWaitMs?: number): { hub: BoardHub; store: BoardStore } {
    const store = BoardStore.open(paths.db);
    const jobs = new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, graceMs: 300, ...(foregroundWaitMs !== undefined ? { foregroundWaitMs } : {}) });
    const hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, jobs, logMessage: (m) => logs.push(m), resolveModel: () => ({ ...model, provider: { id: "fake", url: fake.url } }) });
    stores.push(store);
    hubs.push(hub);
    return { hub, store };
  }

  const call = (id: string, args: unknown): { id: string; name: string; arguments: unknown } => ({ id, name: "shell", arguments: args });
  const results = (store: BoardStore, board: number, handle: string): { call_id: string; text: string; is_error: boolean }[] =>
    store
      .traceEnvelopes(board, handle)
      .map((t) => t.event)
      .flatMap((e) => (e.type === "tool_result" ? [{ call_id: e.call_id, text: e.content.map((c) => (c.type === "text" ? c.text : "")).join(""), is_error: e.is_error }] : []));
  const settled = (store: BoardStore, board: number, handle: string): boolean => store.traceEnvelopes(board, handle).some((t) => t.event.type === "run_settled");

  it("10. the daemon driver's shell tool runs on the engine: each call of a member is a job on its board, and its result is the job's", async () => {
    const { hub, store } = fakeHub();
    mkdirSync(join(work, "sub"));
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [call("ok", { command: "echo from the member; pwd", cwd: "sub" }), call("bad", { command: "echo broken >&2; exit 2" })] },
      { text: "done" },
    );
    const b = hub.create({ cwd: work, text: "run two commands" });
    await until(() => settled(store, b.id, "lead") && b.working === 0, "the run to settle");

    // What the model was given: exit code, time and folder first; a non-zero exit is a failed call.
    const [ok, bad] = results(store, b.id, "lead");
    expect(ok?.text).toMatch(new RegExp(`^exit 0, \\d+\\.\\ds, cwd ${join(work, "sub")}\nfrom the member\n${join(work, "sub")}\n$`));
    expect(ok?.is_error).toBe(false);
    expect(bad?.text).toMatch(new RegExp(`^exit 2, \\d+\\.\\ds, cwd ${work}\nbroken\n$`));
    expect(bad?.is_error).toBe(true);

    // The same two commands as jobs on the board, each with its start and its end.
    const all = jobEvents(store, b.id);
    expect(all.map((e) => `${e.type} ${String(e["job"])}`)).toEqual(["job_spawned 1", "job_ended 1", "job_spawned 2", "job_ended 2"]);
    expect(all[0]).toMatchObject({ owner: "lead", command: "echo from the member; pwd", cwd: join(work, "sub"), foreground: true, timeout_ms: null });
    expect(all[1]).toMatchObject({ ended: "exited", exit_code: 0, delivered_to: ["lead"], log: null, tail: `from the member\n${join(work, "sub")}\n` });
    expect(all[3]).toMatchObject({ owner: "lead", ended: "exited", exit_code: 2, delivered_to: ["lead"], tail: "broken\n" });
    for (const e of all) expect(BoardEventSchema.parse(e).type).toBe(e.type);
    // The member's own environment reached the command through the engine, and nothing is left running.
    expect(hub.jobs.running()).toEqual([]);
    expect(existsSync(paths.processGroupsDir) ? readdirSync(paths.processGroupsDir) : []).toEqual([]);
    // The ledger counts the failed call by its exit code, as before.
    const totals = b.ledger().total;
    expect([totals.tool_calls, totals.failed_calls, totals.failed_exit, totals.shell_calls]).toEqual([2, 1, 1, 2]);
  });

  it("4. a member's command that outlasts the wait moves to the background: the result says so and gives the job id, the run goes on, and the job ends by itself later", async () => {
    const { hub, store } = fakeHub(200);
    const go = join(root, "go");
    const command = `echo working; while [ ! -e '${go}' ]; do sleep 0.01; done; echo built`;
    fake.enqueueFor("You are @lead", { toolCalls: [call("long", { command })] }, { text: "it is still building; I will look again later" });
    const b = hub.create({ cwd: work, text: "build it" });
    await until(() => settled(store, b.id, "lead") && b.working === 0, "the run to settle");

    const [long] = results(store, b.id, "lead");
    const log = join(paths.jobsDir, `b${b.id}`, "j1.log");
    expect(long?.text).toMatch(new RegExp(`^exit none \\(still running\\), 0\\.\\ds, cwd ${work}\n\\[the daemon moved this command to the background as job j1 after waiting 0\\.\\ds: it is still running, and it has no time limit\\. Its output is written to ${log}\\.`));
    expect(long?.text.endsWith("]\nworking\n")).toBe(true);
    expect(long?.is_error).toBe(false);
    // The run settled `done` while the job runs on: it is the daemon's now, not the run's.
    expect(store.traceEnvelopes(b.id, "lead").at(-1)?.event).toMatchObject({ type: "run_settled", reason: "done" });
    expect(jobEvents(store, b.id).map((e) => e.type)).toEqual(["job_spawned", "job_moved"]);
    expect(jobEvents(store, b.id)[1]).toMatchObject({ job: 1, why: "wait_cut" });
    const job = hub.jobs.get(`b${b.id}`, 1)!;
    expect([job.running, job.foreground, alive(job.pid)]).toEqual([true, false, true]);

    // It ends by itself: its end is on the board, nobody was given it, and the log is kept.
    mkdirSync(go);
    const end = await job.ended();
    expect(end.exitCode).toBe(0);
    expect(jobEvents(store, b.id).at(-1)).toMatchObject({ type: "job_ended", job: 1, ended: "exited", exit_code: 0, delivered_to: [], tail: "working\nbuilt\n", log });
    expect(readFileSync(log, "utf8")).toBe("working\nbuilt\n");
    // 7. Nobody was given its end, so its starter is: the end is owed to it, and starts a run of
    // its own with one message for the job, before the posts.
    expect(jobEvents(store, b.id).at(-1)).toMatchObject({ owed: ["lead"] });
    fake.enqueueFor("You are @lead", { text: "it is built" });
    await until(() => store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_settled").length === 2 && b.working === 0, "the run the end starts");
    const told = `Job j1 has ended: \`${command}\`, which you started.\nexit 0, ${(end.ms / 1000).toFixed(1)}s, cwd ${work}\n[its last lines, at most 20; all of its output is in ${log}]\nworking\nbuilt`;
    const second = store.traceEnvelopes(b.id, "lead").map((t) => t.event);
    const from = second.findLastIndex((e) => e.type === "run_started");
    expect(second[from]).toMatchObject({ trigger: { kind: "notified", from: "system" } });
    expect(second.slice(from + 1).flatMap((e) => (e.type === "context" ? [[e.kind, e.text]] : []))).toEqual([
      ["job_end", told],
      ["wake", `No new posts on b${b.id} since you last ran.`],
    ]);
    const asked = fake.requests.at(-1)!.body.messages as { role: string; content: unknown }[];
    expect(JSON.stringify(asked.at(-2))).toContain(JSON.stringify(told).slice(1, -1));
    // Told once: its cursor is past the end.
    expect(store.cursor(b.id, "lead")).toBe(store.board(b.id)!.head_seq);
  });

  it("7. a job that ends while its starter is in a run reaches that run as a message of its own, and starts no second run", async () => {
    const { hub, store } = fakeHub(200);
    const go = join(root, "go");
    const command = `echo working; while [ ! -e '${go}' ]; do sleep 0.01; done; echo built`;
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    // The model is still answering when the job ends.
    fake.enqueueFor("You are @lead", { toolCalls: [call("long", { command })] }, { text: "it is building", hold }, { text: "and now it is built" });
    const b = hub.create({ cwd: work, text: "build it" });
    await fake.waitForRequests(2);
    const job = hub.jobs.get(`b${b.id}`, 1)!;
    mkdirSync(go);
    const end = await job.ended();
    release();
    await until(() => settled(store, b.id, "lead") && b.working === 0, "the run to settle");

    const trace = store.traceEnvelopes(b.id, "lead").map((t) => t.event);
    expect(trace.filter((e) => e.type === "run_started")).toHaveLength(1);
    const inbox = trace.flatMap((e) => (e.type === "inbox" ? [e.text] : []));
    expect(inbox).toEqual([`Job j1 has ended: \`${command}\`, which you started.\nexit 0, ${(end.ms / 1000).toFixed(1)}s, cwd ${work}\n[its last lines, at most 20; all of its output is in ${job.logPath}]\nworking\nbuilt`]);
    expect(fake.requests).toHaveLength(3);
    expect(JSON.stringify((fake.requests[2]!.body.messages as unknown[]).at(-1))).toContain("Job j1 has ended");
    // The run took it with it: the cursor is past the end, and nothing is left to tell.
    expect(store.cursor(b.id, "lead")).toBe(store.board(b.id)!.head_seq);
    expect(b.working).toBe(0);
  });

  it("7c. a daemon that dies in the run a job's end started: the end is delivered again, because the cursor never moved", async () => {
    const first = fakeHub(200);
    const go = join(root, "go");
    const command = `echo working; while [ ! -e '${go}' ]; do sleep 0.01; done; echo built`;
    let release = (): void => {};
    const hold = new Promise<void>((resolve) => (release = resolve));
    fake.enqueueFor("You are @lead", { toolCalls: [call("long", { command })] }, { text: "it is building" }, { text: "never finished", hold });
    const b = first.hub.create({ cwd: work, text: "build it" });
    await until(() => settled(first.store, b.id, "lead") && b.working === 0, "the first run");
    mkdirSync(go);
    // The end starts the second run, and the daemon dies while the model answers it.
    await fake.waitForRequests(3);
    const store = first.store;
    const ends = (): string[] => store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "context" && t.event.kind === "job_end" ? [t.event.text] : []));
    expect(ends()).toHaveLength(1);
    const cursor = store.cursor(b.id, "lead");
    const endSeq = store.boardEnvelopes(b.id).find((e) => e.event.type === "job_ended")!.seq;
    expect(cursor).toBeLessThan(endSeq);

    const next = fakeHub(200);
    expect(next.hub.loadAll()).toEqual({ boards: 1, interrupted: 1, jobs: 0 });
    expect(next.store.cursor(b.id, "lead")).toBe(cursor); // the interrupted run moved nothing
    fake.enqueueFor("You are @lead", { text: "read it this time" });
    next.hub.startAll();
    const again = next.hub.get(b.id);
    await until(() => store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_settled").length === 3 && again.working === 0, "the run that picks it up");
    // The same message a second time, in the run that was picked up; then it is past it.
    expect(ends()).toHaveLength(2);
    expect(ends()[1]).toBe(ends()[0]);
    expect(ends()[1]).toMatch(/^Job j1 has ended: /);
    const runs = store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "run_started" ? [t.event.trigger.kind] : []));
    expect(runs).toEqual(["notified", "notified", "resumed"]);
    expect(JSON.stringify(fake.requests.at(-1)!.body.messages)).toContain("Your previous run was interrupted");
    expect(next.store.cursor(b.id, "lead")).toBe(next.store.board(b.id)!.head_seq);
    release();
    await first.hub.interruptAll();
  });

  it("5. job_wait and job_stop for the daemon driver: a member waits for its job and stops it; a member that did not start it, and is not up its starter's chain, is refused", async () => {
    const { hub, store } = fakeHub(200);
    const tool = (id: string, name: string, args: unknown): { id: string; name: string; arguments: unknown } => ({ id, name, arguments: args });
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.addMember({ handle: "w2", permission: "worker", owner: "lead" });
    fake.enqueueFor(
      "You are @w1",
      { toolCalls: [call("long", { command: "echo working; sleep 300" })] },
      { toolCalls: [tool("wait", "job_wait", { jobs: ["j1"], timeout: 100 })] },
      { text: "left it running" },
    );
    b.post({ author: "lead", thread: "general", body: "start it", wake: ["w1"] });
    await until(() => settled(store, b.id, "w1") && b.working === 0, "w1's run");
    const log = join(paths.jobsDir, `b${b.id}`, "j1.log");
    expect(results(store, b.id, "w1")[1]).toMatchObject({
      is_error: false,
      text: expect.stringMatching(new RegExp(`^job j1 \\(\`echo working; sleep 300\`, started by @w1\\):\nexit none \\(still running\\), \\d+\\.\\ds, cwd ${work}\n\\[it is still running; its output so far follows, and all of it is written to ${log}\\]\nworking\n$`)),
    });
    const pid = (jobEvents(store, b.id)[0] as { pid: number }).pid;

    // w2 is offered job_stop as well, and is refused this one: it is @w1's.
    fake.enqueueFor("You are @w2", { toolCalls: [tool("no", "job_stop", { job: "j1" })] }, { text: "refused" });
    b.post({ author: "lead", thread: "general", body: "stop it", wake: ["w2"] });
    await until(() => settled(store, b.id, "w2") && b.working === 0, "w2's run");
    expect(results(store, b.id, "w2")[0]).toMatchObject({
      is_error: true,
      text: "EPERM: @w2 may not stop job j1: @w1 started it. A job is stopped by the member that started it, by a member that started that member (up to the lead), or by the human. Ask @w1.",
    });
    expect([alive(pid), jobEvents(store, b.id).some((e) => e.type === "job_stop")]).toEqual([true, false]);

    // Its starter stops it, with a reason, and is given its end there: it is not told again.
    fake.enqueueFor("You are @w1", { toolCalls: [tool("stop", "job_stop", { job: "j1", reason: "not needed" })] }, { text: "stopped" });
    b.post({ author: "lead", thread: "general", body: "now you", wake: ["w1"] });
    await until(() => store.traceEnvelopes(b.id, "w1").filter((t) => t.event.type === "run_settled").length === 2 && b.working === 0, "w1's second run");
    expect(results(store, b.id, "w1")[2]).toMatchObject({
      is_error: false,
      text: expect.stringMatching(new RegExp(`^stopped job j1\\.\njob j1 \\(\`echo working; sleep 300\`, started by @w1\\):\nexit none \\(stopped by @w1: not needed\\), \\d+\\.\\ds, cwd ${work}\nworking\n$`)),
    });
    expect(jobEvents(store, b.id).at(-1)).toMatchObject({ type: "job_ended", ended: "stopped", stopped_by: "w1", reason: "not needed", delivered_to: ["w1"], owed: [] });
    expect(alive(pid)).toBe(false);
    // Nothing after its cursor is for it: the end it was given in the stop's own result is not sent to it.
    expect(store.boardEnvelopes(b.id).filter((e) => e.seq > store.cursor(b.id, "w1")).map((e) => [e.event.type, deliverable("w1", e, b.fold)])).toEqual([
      ["job_stop", null],
      ["job_ended", null],
    ]);
  });

  it("F. a text for a member names a job's log only while the file is there: after an archive and a restore, the end of the job the archive stopped is sent without it, and so is a job_wait for that job", async () => {
    const { hub, store } = fakeHub(200);
    const tool = (id: string, name: string, args: unknown): { id: string; name: string; arguments: unknown } => ({ id, name, arguments: args });
    const command = "echo working; sleep 300";
    fake.enqueueFor("You are @lead", { toolCalls: [call("long", { command })] }, { text: "it is still building" });
    const b = hub.create({ cwd: work, text: "build it" });
    await until(() => settled(store, b.id, "lead") && b.working === 0, "the run to settle");
    const log = join(paths.jobsDir, `b${b.id}`, "j1.log");
    // While the job runs its file is there, and the result names it.
    expect(existsSync(log)).toBe(true);
    expect(results(store, b.id, "lead")[0]!.text).toContain(`Its output is written to ${log}. When it ends you are sent a message`);

    // The archive stops the job and then removes the board's logs: the end still names the file.
    await b.archive("human");
    expect(jobEvents(store, b.id).at(-1)).toMatchObject({ type: "job_ended", job: 1, ended: "stopped", stopped_by: "human", owed: ["lead"], tail: "working\n", log });
    expect(existsSync(log)).toBe(false);
    expect(b.working).toBe(0); // an archived board starts no run for it

    // Restored, the lead is sent the end: its last lines, and no file that is gone.
    fake.enqueueFor("You are @lead", { toolCalls: [tool("ask", "job_wait", { jobs: ["j1"] })] }, { text: "noted" });
    b.restore("human");
    await until(() => store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_settled").length === 2 && b.working === 0, "the run the end starts");
    const ms = (jobEvents(store, b.id).find((e) => e.type === "job_ended") as { ms: number }).ms;
    const first = `exit none (stopped by @human: the board was archived), ${(ms / 1000).toFixed(1)}s, cwd ${work}\n`;
    expect(store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "context" && t.event.kind === "job_end" ? [t.event.text] : []))).toEqual([
      `Job j1 has ended: \`${command}\`, which you started.\n${first}[its last lines, at most 20]\nworking`,
    ]);
    // Asked for by its id, it is reported from its event the same way. It was stopped, so the call reads as failed.
    expect(results(store, b.id, "lead")[1]).toEqual({ call_id: "ask", is_error: true, text: `job j1 (\`${command}\`, started by @lead):\n${first}[its last lines, at most 20]\nworking\n` });
    // That it asked is on record, so the end is not sent to it again.
    expect(jobEvents(store, b.id).at(-1)).toMatchObject({ type: "job_delivered", job: 1, member: "lead" });
    // Nothing the member was given after the archive names the file.
    const after = store.traceEnvelopes(b.id, "lead").map((t) => t.event);
    const given = after.slice(after.findLastIndex((e) => e.type === "run_started")).map((e) => JSON.stringify(e));
    expect(given.filter((text) => text.includes("j1.log"))).toEqual([]);
  });

  it("8. a daemon-driver member's commands have its own temp folder as TMPDIR, and its environment text names the folder", async () => {
    const { hub, store } = fakeHub();
    fake.enqueueFor("You are @lead", { toolCalls: [call("tmp", { command: 'echo "$TMPDIR"; mktemp' })] }, { text: "done" });
    const b = hub.create({ cwd: work, text: "where is your temp folder" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    await until(() => settled(store, b.id, "lead") && b.working === 0, "the run");
    const folder = b.tmpOf("lead");
    expect(results(store, b.id, "lead")[0]!.text).toMatch(new RegExp(`^exit 0, \\d+\\.\\ds, cwd ${work}\n${folder}\n${folder}/[^/\n]+\n$`));
    expect(statSync(folder).mode & 0o777).toBe(0o700);
    expect(b.tmpOf("w1")).not.toBe(folder);
    const environment = store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "context" && t.event.kind === "environment" ? [t.event.text] : []))[0]!;
    expect(environment).toContain(`\n- temp folder: ${folder} (yours alone, and TMPDIR in every command you run: put scratch files there, not in /tmp)\n`);
  });

  it("C1. a daemon-driver member's commands get the daemon's environment less what a member must not inherit: no CLAUDECODE and no token of the daemon's, and the user's own variables kept", async () => {
    // What the daemon's own environment may hold when a Claude Code session or a run of the daemon
    // started it, beside the user's own settings.
    const outer: Record<string, string> = {
      CLAUDECODE: "1",
      CLAUDE_CODE_ENTRYPOINT: "cli",
      DAEMON_TOKEN: "outer-door-token",
      DAEMON_URL: "http://127.0.0.1:9/outer",
      DAEMON_MEMBER_TOKEN: "outer-member-token",
      DAEMON_MEMBER_SOCKET: "/tmp/outer-member.sock",
      C1_USER_SETTING: "kept",
    };
    const saved = Object.fromEntries(Object.keys(outer).map((k) => [k, process.env[k]]));
    Object.assign(process.env, outer);
    try {
      const { hub, store } = fakeHub();
      fake.enqueueFor("You are @lead", { toolCalls: [call("env", { command: "env" })] }, { text: "done" });
      const b = hub.create({ cwd: work, text: "print your environment" });
      await until(() => settled(store, b.id, "lead") && b.working === 0, "the run");
      const [env] = results(store, b.id, "lead");
      expect(env?.is_error).toBe(false);
      const vars = new Map(
        env!.text
          .split("\n")
          .slice(1)
          .flatMap((line) => {
            const eq = line.indexOf("=");
            return eq > 0 ? [[line.slice(0, eq), line.slice(eq + 1)] as const] : [];
          }),
      );
      // Not one of the session's markers or of the daemon's tokens reached the member's command.
      for (const name of ["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "DAEMON_TOKEN", "DAEMON_URL", "DAEMON_MEMBER_TOKEN", "DAEMON_MEMBER_SOCKET"]) {
        expect(vars.has(name), `${name} reached the member's command`).toBe(false);
      }
      expect(env!.text).not.toContain("outer-");
      // The user's own variables and the member's own folder did.
      expect(vars.get("C1_USER_SETTING")).toBe("kept");
      expect(vars.get("HOME")).toBe(process.env["HOME"]);
      expect(vars.get("PATH")).toBe(process.env["PATH"]);
      expect(vars.get("TMPDIR")).toBe(b.tmpOf("lead"));
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });

  it("the daemon stopping while a waited job and a background job both ignore SIGTERM: the two are stopped side by side, and it all ends inside the daemon's cap", async () => {
    // The engine as the daemon makes it: the real grace before SIGKILL, which both jobs use up.
    const store = BoardStore.open(paths.db);
    const hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: (m) => logs.push(m), resolveModel: () => ({ ...model, provider: { id: "fake", url: fake.url } }) });
    stores.push(store);
    hubs.push(hub);
    const stubborn = (file: string): string => `trap '' TERM; echo $$ > '${file}'; while :; do sleep 0.05; done`;
    const pidOf = (file: string): number => Number(readFileSync(file, "utf8"));
    const written = (file: string): boolean => existsSync(file) && readFileSync(file, "utf8").trim() !== "";
    const [waitedFile, backgroundFile] = [join(root, "pid-waited"), join(root, "pid-background")];

    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", { command: stubborn(waitedFile) })] });
    const b = hub.create({ cwd: work, text: "start" });
    const behind = background(b, "w1", stubborn(backgroundFile));
    await until(() => written(waitedFile) && written(backgroundFile), "both commands to run");
    const waited = hub.jobs.get(`b${b.id}`, behind.id === 1 ? 2 : 1)!;
    expect([waited.foreground, behind.foreground, alive(pidOf(waitedFile)), alive(pidOf(backgroundFile))]).toEqual([true, false, true, true]);

    // What the daemon's shutdown does, in its order.
    const t0 = Date.now();
    await hub.interruptAll();
    await hub.jobs.close();
    const took = Date.now() - t0;

    expect([alive(pidOf(waitedFile)), alive(pidOf(backgroundFile))]).toEqual([false, false]);
    const mine = jobEvents(store, b.id);
    const at = (type: string, job: number): number => mine.findIndex((e) => e.type === type && e["job"] === job);
    // Each needed SIGKILL after the whole grace; who stopped it and why is on record for both.
    expect(mine[at("job_stop", waited.id)]).toMatchObject({ by: "lead", reason: "its run was stopped" });
    expect(mine[at("job_stop", behind.id)]).toMatchObject({ by: "system", reason: "the daemon is stopping" });
    expect(mine[at("job_ended", waited.id)]).toMatchObject({ ended: "stopped", stopped_by: "lead" });
    expect(mine[at("job_ended", behind.id)]).toMatchObject({ ended: "stopped", stopped_by: "system" });
    expect(took).toBeGreaterThanOrEqual(STOP_GRACE_MS - 50);
    // Side by side: both stops had begun before either job ended, so their graces ran together.
    expect(Math.max(at("job_stop", waited.id), at("job_stop", behind.id)), `both stops before either end: ${mine.map((e) => `${e.type} ${String(e["job"])}`).join(", ")}`).toBeLessThan(Math.min(at("job_ended", waited.id), at("job_ended", behind.id)));
    // Inside the cap the daemon puts on stopping runs and jobs, so nothing is left for the next start.
    expect(took, `stopping took ${took} ms, the daemon's cap is ${INTERRUPT_CAP_MS} ms`).toBeLessThan(INTERRUPT_CAP_MS);
    expect(store.traceEnvelopes(b.id, "lead").at(-1)?.event).toMatchObject({ type: "run_settled", reason: "interrupted" });
    expect(readdirSync(paths.processGroupsDir)).toEqual([]);
  });

  it("5. a run that is stopped stops the command it waits for, and the job's end names the member and the reason", async () => {
    const { hub, store } = fakeHub();
    const pidFile = join(root, "pid");
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", { command: `echo $$ > '${pidFile}'; exec sleep 300` })] });
    const b = hub.create({ cwd: work, text: "start" });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the command to run");
    const pid = Number(readFileSync(pidFile, "utf8"));
    await b.interruptAll();
    // Settled means stopped: the process is gone when the interrupt returns.
    expect(alive(pid)).toBe(false);
    expect(jobEvents(store, b.id).map((e) => e.type)).toEqual(["job_spawned", "job_stop", "job_ended"]);
    expect(jobEvents(store, b.id)[1]).toMatchObject({ by: "lead", reason: "its run was stopped" });
    expect(jobEvents(store, b.id)[2]).toMatchObject({ ended: "stopped", stopped_by: "lead", delivered_to: [] });
    expect(store.traceEnvelopes(b.id, "lead").at(-1)?.event).toMatchObject({ type: "run_settled", reason: "interrupted" });
  });
});
