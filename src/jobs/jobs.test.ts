/**
 * The job engine, one test per numbered rule of part 5a (items 3, 9 and 10 are tested where they
 * live: the shell tool, the start-up sweep and the board). Every wait here is for the condition
 * that is asserted; a deadline only bounds a hang.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseRecord, processStartTime, recordJob, recordTag, tagScans } from "../agent/tools/processes.js";
import { BoardEventSchema } from "../proto/board.js";
import { DEFAULT_TIMEOUT_MS, FOREGROUND_WAIT_MS, FRESH_PIDS_MS, Jobs, looseBook, OUTPUT_BYTES, type JobBook, type JobEvent, type JobsOptions, type StartSpec, type WaitResult } from "./jobs.js";

let root: string;
let cwd: string;
let logsDir: string;
let recordsDir: string;
let events: JobEvent[];
let book: JobBook;
const engines: Jobs[] = [];

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "jobs-")));
  cwd = join(root, "work");
  logsDir = join(root, "jobs");
  recordsDir = join(root, "process-groups");
  mkdirSync(cwd);
  events = [];
  book = looseBook(1, (e) => events.push(e));
});

afterEach(async () => {
  for (const e of engines.splice(0)) await e.close("system", "the test is over");
  rmSync(root, { recursive: true, force: true });
});

function engine(options: Partial<JobsOptions> = {}): Jobs {
  const e = new Jobs({ logsDir, recordsDir, graceMs: 300, ...options });
  engines.push(e);
  return e;
}

const spec = (command: string, extra: Partial<StartSpec> = {}): StartSpec => ({ scope: "b1", book, owner: "w1", command, cwd, foreground: true, ...extra });

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

const types = (job?: number): string[] => events.filter((e) => job === undefined || e.job === job).map((e) => e.type);
const ended = (job: number): Extract<JobEvent, { type: "job_ended" }> => {
  const e = events.find((x) => x.type === "job_ended" && x.job === job);
  if (e === undefined || e.type !== "job_ended") throw new Error(`job ${job} has no end`);
  return e;
};
const alive = (pid: number): boolean => processStartTime(pid) !== null;
const records = (): string[] => (existsSync(recordsDir) ? readdirSync(recordsDir) : []);
/** The numbers a command has printed so far. */
const printed = (path: string): number[] => (existsSync(path) ? readFileSync(path, "utf8").split("\n").filter((l) => /^\d+$/.test(l)).map(Number) : []);
/**
 * The pids written as "<name> <pid>" lines, by name. Processes that run at the same time write
 * their lines in either order, so a line's place in the file says nothing about who wrote it.
 */
const named = (path: string): Record<string, number> =>
  Object.fromEntries(
    (existsSync(path) ? readFileSync(path, "utf8").split("\n") : [])
      .filter((l) => /^[a-z]+ \d+$/.test(l))
      .map((l) => [l.split(" ")[0] as string, Number(l.split(" ")[1])]),
  );

describe("the job engine", () => {
  it("1. every command is a job: one spawn path and one wait path for foreground and background, under bash -o pipefail, with a cwd, in its own process group", async () => {
    const jobs = engine();
    const sub = join(cwd, "sub");
    mkdirSync(sub);
    const report = 'echo "pid=$$ pgid=$(ps -o pgid= -p $$ | tr -d " ") sid=$(ps -o sid= -p $$ | tr -d " ") bash=${BASH_VERSION:+yes} pwd=$PWD"; set -o | grep pipefail';

    // Foreground: started and waited for.
    const fg = jobs.start(spec(report, { cwd: sub }));
    expect(fg.joined).toBe(false);
    const r1 = await fg.job.wait({ member: "w1", starter: true });
    expect(r1.state).toBe("ended");
    if (r1.state !== "ended") return;
    const pid = fg.job.pid;
    expect(r1.end.output.text).toMatch(new RegExp(`^pid=${pid} pgid=${pid} sid=${pid} bash=yes pwd=${sub}\\npipefail\\s+on\\n$`));
    expect(pid).not.toBe(process.pid);

    // Background: the same start, and the same wait when someone does wait.
    const bg = jobs.start(spec("echo in the background", { foreground: false, owner: "w2" }));
    const r2 = await bg.job.wait({ member: "w2" });
    expect(r2.state === "ended" && r2.end.output.text).toBe("in the background\n");

    // pipefail: a pipeline fails when any part of it does, not only the last.
    const piped = jobs.start(spec("false | cat"));
    const r3 = await piped.job.wait({ member: "w1", starter: true });
    expect(r3.state === "ended" && [r3.end.ended, r3.end.exitCode]).toEqual(["exited", 1]);

    // Three commands, three jobs, numbered from the book, each with a start and an end in the log.
    expect([fg.job.id, bg.job.id, piped.job.id]).toEqual([1, 2, 3]);
    expect(types()).toEqual(["job_spawned", "job_ended", "job_spawned", "job_ended", "job_spawned", "job_ended"]);
    expect(events.filter((e) => e.type === "job_spawned").map((e) => e.type === "job_spawned" && [e.owner, e.foreground, e.cwd])).toEqual([
      ["w1", true, sub],
      ["w2", false, cwd],
      ["w1", true, cwd],
    ]);
    for (const e of events) expect(() => BoardEventSchema.parse(e)).not.toThrow();
    expect(jobs.running()).toEqual([]);
  });

  it("1b. refuses a command whose folder is missing, and any command once the engine is closed", async () => {
    const jobs = engine();
    expect(() => jobs.start(spec("true", { cwd: join(root, "nowhere") }))).toThrow(/cannot start the command in .*nowhere/);
    expect(events).toEqual([]);
    await jobs.close();
    expect(() => jobs.start(spec("true"))).toThrow(/the daemon is stopping/);
    expect(records()).toEqual([]);
  });

  it("2. the record is written at spawn, before the command can start a child; it keeps every descendant seen and stays until the whole tree is gone", async () => {
    const jobs = engine({ graceMs: 2000 });
    const started = join(root, "started");
    const out = join(root, "pids");
    let atSpawn: { record: boolean; commandRan: boolean } | null = null;
    const watching: JobBook = {
      next: () => book.next(),
      write: (e) => {
        if (e.type === "job_spawned") {
          // The process exists and is held at the gate. Give it 100 ms to run its first command
          // if it could: it cannot, and its record is on disk already.
          const until = Date.now() + 100;
          while (Date.now() < until);
          atSpawn = { record: existsSync(join(recordsDir, `${e.pid}-${e.start}`)), commandRan: existsSync(started) };
        }
        book.write(e);
      },
    };
    // A child in the group, one in a session of its own that ignores SIGTERM, then the command exits.
    const command = `: > '${started}'; sleep 30 & echo $! >> '${out}'; setsid sh -c 'trap "" TERM; echo $$ >> "${out}"; while :; do sleep 0.05; done' & while [ "$(wc -l < '${out}')" -lt 2 ]; do sleep 0.01; done; cat '${started}.go' 2>/dev/null; while [ ! -e '${started}.go' ]; do sleep 0.01; done`;
    const { job } = jobs.start(spec(command, { book: watching, foreground: false }));
    expect(atSpawn).toEqual({ record: true, commandRan: false });
    const record = join(recordsDir, `${job.pid}-${job.start}`);
    expect(records()).toEqual([`${job.pid}-${job.start}`]);

    // Every descendant seen is in the record, with the job it belongs to and its tag.
    await until(() => printed(out).length === 2, "both children");
    const [inGroup, ownSession] = printed(out) as [number, number];
    await until(() => [inGroup, ownSession].every((p) => parseRecord(readFileSync(record, "utf8")).some((m) => m.pid === p)), "both children in the record");
    const text = readFileSync(record, "utf8");
    expect(text.split("\n")[0]).toBe(String(job.pid));
    expect(recordJob(text)).toEqual({ scope: "b1", id: job.id });
    expect(recordTag(text)).toMatch(/^[0-9a-f]{16}$/);
    for (const p of [inGroup, ownSession]) expect(parseRecord(text).find((m) => m.pid === p)?.start).toBe(processStartTime(p));

    // The command exits. One child ignores SIGTERM, so the tree is not gone for the 2 s grace:
    // the job has not ended and its record is still there.
    mkdirSync(`${started}.go`);
    await until(() => !alive(job.pid), "the command to exit");
    expect(alive(ownSession)).toBe(true);
    expect(existsSync(record)).toBe(true);
    expect(job.running).toBe(true);
    expect(types(job.id)).toEqual(["job_spawned"]);

    // Its end comes when the whole tree is gone, and only then does the record go.
    const end = await job.ended();
    expect([alive(inGroup), alive(ownSession), existsSync(record)]).toEqual([false, false, false]);
    expect([end.ended, end.exitCode, end.remained]).toEqual(["exited", 0, []]);
    expect(end.ms).toBeLessThan(2000 + 1500); // it ended by itself well before; the grace is not its time
    expect(types(job.id)).toEqual(["job_spawned", "job_ended"]);
  });

  it("2b. a command that the daemon cannot record never runs", async () => {
    const jobs = engine();
    const started = join(root, "started");
    const refusing: JobBook = {
      next: () => 7,
      write: () => {
        throw new Error("the log is closed");
      },
    };
    expect(() => jobs.start(spec(`: > '${started}'`, { book: refusing }))).toThrow(/cannot record the command, so it was not started: the log is closed/);
    expect(jobs.running()).toEqual([]);
    expect(records()).toEqual([]);
    expect(existsSync(jobs.logPath("b1", 7))).toBe(false);
    // A later command proves the first is not merely late: commands run in order of their gates.
    const next = jobs.start(spec("true"));
    await next.job.ended();
    expect(existsSync(started)).toBe(false);
  });

  it("4. wait: a foreground wait is cut and the job moves to the background, keeps running without the default limit, and still obeys a limit it was given", async () => {
    expect(FOREGROUND_WAIT_MS).toBe(25_000);
    expect(FOREGROUND_WAIT_MS).toBeLessThan(DEFAULT_TIMEOUT_MS);
    const jobs = engine({ foregroundWaitMs: 150, defaultTimeoutMs: 500 });
    expect(new Jobs({ logsDir, recordsDir }).foregroundWaitMs).toBe(FOREGROUND_WAIT_MS);

    // Cut at the cap: the result says who moved it; the job goes on, past the default limit.
    const long = jobs.start(spec("sleep 1.2; echo finished"));
    const t0 = Date.now();
    const cut = await long.job.wait({ member: "w1", starter: true });
    expect(cut).toMatchObject({ state: "running", moved: "wait_cut" });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(140);
    expect(long.job.foreground).toBe(false);
    expect(events.find((e) => e.type === "job_moved")).toMatchObject({ job: long.job.id, why: "wait_cut" });
    const end = await long.job.ended();
    expect([end.ended, end.exitCode]).toEqual(["exited", 0]);
    expect(end.ms).toBeGreaterThanOrEqual(1200); // more than twice the default limit of 500 ms
    expect(end.deliveredTo).toEqual([]); // nobody was waiting when it ended
    expect(end.log).toBe(long.job.logPath);
    expect(readFileSync(long.job.logPath, "utf8")).toBe("finished\n");

    // A limit the caller asked for holds after the move.
    const limited = jobs.start(spec("sleep 30", { timeoutMs: 600 }));
    expect(await limited.job.wait({ member: "w1", starter: true })).toMatchObject({ state: "running", moved: "wait_cut" });
    const killed = await limited.job.ended();
    expect([killed.ended, killed.stoppedBy, killed.reason]).toEqual(["timed_out", "system", "it ran past its time limit of 600 ms"]);
    expect(killed.ms).toBeGreaterThanOrEqual(590);
    expect(types(limited.job.id)).toEqual(["job_spawned", "job_moved", "job_stop", "job_ended"]);

    // A caller that goes away moves it too.
    const gone = new AbortController();
    const left = jobs.start(spec("sleep 30"));
    const waiting = left.job.wait({ member: "w1", starter: true, capMs: 60_000, gone: gone.signal });
    gone.abort();
    expect(await waiting).toMatchObject({ state: "running", moved: "caller_gone" });
    expect(events.find((e) => e.type === "job_moved" && e.job === left.job.id)).toMatchObject({ why: "caller_gone" });
    expect(left.job.running).toBe(true);

    // Someone who only joined does not move it by leaving, and a second cut of a background job moves nothing.
    expect(await left.job.wait({ member: "w2", capMs: 20 })).toMatchObject({ state: "running", moved: null });
    expect(events.filter((e) => e.type === "job_moved" && e.job === left.job.id).length).toBe(1);
  });

  it("4c. a wait that is over while the job is already being stopped moves it all the same: the call leaves without the end, so the end is owed to its starter", async () => {
    const jobs = engine();
    // The command ignores SIGTERM, so a stop takes the whole grace: the wait is cut inside it.
    const stubborn = jobs.start(spec(`trap '' TERM; echo ready; while :; do sleep 0.05; done`));
    await until(() => readFileSync(stubborn.job.logPath, "utf8").includes("ready"), "the trap to be set");
    const stopped = stubborn.job.stop("human", "enough");
    expect([stubborn.job.stopping, stubborn.job.running, stubborn.job.foreground]).toEqual([true, true, true]);
    const cut = await stubborn.job.wait({ member: "w1", starter: true, capMs: 20 });
    expect(cut).toMatchObject({ state: "running", moved: "wait_cut" });
    expect([stubborn.job.foreground, stubborn.job.joinable]).toEqual([false, false]); // moved, and nobody joins a job that is ending
    expect((await stopped).ended).toBe(true);
    const end = await stubborn.job.ended();
    expect([end.ended, end.stoppedBy, end.reason]).toEqual(["stopped", "human", "enough"]);
    // Nobody was waiting at the end, and it had left the foreground: its starter is owed the end.
    expect([end.deliveredTo, end.owed]).toEqual([[], ["w1"]]);
    expect(types(stubborn.job.id)).toEqual(["job_spawned", "job_stop", "job_moved", "job_ended"]);
    expect(ended(stubborn.job.id)).toMatchObject({ ended: "stopped", delivered_to: [], owed: ["w1"], log: stubborn.job.logPath });

    // The same when the caller goes away, not the wait: the end is owed, where it was owed to nobody.
    const second = jobs.start(spec(`trap '' TERM; echo ready; while :; do sleep 0.05; done`, { fresh: true }));
    await until(() => readFileSync(second.job.logPath, "utf8").includes("ready"), "the second trap");
    void second.job.stop("human", "enough");
    const gone = new AbortController();
    const left = second.job.wait({ member: "w1", starter: true, gone: gone.signal });
    gone.abort();
    expect(await left).toMatchObject({ state: "running", moved: "caller_gone" });
    expect((await second.job.ended()).owed).toEqual(["w1"]);

    // A wait that was given the end is not owed it: the stop ends while the starter still waits.
    const third = jobs.start(spec("echo quick; sleep 30", { fresh: true }));
    const waiting = third.job.wait({ member: "w1", starter: true });
    void third.job.stop("human", "enough");
    expect(await waiting).toMatchObject({ state: "ended", end: { ended: "stopped", deliveredTo: ["w1"], owed: [] } });
  });

  it("4b. a job that stays in the foreground is stopped at the default limit", async () => {
    const jobs = engine({ foregroundWaitMs: 60_000, defaultTimeoutMs: 300 });
    const { job } = jobs.start(spec("sleep 30"));
    const r = await job.wait({ member: "w1", starter: true });
    expect(r.state === "ended" && [r.end.ended, r.end.stoppedBy, r.end.reason, r.end.exitCode]).toEqual(["timed_out", "system", "it ran past the default time limit of 300 ms", null]);
    // A job nobody waits for from the start has no default limit at all.
    const bg = jobs.start(spec("sleep 0.7; echo late", { foreground: false }));
    expect((await bg.job.ended()).ended).toBe("exited");
  });

  it("5. stop: one sequence; who and why are recorded before the first signal; SIGTERM, grace, SIGKILL, wait until gone; the leader is reaped", async () => {
    const jobs = engine({ graceMs: 300 });
    const out = join(root, "pids");
    // The command ignores SIGTERM and so does its child in a session of its own.
    const command = `trap '' TERM; setsid sh -c 'trap "" TERM; echo $$ >> "${out}"; while :; do sleep 0.05; done' & while [ ! -s '${out}' ]; do sleep 0.01; done; echo ready; while :; do sleep 0.05; done`;
    const kill = vi.spyOn(process, "kill");
    let signalsBeforeRecord: unknown[] | null = null;
    const watching: JobBook = {
      next: () => book.next(),
      write: (e) => {
        if (e.type === "job_stop") signalsBeforeRecord = kill.mock.calls.filter(([, signal]) => signal === "SIGTERM" || signal === "SIGKILL");
        book.write(e);
      },
    };
    try {
      const { job } = jobs.start(spec(command, { book: watching, foreground: false }));
      await until(() => job.excerpt().text.includes("ready"), "the command to be ready");
      const [child] = printed(out) as [number];
      kill.mockClear();
      const t0 = Date.now();
      const stopped = await job.stop("lead", "it is not needed any more");
      const took = Date.now() - t0;

      // Gone the moment stop resolves: the child, and the leader, which is not even a zombie.
      expect(stopped).toEqual({ ended: true, remained: [] });
      expect([alive(child), existsSync(`/proc/${job.pid}`)]).toEqual([false, false]);
      expect(took).toBeGreaterThanOrEqual(290);

      // Recorded before the first signal.
      expect(signalsBeforeRecord).toEqual([]);
      expect(events.find((e) => e.type === "job_stop")).toEqual({ type: "job_stop", job: job.id, by: "lead", reason: "it is not needed any more", timeout: false });
      // SIGTERM to the group first, SIGKILL after the grace.
      const sent = kill.mock.calls.filter(([, signal]) => signal !== 0).map(([target, signal]) => `${String(signal)} ${String(target)}`);
      expect(sent.indexOf(`SIGTERM ${-job.pid}`)).toBeGreaterThanOrEqual(0);
      expect(sent.indexOf(`SIGKILL ${-job.pid}`)).toBeGreaterThan(sent.indexOf(`SIGTERM ${-job.pid}`));
      expect(sent).toContain(`SIGKILL ${-child}`);

      // The end says who stopped it and why, not "killed by a signal".
      const end = ended(job.id);
      expect([end.ended, end.stopped_by, end.reason, end.exit_code]).toEqual(["stopped", "lead", "it is not needed any more", null]);
      expect(types(job.id)).toEqual(["job_spawned", "job_stop", "job_ended"]);
      expect(records()).toEqual([]);

      // A second stop is the same stop, not a second sequence or a second record.
      expect(await job.stop("w9", "again")).toEqual({ ended: true, remained: [] });
      expect(events.filter((e) => e.type === "job_stop").length).toBe(1);
    } finally {
      kill.mockRestore();
    }
  });

  it("5b. never signals a group seen empty: after the command has exited, what it left is stopped by pid, not through the old group id", async () => {
    const jobs = engine({ graceMs: 200 });
    const out = join(root, "pids");
    const kill = vi.spyOn(process, "kill");
    try {
      const command = `setsid sh -c 'trap "" TERM; echo $$ >> "${out}"; while :; do sleep 0.05; done' > /dev/null 2>&1 & while [ ! -s '${out}' ]; do sleep 0.01; done`;
      const { job } = jobs.start(spec(command));
      const r = await job.wait({ member: "w1", starter: true });
      const [child] = printed(out) as [number];
      expect(r.state === "ended" && [r.end.ended, r.end.exitCode, r.end.remained]).toEqual(["exited", 0, []]);
      expect(alive(child)).toBe(false);
      const real = kill.mock.calls.filter(([, signal]) => signal !== 0);
      expect(real.filter(([target]) => target === -job.pid)).toEqual([]); // the leader's group: seen empty, never signalled
      expect(real.map(([target, signal]) => `${String(signal)} ${String(target)}`)).toContain(`SIGKILL ${-child}`);
    } finally {
      kill.mockRestore();
    }
  });

  it("5c. a job stopped while its run still waits for it goes with the run, and is not counted as delivered", async () => {
    const jobs = engine();
    const run = new AbortController();
    const { job } = jobs.start(spec("sleep 30"));
    const waiting = job.wait({ member: "w1", starter: true, stop: run.signal });
    run.abort();
    const r = await waiting;
    expect(r.state === "ended" && [r.end.ended, r.end.stoppedBy, r.end.reason, r.end.deliveredTo]).toEqual(["stopped", "w1", "its run was stopped", []]);
    expect(alive(job.pid)).toBe(false);
    // Its caller goes away right after, as the run's own process is stopped: the command is not
    // moved for that, and its end is owed to nobody, or a stopped run would wake its member again.
    const stopped2 = new AbortController();
    const gone = new AbortController();
    const second = jobs.start(spec("trap '' TERM; echo ready; while :; do sleep 0.05; done", { fresh: true }));
    await until(() => readFileSync(second.job.logPath, "utf8").includes("ready"), "the trap to be set");
    const waiting2 = second.job.wait({ member: "w1", starter: true, stop: stopped2.signal, gone: gone.signal });
    stopped2.abort();
    gone.abort();
    const r2 = await waiting2;
    expect(r2.state === "ended" && [r2.end.ended, r2.end.stoppedBy, r2.end.deliveredTo, r2.end.owed]).toEqual(["stopped", "w1", [], []]);
    expect(types(second.job.id)).toEqual(["job_spawned", "job_stop", "job_ended"]);
    // A background job is the daemon's: a stopped run leaves it alone.
    const bg = jobs.start(spec("sleep 30", { foreground: false }));
    const stopped = new AbortController();
    stopped.abort();
    expect(await bg.job.wait({ member: "w1", stop: stopped.signal })).toMatchObject({ state: "running", moved: null });
    expect(alive(bg.job.pid)).toBe(true);
  });

  it("6. log: output goes to a file in the state directory as it comes, the file has a limit with a note at the cut, and a result is at most half head and half tail and names the file", async () => {
    const jobs = engine({ logLimitBytes: 64 * 1024, logTailBytes: 4096 });
    const go = join(root, "go");

    // Written while the command runs, to <logs>/<scope>/j<n>.log, private to the user.
    const live = jobs.start(spec(`echo first; while [ ! -e '${go}' ]; do sleep 0.01; done; echo second`, { foreground: false }));
    expect(live.job.logPath).toBe(join(logsDir, "b1", `j${live.job.id}.log`));
    await until(() => existsSync(live.job.logPath) && readFileSync(live.job.logPath, "utf8") === "first\n", "the first line in the log");
    expect(statSync(live.job.logPath).mode & 0o777).toBe(0o600);
    mkdirSync(go);
    await live.job.ended();
    expect(readFileSync(live.job.logPath, "utf8")).toBe("first\nsecond\n");

    // 600,000 bytes of output: the file stays under its limit and says where it was cut.
    const big = jobs.start(spec("seq 1 100000"));
    const r = await big.job.wait({ member: "w1", starter: true });
    expect(r.state).toBe("ended");
    if (r.state !== "ended") return;
    const file = readFileSync(big.job.logPath, "utf8");
    expect(Buffer.byteLength(file)).toBeLessThanOrEqual(64 * 1024);
    expect(file).toContain("\n[log cut here: this file is limited to 65536 bytes; the end of the output follows when the command has ended]\n");
    expect(file).toMatch(/\n\[\d+ bytes left out\]\n/);
    expect(file.startsWith("1\n2\n3\n")).toBe(true);
    expect(file.endsWith("99999\n100000\n")).toBe(true);

    // The result: at most OUTPUT_BYTES, half from the start and half from the end, with the file's name.
    const text = r.end.output.text;
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(OUTPUT_BYTES);
    const marker = `\n[... ${r.end.output.leftOut} bytes left out; the whole output is in ${big.job.logPath} ...]\n`;
    const at = text.indexOf(marker);
    expect(at).toBeGreaterThan(0);
    expect(text.startsWith("1\n2\n3\n")).toBe(true);
    expect(text.endsWith("99999\n100000\n")).toBe(true);
    expect(Math.abs(at - (text.length - at - marker.length))).toBeLessThanOrEqual(1);
    expect(r.end.log).toBe(big.job.logPath); // kept: the waiter was not given all of it

    // A waiter that was given all of the output: the file is of no more use and is removed.
    const small = jobs.start(spec("echo all of it"));
    const s = await small.job.wait({ member: "w1", starter: true });
    expect(s.state === "ended" && [s.end.output.text, s.end.log]).toEqual(["all of it\n", null]);
    expect(existsSync(small.job.logPath)).toBe(false);
    expect(ended(small.job.id).log).toBeNull();
  });

  it("6b. a log is removed only when every member that started or joined the job was given the whole output", async () => {
    const jobs = engine();
    const go = join(root, "go");
    const command = (n: number): string => `echo out ${n}; while [ ! -e '${go}${n}' ]; do sleep 0.01; done; echo end ${n}`;

    // The starter's wait was cut, so only the member that joined is given the end: the file stays for the starter.
    const one = jobs.start(spec(command(1), { owner: "w1" }));
    expect(await one.job.wait({ member: "w1", starter: true, capMs: 20 })).toMatchObject({ state: "running", moved: "wait_cut" });
    expect(jobs.start(spec(command(1), { owner: "w2" })).joined).toBe(true);
    const w2 = one.job.wait({ member: "w2", capMs: 60_000 });
    mkdirSync(`${go}1`);
    const first = await w2;
    expect(first.state === "ended" && [first.end.output.text, first.end.output.leftOut, first.end.deliveredTo, first.end.log]).toEqual(["out 1\nend 1\n", 0, ["w2"], one.job.logPath]);
    expect(readFileSync(one.job.logPath, "utf8")).toBe("out 1\nend 1\n");
    expect(ended(one.job.id).log).toBe(one.job.logPath);

    // Both wait when it ends and both are given all of it: nobody is left to read the file.
    const two = jobs.start(spec(command(2), { owner: "w1" }));
    expect(await two.job.wait({ member: "w1", starter: true, capMs: 20 })).toMatchObject({ state: "running", moved: "wait_cut" });
    expect(jobs.start(spec(command(2), { owner: "w2" })).joined).toBe(true);
    const both = [two.job.wait({ member: "w1", capMs: 60_000 }), two.job.wait({ member: "w2", capMs: 60_000 })];
    mkdirSync(`${go}2`);
    const [a] = await Promise.all(both);
    expect(a?.state === "ended" && [[...a.end.deliveredTo].sort(), a.end.output.text, a.end.log]).toEqual([["w1", "w2"], "out 2\nend 2\n", null]);
    expect(existsSync(two.job.logPath)).toBe(false);
    expect(ended(two.job.id).log).toBeNull();

    // The member that joined left before the end (its wait was cut): the starter being given it is not enough.
    const three = jobs.start(spec(command(3), { owner: "w1", foreground: false }));
    expect(jobs.start(spec(command(3), { owner: "w2" })).joined).toBe(true);
    expect(await three.job.wait({ member: "w2", capMs: 20 })).toMatchObject({ state: "running", moved: null });
    const w1 = three.job.wait({ member: "w1", capMs: 60_000 });
    mkdirSync(`${go}3`);
    const third = await w1;
    expect(third.state === "ended" && [third.end.deliveredTo, third.end.output.leftOut, third.end.log]).toEqual([["w1"], 0, three.job.logPath]);
    expect(readFileSync(three.job.logPath, "utf8")).toBe("out 3\nend 3\n");
  });

  it("7. join: an identical command in the same cwd joins a job that runs in the background; fresh forces a new one", async () => {
    const jobs = engine();
    const runs = join(root, "runs");
    const go = join(root, "go");
    const command = `echo run >> '${runs}'; while [ ! -e '${go}' ]; do sleep 0.01; done; echo built`;

    const first = jobs.start(spec(command, { owner: "w1" }));
    // Its starter's wait is cut: from here it runs in the background, and can be joined.
    expect(await first.job.wait({ member: "w1", starter: true, capMs: 20 })).toMatchObject({ state: "running", moved: "wait_cut" });
    const w1 = first.job.wait({ member: "w1", capMs: 60_000 });
    // The same command, the same folder (through a link to it), another member: it joins.
    const link = join(root, "link");
    symlinkSync(cwd, link);
    const second = jobs.start(spec(command, { owner: "w2", cwd: link }));
    expect(second.joined).toBe(true);
    expect(second.job).toBe(first.job);
    const w2 = second.job.wait({ member: "w2", capMs: 60_000 });
    // The same member again joins too, without a second record of it.
    expect(jobs.start(spec(command, { owner: "w2" })).joined).toBe(true);
    expect(events.filter((e) => e.type === "job_joined")).toEqual([{ type: "job_joined", job: first.job.id, member: "w2" }]);

    // Another folder, or another command, is another job; so is `fresh`.
    const elsewhere = join(root, "elsewhere");
    mkdirSync(elsewhere);
    const other = jobs.start(spec(command, { owner: "w3", cwd: elsewhere }));
    expect(other.joined).toBe(false);
    const forced = jobs.start(spec(command, { owner: "w3", fresh: true }));
    expect(forced.joined).toBe(false);
    expect(new Set([first.job.id, other.job.id, forced.job.id]).size).toBe(3);

    await until(() => existsSync(runs) && readFileSync(runs, "utf8") === "run\nrun\nrun\n", "three runs, not five");
    mkdirSync(go);
    const [a, b] = await Promise.all([w1, w2]);
    expect(a.state === "ended" && b.state === "ended" && a.end === b.end).toBe(true); // one job, one end, two waiters
    expect(a.state === "ended" && [a.end.output.text, a.end.deliveredTo.sort()]).toEqual(["built\n", ["w1", "w2"]]);
    await Promise.all([other.job.ended(), forced.job.ended()]);
    expect(events.filter((e) => e.type === "job_spawned").length).toBe(3);

    // Once it has ended there is nothing to join: the same command runs again.
    const again = jobs.start(spec(command, { owner: "w2" }));
    expect(again.joined).toBe(false);
    await again.job.ended();
    expect(readFileSync(runs, "utf8")).toBe("run\nrun\nrun\nrun\n");
  });

  it("7b. join only a job that has moved to the background: the same command while the first is still waited for starts its own job; after the first has moved it joins, and its starter's run stopping does not take the command away", async () => {
    const jobs = engine();
    const runs = join(root, "runs");
    const go = join(root, "go");
    const command = `echo run >> '${runs}'; while [ ! -e '${go}' ]; do sleep 0.01; done; echo built`;

    // The first is in the foreground: the call that started it still waits for it.
    const run1 = new AbortController();
    const first = jobs.start(spec(command, { owner: "w1" }));
    const w1 = first.job.wait({ member: "w1", starter: true, capMs: 60_000, stop: run1.signal });
    expect([first.job.foreground, first.job.joinable]).toEqual([true, false]);

    // The same command from another member is a job of its own, not a join.
    const run2 = new AbortController();
    const second = jobs.start(spec(command, { owner: "w2" }));
    expect(second.joined).toBe(false);
    expect(second.job).not.toBe(first.job);
    expect(events.filter((e) => e.type === "job_joined")).toEqual([]);
    await until(() => existsSync(runs) && readFileSync(runs, "utf8") === "run\nrun\n", "both commands to run");

    // So the first starter's run stopping takes only its own command with it.
    run1.abort();
    const stopped = await w1;
    expect(stopped.state === "ended" && [stopped.end.ended, stopped.end.stoppedBy, stopped.end.reason]).toEqual(["stopped", "w1", "its run was stopped"]);
    expect(second.job.running).toBe(true);

    // The second moves to the background when its starter's wait is cut. From then on it is joined.
    expect(await second.job.wait({ member: "w2", starter: true, capMs: 20, stop: run2.signal })).toMatchObject({ state: "running", moved: "wait_cut" });
    expect([second.job.foreground, second.job.joinable]).toEqual([false, true]);
    const third = jobs.start(spec(command, { owner: "w3" }));
    expect(third.joined).toBe(true);
    expect(third.job).toBe(second.job);
    expect(events.filter((e) => e.type === "job_joined")).toEqual([{ type: "job_joined", job: second.job.id, member: "w3" }]);
    const w3 = third.job.wait({ member: "w3", capMs: 60_000 });

    // The starter's run stops: the job is no longer that run's, so the member that joined keeps it.
    run2.abort();
    expect(events.filter((e) => e.type === "job_stop" && e.job === second.job.id)).toEqual([]);
    expect(second.job.running).toBe(true);
    mkdirSync(go);
    const end = await w3;
    expect(end.state === "ended" && [end.end.ended, end.end.exitCode, end.end.output.text, end.end.deliveredTo]).toEqual(["exited", 0, "built\n", ["w3"]]);
    expect(types(second.job.id)).toEqual(["job_spawned", "job_moved", "job_joined", "job_ended"]);
    expect(readFileSync(runs, "utf8")).toBe("run\nrun\n"); // started twice, never a third time
  });

  it("8. end: a job's end is an event of its own, readable by itself: exit code, time, cwd, the last 20 lines, and who was already given the result", async () => {
    const jobs = engine();
    const waited = jobs.start(spec("seq 1 100; exit 3", { owner: "w1" }));
    const r = await waited.job.wait({ member: "w1", starter: true });
    expect(r.state).toBe("ended");
    const e = ended(waited.job.id);
    expect(BoardEventSchema.parse(e)).toMatchObject({ type: "job_ended" });
    expect(e).toEqual({
      type: "job_ended",
      job: waited.job.id,
      owner: "w1",
      command: "seq 1 100; exit 3",
      cwd,
      ended: "exited",
      exit_code: 3,
      signal: null,
      stopped_by: null,
      reason: null,
      ms: e.ms,
      tail: Array.from({ length: 20 }, (_, i) => `${81 + i}\n`).join(""),
      log: null,
      delivered_to: ["w1"],
      owed: [], // its starter's own call has it
      remained: [],
    });
    expect(e.ms).toBeGreaterThanOrEqual(0);
    expect(e.ms).toBeLessThan(10_000);
    // The event is in the book before the waiter is told.
    expect(types(waited.job.id)).toEqual(["job_spawned", "job_ended"]);

    // Nobody waiting: nobody was given it, and the log is kept for whoever asks later.
    const alone = jobs.start(spec(`printf '%s\\n' "$(printf 'y%.0s' $(seq 1 3000))" "$(printf 'z%.0s' $(seq 1 3000))" last; kill -SEGV $$`, { owner: "w2", foreground: false }));
    await alone.job.ended();
    const a = ended(alone.job.id);
    expect([a.ended, a.exit_code, a.signal, a.delivered_to, a.log]).toEqual(["signalled", null, "SIGSEGV", [], alone.job.logPath]);
    expect(a.owed).toEqual(["w2"]); // it ended in the background and its starter was not given it
    expect(Buffer.byteLength(a.tail)).toBeLessThanOrEqual(4096); // about 4 KiB, whole lines
    expect(a.tail).toBe(`${"z".repeat(3000)}\nlast\n`);

    // A long command is cut in the event; the job itself keeps all of it.
    const longCommand = `: ${"x".repeat(1500)}`;
    const cut = jobs.start(spec(longCommand));
    await cut.job.wait({ member: "w1", starter: true });
    expect(ended(cut.job.id).command).toBe(`${longCommand.slice(0, 1000)}…`);
    expect(cut.job.command).toBe(longCommand);
  });

  it("8b. who a job's end is owed to: for one that ended in the background, its starter and each member that joined, less those whose wait was answered; for one stopped with its starter's run, nobody", async () => {
    const jobs = engine();
    const go = join(root, "go");
    const command = (n: number): string => `while [ ! -e '${go}${n}' ]; do sleep 0.01; done; echo end ${n}`;

    // Moved to the background, joined by two; one of them waits when it ends.
    const one = jobs.start(spec(command(1), { owner: "w1" }));
    expect(await one.job.wait({ member: "w1", starter: true, capMs: 20 })).toMatchObject({ state: "running", moved: "wait_cut" });
    expect([jobs.start(spec(command(1), { owner: "w2" })).joined, jobs.start(spec(command(1), { owner: "w3" })).joined]).toEqual([true, true]);
    const w2 = one.job.wait({ member: "w2", capMs: 60_000 });
    mkdirSync(`${go}1`);
    const end = await w2;
    expect(end.state === "ended" && [end.end.deliveredTo, end.end.owed]).toEqual([["w2"], ["w1", "w3"]]);
    expect([ended(one.job.id).delivered_to, ended(one.job.id).owed]).toEqual([["w2"], ["w1", "w3"]]);

    // Its starter went away (a cut connection): the command goes on, and its end is owed to the starter.
    const gone = new AbortController();
    const two = jobs.start(spec(command(2), { owner: "w1" }));
    const waiting = two.job.wait({ member: "w1", starter: true, gone: gone.signal });
    gone.abort();
    expect(await waiting).toMatchObject({ state: "running", moved: "caller_gone" });
    mkdirSync(`${go}2`);
    await two.job.ended();
    expect([ended(two.job.id).ended, ended(two.job.id).delivered_to, ended(two.job.id).owed]).toEqual(["exited", [], ["w1"]]);

    // Stopped with its starter's run while still waited for: that is the run's own end, owed to nobody.
    const run = new AbortController();
    const three = jobs.start(spec(command(3), { owner: "w1" }));
    const stopped = three.job.wait({ member: "w1", starter: true, stop: run.signal });
    run.abort();
    await stopped;
    expect([ended(three.job.id).ended, ended(three.job.id).delivered_to, ended(three.job.id).owed]).toEqual(["stopped", [], []]);

    // Stopped by someone else in the background: its starter is owed the end.
    const four = jobs.start(spec(command(4), { owner: "w1", foreground: false }));
    await four.job.stop("lead", "not needed");
    expect([ended(four.job.id).ended, ended(four.job.id).stopped_by, ended(four.job.id).owed]).toEqual(["stopped", "lead", ["w1"]]);
  });

  it("a job that ended at once has its tag looked for among the new pids only; one that ran for longer, among every pid", async () => {
    expect(FRESH_PIDS_MS).toBe(1000);
    // What the search was, for one command that leaves nothing: by the limit alone, not by a clock.
    const searched = async (freshPidsMs: number): Promise<{ every: number; fresh: number }> => {
      const jobs = engine({ freshPidsMs });
      const was = tagScans();
      const { job } = jobs.start(spec("true", { fresh: true }));
      expect((await job.wait({ member: "w1", starter: true })).state).toBe("ended");
      const now = tagScans();
      return { every: now.every - was.every, fresh: now.fresh - was.fresh };
    };
    // Any life is under an hour: the new pids only.
    expect(await searched(3_600_000)).toEqual({ every: 0, fresh: 1 });
    // No life is under 0 ms: every pid, as for a job that ran past the limit.
    expect(await searched(0)).toEqual({ every: 1, fresh: 0 });
  });

  it("T-G3g. a job's run time is on the monotonic clock: with the wall clock moved an hour back once a command of a second has begun, its end looks for its tag among every pid, and records the whole time it ran", async () => {
    // A limit far under the command's second: only a run time read from the moved wall clock is under it.
    const jobs = engine({ freshPidsMs: 300 });
    const { job } = jobs.start(spec("echo began; sleep 1", { fresh: true }));
    await until(() => job.excerpt().text.includes("began"), "the command to begin");
    const was = tagScans();
    const wall = Date.now.bind(Date);
    // The command has begun: the wall clock jumps an hour back. The only wait from here on is the
    // engine's own, for the end.
    const moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
    try {
      await job.ended();
    } finally {
      moved.mockRestore();
    }
    const now = tagScans();
    const end = ended(job.id);
    // Each is told, should either fail: the search its end made, and the time it recorded.
    expect.soft({ every: now.every - was.every, fresh: now.fresh - was.fresh }).toEqual({ every: 1, fresh: 0 });
    expect.soft(end.ms).toBeGreaterThanOrEqual(1000);
    // A time below zero is no valid job_ended: a later read of the board's log skips it.
    expect.soft(BoardEventSchema.safeParse(end).success).toBe(true);
  });

  it("T-G3j. a job's time so far is on the monotonic clock: with the wall clock moved an hour back once a command in the foreground has begun, the cut of its starter's wait moves it to the background with the time it had run, at zero or above, in a valid job_moved and in the running result", async () => {
    const jobs = engine();
    const { job } = jobs.start(spec("echo began; sleep 2", { fresh: true }));
    await until(() => job.excerpt().text.includes("began"), "the command to begin");
    expect(job.foreground).toBe(true);
    const wall = Date.now.bind(Date);
    // The command has begun: the wall clock jumps an hour back. The test's waits from here on are
    // on the monotonic clock: 50 ms, then its starter's wait, cut after 20 ms.
    const moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
    let cut: WaitResult | undefined;
    try {
      const end = performance.now() + 50;
      while (performance.now() < end) await new Promise((r) => setTimeout(r, 5));
      cut = await job.wait({ member: "w1", starter: true, capMs: 20 });
    } finally {
      moved.mockRestore();
    }
    expect(cut).toMatchObject({ state: "running", moved: "wait_cut" });
    expect(job.foreground).toBe(false);
    const move = events.find((e) => e.type === "job_moved" && e.job === job.id);
    expect(move).toMatchObject({ type: "job_moved", why: "wait_cut" });
    // Each is told, should either fail: the time it had run (so at zero or above), in the event and
    // in the result, and that the event is valid by the board's schema (a read of the board's log
    // skips one that is not).
    expect.soft(move?.type === "job_moved" ? move.after_ms : null).toBeGreaterThanOrEqual(50);
    expect.soft(BoardEventSchema.safeParse(move).success).toBe(true);
    expect.soft(cut?.state === "running" ? cut.ms : null).toBeGreaterThanOrEqual(50);
  });

  it("a stopped or killed job leaves no process: a tree with a group child, a session child and one that cleared its tag", async () => {
    const jobs = engine({ graceMs: 300 });
    const out = join(root, "pids");
    const command = [
      `sleep 300 & echo "group $!" >> '${out}'`,
      `setsid sleep 301 & echo "session $!" >> '${out}'`,
      `(setsid sh -c 'echo "double $$" >> "${out}"; exec sleep 302' &)`, // double fork: its parent is gone at once
      `env -u DAEMON_RUN_TAG setsid sh -c 'echo "untagged $$" >> "${out}"; exec sleep 303' &`, // seen below the leader, without the tag
      `while [ "$(wc -l < '${out}')" -lt 4 ]; do sleep 0.01; done; echo ready; wait`,
    ].join("\n");
    for (const how of ["stop", "kill", "close"] as const) {
      rmSync(out, { force: true });
      const { job } = jobs.start(spec(command, { foreground: false, fresh: true }));
      await until(() => job.excerpt().text.includes("ready"), "the tree");
      // By name: the last two write their lines at the same time, in either order.
      const by = named(out);
      expect(Object.keys(by).sort()).toEqual(["double", "group", "session", "untagged"]);
      const { group: inGroup, session: ownSession, double: doubleFork, untagged } = by as { group: number; session: number; double: number; untagged: number };
      const pids = [inGroup, ownSession, doubleFork, untagged];
      // Two ways a process is known. Seen below the leader: the untagged one has only that. The
      // tag: the double-forked one has only that, since its parent was gone before any look.
      await until(() => [inGroup, ownSession, untagged].every((p) => job.known.some((m) => m.pid === p)), "the children in the record");
      expect(alive(doubleFork)).toBe(true);
      if (how === "stop") await job.stop("lead", "done");
      if (how === "close") await jobs.stopWhere((j) => j === job, "system", "the board was archived");
      if (how === "kill") {
        // Killed from outside: the engine sees the leader die and stops what it left.
        process.kill(job.pid, "SIGKILL");
        await job.ended();
      }
      expect([job.pid, ...pids].filter(alive)).toEqual([]);
      expect(job.running).toBe(false);
      expect(records()).toEqual([]);
      const end = ended(job.id);
      expect([end.ended, end.remained]).toEqual([how === "kill" ? "signalled" : "stopped", []]);
      if (how === "kill") expect(end.signal).toBe("SIGKILL");
    }
    expect(jobs.running()).toEqual([]);
  });
});
