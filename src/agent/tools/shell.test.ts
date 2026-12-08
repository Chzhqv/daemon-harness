import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scratchJobs, type ScratchJobs } from "../../../test/helpers/jobs.js";
import { failureKind } from "../../board/ledger.js";
import { LOG_LIMIT_BYTES } from "../../jobs/log.js";
import { ToolError } from "./common.js";
import { descendants } from "./processes.js";
import { processStartTime, shellTool, type ShellContext } from "./shell.js";

let root: string;
let ctx: ShellContext;
let jobs: ScratchJobs;
let abort: AbortController;
const spawned: ChildProcess[] = [];
const stray: number[] = [];

beforeEach(async () => {
  root = realpathSync(await mkdtemp(join(tmpdir(), "shell-")));
  abort = new AbortController();
  jobs = scratchJobs(root, { graceMs: 300 });
  ctx = { cwd: join(root, "work"), home: join(root, "home"), signal: abort.signal, jobs: jobs.scope };
  await mkdir(ctx.cwd);
  await mkdir(ctx.home);
});

afterEach(async () => {
  await jobs.engine.close("system", "the test is over");
  for (const c of spawned.splice(0)) {
    if (c.pid !== undefined) {
      try {
        process.kill(-c.pid, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  for (const pid of stray.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // gone
    }
  }
  await rm(root, { recursive: true, force: true });
});

const run = (command: string, extra: Record<string, unknown> = {}) => shellTool(ctx, { command, ...extra });

const sleepMs = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for `cond`; the deadline only bounds a hang. */
async function until(cond: () => boolean | Promise<boolean>, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleepMs(5);
  }
}

/** The running command's record: its file name, once the engine has written it. */
async function recordName(): Promise<string> {
  let names: string[] = [];
  await until(async () => (names = await readdir(jobs.recordsDir).catch(() => [])).length > 0, "the process-group record");
  return names[0]!;
}

const records = (): Promise<string[]> => readdir(jobs.recordsDir).catch(() => []);
/** True once the process is gone or a zombie. */
const isDead = (pid: number) => processStartTime(pid) === null;
/** The first line of every result: exit code, time, folder. */
const first = (exit: string, cwd = ctx.cwd): RegExp => new RegExp(`^exit ${exit.replace(/[()]/g, "\\$&")}, \\d+\\.\\ds, cwd ${cwd}\\n`);
const body = (text: string): string => text.slice(text.indexOf("\n") + 1);

describe("shellTool output", () => {
  it("starts with the exit code, the time and the folder, then the output as it was written, stderr too", async () => {
    const r = await run("echo out; echo err >&2; echo again");
    expect(r.text).toMatch(first("0"));
    expect(body(r.text)).toBe("out\nerr\nagain\n");
    expect(r.isError).toBe(false);
  });

  it("says (no output) for a silent command", async () => {
    const r = await run("true");
    expect(body(r.text)).toBe("(no output)");
    expect(r.isError).toBe(false);
  });

  it("keeps a multi-byte character intact", async () => {
    const r = await run("printf '\\342\\202\\254 \\360\\237\\230\\200 \\303\\251'");
    expect(body(r.text)).toBe("€ \u{1F600} é");
  });

  it("inherits the environment, with the context's own on top", async () => {
    process.env["SHELL_TEST_VAR"] = "visible";
    try {
      ctx = { ...ctx, env: { DAEMON_MEMBER: "w1" } };
      expect(body((await run("echo $SHELL_TEST_VAR $DAEMON_MEMBER")).text)).toBe("visible w1\n");
    } finally {
      delete process.env["SHELL_TEST_VAR"];
    }
  });
});

describe("shellTool status", () => {
  it("3. status comes from the exit code: non-zero, could-not-run (126, 127), killed by a signal and timed out are errors; the result starts with exit code, time and cwd", async () => {
    const sub = join(ctx.cwd, "sub");
    await mkdir(sub);
    const ok = await run("echo fine", { cwd: "sub" });
    expect(ok.text).toMatch(first("0", sub));
    expect(ok.isError).toBe(false);

    const nonZero = await run("echo some output; exit 3");
    expect(nonZero.text).toMatch(first("3"));
    expect(body(nonZero.text)).toBe("some output\n");
    expect(nonZero.isError).toBe(true);

    // pipefail: the failure of any part of a pipeline is the pipeline's.
    const piped = await run("false | tail -1");
    expect(piped.text).toMatch(first("1"));
    expect(piped.isError).toBe(true);

    const notExec = join(ctx.cwd, "notexec");
    await writeFile(notExec, "hi\n");
    const cannotRun = await run(notExec);
    expect(cannotRun.text).toMatch(first("126"));
    expect(cannotRun.isError).toBe(true);

    const notFound = await run("definitely-not-a-command-xyz");
    expect(notFound.text).toMatch(first("127"));
    expect(notFound.isError).toBe(true);

    const signalled = await run("kill -9 $$");
    expect(signalled.text).toMatch(first("none (killed by SIGKILL)"));
    expect(signalled.isError).toBe(true);

    const t0 = Date.now();
    const timedOut = await run("echo started; sleep 30", { timeout: 300 });
    expect(timedOut.text).toMatch(first("none (timed out: it ran past its time limit of 300 ms)"));
    expect(body(timedOut.text)).toBe("started\n");
    expect(timedOut.isError).toBe(true);
    expect(Date.now() - t0).toBeLessThan(3000);

    // The ledger reads the kind of a failed call off the same first line.
    expect([nonZero, piped, cannotRun, notFound].map((r) => failureKind("shell", r.text))).toEqual(["failed_exit", "failed_exit", "failed_exit", "failed_exit"]);
    expect([signalled, timedOut].map((r) => failureKind("shell", r.text))).toEqual(["failed_killed", "failed_killed"]);
    // What each call's job says is what the result says.
    expect(jobs.events.filter((e) => e.type === "job_ended").map((e) => e.type === "job_ended" && (e.exit_code ?? e.ended))).toEqual([0, 3, 1, 126, 127, "signalled", "timed_out"]);
  });
});

describe("shellTool on the engine", () => {
  it("10. the daemon driver's shell tool runs on the engine: every call is a job, started, waited for and ended there", async () => {
    const r = await run("echo one");
    expect(r.text).toMatch(first("0"));
    expect(jobs.events.map((e) => e.type)).toEqual(["job_spawned", "job_ended"]);
    expect(jobs.events[0]).toMatchObject({ type: "job_spawned", job: 1, owner: "tester", command: "echo one", cwd: ctx.cwd, foreground: true, timeout_ms: null });
    expect(jobs.events[1]).toMatchObject({ type: "job_ended", job: 1, ended: "exited", exit_code: 0, tail: "one\n", delivered_to: ["tester"], log: null });
    expect(jobs.engine.running()).toEqual([]);
    // The tool keeps no process of its own: while a command runs, the engine lists it.
    const fifo = join(root, "go");
    (await import("node:child_process")).execFileSync("mkfifo", [fifo]);
    const p = run(`cat ${fifo}`, { timeout: 60_000 });
    await until(() => jobs.engine.running().length === 1, "the job");
    const job = jobs.engine.running()[0]!;
    expect([job.id, job.owner, job.command, job.foreground, job.timeoutMs]).toEqual([2, "tester", `cat ${fifo}`, true, 60_000]);
    await writeFile(fifo, "through the engine\n");
    expect(body((await p).text)).toBe("through the engine\n");
  });

  it("says that a command is being stopped when its call is over inside the stop, and its end is owed to the member", async () => {
    const gone = new AbortController();
    ctx = { ...ctx, gone: gone.signal };
    const log = join(jobs.logsDir, "t1", "j1.log");
    // The command ignores SIGTERM, so the stop takes its whole grace, and the call ends inside it.
    const p = run("trap '' TERM; echo ready; while :; do sleep 0.05; done");
    await until(() => existsSync(log) && readFileSync(log, "utf8").includes("ready"), "the trap to be set");
    const job = jobs.engine.running()[0]!;
    void job.stop("human", "enough");
    gone.abort();
    const left = await p;
    expect(left.isError).toBe(false);
    expect(left.text).toMatch(first("none (still running)"));
    // No "it is still running", and no time limit: only its end is still to come, and that is promised.
    expect(body(left.text)).toMatch(
      new RegExp(
        `^\\[the daemon moved this command to the background as job j1 after waiting \\d+\\.\\ds: it is being stopped\\. Its output is written to ${log}\\. ` +
          "When it ends you are sent a message, which starts a run if you are in none: so do not poll it\\. ",
      ),
    );
    expect(jobs.events.map((e) => e.type)).toEqual(["job_spawned", "job_stop", "job_moved"]);
    await job.ended();
    expect(jobs.events.at(-1)).toMatchObject({ type: "job_ended", job: 1, ended: "stopped", stopped_by: "human", delivered_to: [], owed: ["tester"] });
  });

  it("says that the daemon moved a long command to the background, gives the job id, and joins it when the command is run again", async () => {
    await jobs.engine.close();
    jobs = scratchJobs(root, { graceMs: 300, foregroundWaitMs: 200 });
    ctx = { ...ctx, jobs: jobs.scope };
    const go = join(root, "go");
    const command = `echo started; while [ ! -e ${go} ]; do sleep 0.01; done; echo finished`;

    const moved = await run(command);
    const log = join(jobs.logsDir, "t1", "j1.log");
    expect(moved.text).toMatch(first("none (still running)"));
    expect(body(moved.text)).toMatch(
      new RegExp(
        `^\\[the daemon moved this command to the background as job j1 after waiting 0\\.\\ds: it is still running, and it has no time limit\\. Its output is written to ${log}\\. ` +
          'When it ends you are sent a message, which starts a run if you are in none: so do not poll it\\. To wait for it inside this run: job_wait \\{jobs: \\["j1"\\]\\}\\. To stop it: job_stop \\{job: "j1"\\}\\.\\]\\nstarted\\n$',
      ),
    );
    expect(moved.isError).toBe(false);
    expect(jobs.events.map((e) => e.type)).toEqual(["job_spawned", "job_moved"]);

    // Again, still running: the wait is cut again, and nothing is moved twice.
    const still = await run(command);
    expect(still.text).toMatch(first("none (still running)"));
    expect(body(still.text)).toMatch(
      /^\[joined job j1: you started this same command in this folder \d+\.\ds before this call, and it is still that run\. What follows is that run's output and result, not a new run's\. To start it again instead, pass fresh: true; to stop that run, job_stop \{job: "j1"\}\.\]\n\[job j1 is still running in the background, and it has no time limit\. /,
    );
    expect(jobs.events.filter((e) => e.type === "job_moved").length).toBe(1);

    // Again, and it ends while this call waits: the call gets the result of job 1.
    const joining = run(command);
    await mkdir(go);
    const done = await joining;
    expect(done.text).toMatch(first("0"));
    expect(body(done.text)).toMatch(/^\[joined job j1: [^\n]+\]\nstarted\nfinished\n$/);
    expect(done.isError).toBe(false);
    expect(jobs.events.filter((e) => e.type === "job_spawned").length).toBe(1);
    expect(jobs.events.find((e) => e.type === "job_ended")).toMatchObject({ job: 1, delivered_to: ["tester"] });

    // `fresh` starts the command although the same one is running; a limit that was asked for is named.
    await rm(go, { recursive: true });
    const one = await run(command, { timeout: 60_000 });
    expect(body(one.text)).toContain("as job j2 after waiting");
    expect(body(one.text)).toContain("it is stopped when it has run 60000 ms");
    const two = await run(command, { fresh: true });
    expect(body(two.text)).toContain("as job j3 after waiting");
    expect(jobs.engine.running().map((j) => j.id)).toEqual([2, 3]);
  });
});

describe("shellTool timeout and abort", () => {
  it("escalates to SIGKILL when SIGTERM is ignored", async () => {
    const t0 = Date.now();
    const r = await run('trap "" TERM; while :; do sleep 0.05; done', { timeout: 300 });
    expect(r.text).toMatch(first("none (timed out: it ran past its time limit of 300 ms)"));
    expect(Date.now() - t0).toBeGreaterThanOrEqual(600); // the limit, then the grace
    expect(Date.now() - t0).toBeLessThan(6000);
  });

  it("stopping the run stops the whole group, including a child of the shell, and records who and why", async () => {
    const p = run("sleep 30 & echo $!; wait");
    // Abort once the shell has started its child, not after a pause that a busy machine overruns.
    const leader = Number((await recordName()).split("-")[0]);
    await until(() => descendants(leader).length > 0, "the shell's child");
    abort.abort();
    const r = await p;
    expect(r.text).toMatch(first("none (stopped by @tester: its run was stopped)"));
    expect(r.isError).toBe(true);
    const childPid = Number(/^(\d+)$/m.exec(body(r.text))?.[1]);
    expect(Number.isInteger(childPid)).toBe(true);
    // Gone when the call returns: no wait here.
    expect([isDead(leader), isDead(childPid)]).toEqual([true, true]);
    expect(jobs.events.find((e) => e.type === "job_stop")).toMatchObject({ by: "tester", reason: "its run was stopped" });
    expect(jobs.events.find((e) => e.type === "job_ended")).toMatchObject({ ended: "stopped", delivered_to: [] });
  });

  it("a script's stop is recorded as the script's", async () => {
    ctx = { ...ctx, stoppedWhy: "the script that ran it was stopped" };
    const p = run("sleep 30");
    await recordName();
    abort.abort();
    expect((await p).text).toMatch(first("none (stopped by @tester: the script that ran it was stopped)"));
  });

  it("does not start when already aborted", async () => {
    abort.abort();
    const err = await run(`touch ${join(ctx.cwd, "ran")}`).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("EABORTED");
    expect(await readdir(ctx.cwd)).toEqual([]);
    expect(existsSync(jobs.recordsDir)).toBe(false);
    expect(jobs.events).toEqual([]);
  });

  it("refuses to start anything once the engine is closed", async () => {
    await jobs.engine.close();
    const err = await run("true").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("ECLOSED");
  });
});

describe("shellTool environment", () => {
  it("runs in cwd, relative to the context's folder or absolute", async () => {
    const sub = join(ctx.cwd, "sub");
    await mkdir(sub);
    expect(body((await run("pwd", { cwd: "sub" })).text)).toBe(`${sub}\n`);
    expect(body((await run("pwd", { cwd: sub })).text)).toBe(`${sub}\n`);
  });

  it("runs in the context's folder by default and resolves ~/ against home", async () => {
    expect(body((await run("pwd")).text)).toBe(`${ctx.cwd}\n`);
    const home = await run("pwd", { cwd: "~/" });
    expect(home.text).toMatch(first("0", ctx.home));
    expect(body(home.text)).toBe(`${ctx.home}\n`);
  });

  it("throws ToolError for a missing cwd", async () => {
    const err = await run("true", { cwd: "nope" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ToolError);
    expect((err as ToolError).code).toBe("ESPAWN");
    expect((err as ToolError).message).toContain(join(ctx.cwd, "nope"));
    expect(await records()).toEqual([]);
  });

  it("throws EARGS for bad args, the old `workdir` among them: an argument it does not know is refused, not ignored", async () => {
    for (const bad of [null, {}, { command: 1 }, { command: "x", timeout: -1 }, { command: "x", timeoutMs: 5 }, { command: "x", cwd: 3 }, { command: "x", fresh: "yes" }, { command: "pwd", workdir: "sub" }]) {
      const err = await shellTool(ctx, bad).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ToolError);
      expect((err as ToolError).code).toBe("EARGS");
    }
    expect(jobs.events).toEqual([]);
  });
});

describe("shellTool process-group record", () => {
  it("exists during the run and is gone after", async () => {
    // The command runs until the test opens its fifo, so the record is read while it runs for certain.
    const fifo = join(root, "go");
    (await import("node:child_process")).execFileSync("mkfifo", [fifo]);
    const p = run(`cat ${fifo}`);
    const name = await recordName();
    expect(await records()).toHaveLength(1);
    const m = /^(\d+)-(\d+)$/.exec(name);
    expect(m).not.toBeNull();
    expect(processStartTime(Number(m?.[1]))).toBe(m?.[2]);
    expect(statSync(jobs.recordsDir).mode & 0o777).toBe(0o700);
    await writeFile(fifo, "");
    await p;
    expect(await records()).toEqual([]);
  });

  it("is removed after a timeout and an abort", async () => {
    await run("sleep 30", { timeout: 200 });
    expect(await records()).toEqual([]);
    const p = run("sleep 30");
    await recordName();
    abort.abort();
    await p;
    expect(await records()).toEqual([]);
  });
});

describe("shellTool bounded output", () => {
  it("keeps both ends of a very large stream, stays under 40,000 bytes, and names the file that holds the output", async () => {
    const r = await run("printf START; head -c 30000000 /dev/zero | tr '\\0' x; printf END; echo E1 >&2");
    const log = join(jobs.logsDir, "t1", "j1.log");
    expect(r.isError).toBe(false);
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(40_000);
    expect(body(r.text).startsWith("STARTxxx")).toBe(true);
    expect(r.text.endsWith("xxxENDE1\n")).toBe(true);
    const m = new RegExp(`\\n\\[\\.\\.\\. (\\d+) bytes left out; the whole output is in ${log} \\.\\.\\.\\]\\n`).exec(r.text);
    expect(m).not.toBeNull();
    // The file is kept, and is itself limited: 30 MB of output do not fill the disk.
    const size = statSync(log).size;
    expect(size).toBeLessThanOrEqual(LOG_LIMIT_BYTES);
    expect(size).toBeGreaterThan(LOG_LIMIT_BYTES - 4096);
    expect(readFileSync(log, "utf8")).toContain(`[log cut here: this file is limited to ${LOG_LIMIT_BYTES} bytes;`);
    expect(jobs.events.find((e) => e.type === "job_ended")).toMatchObject({ log });
  });

  it("does not corrupt multi-byte characters at the cut", async () => {
    // 3-byte characters never align with the cut points of an offset stream.
    const r = await run("printf ab; yes '€' | tr -d '\\n' | head -c 600000");
    expect(r.text).not.toContain("�");
    expect(Buffer.byteLength(r.text)).toBeLessThanOrEqual(40_000);
  });

  it("returns output under the cap whole, and then keeps no file", async () => {
    const r = await run("head -c 30000 /dev/zero | tr '\\0' y");
    expect(body(r.text)).toBe("y".repeat(30_000));
    expect(existsSync(join(jobs.logsDir, "t1", "j1.log"))).toBe(false);
  });
});

describe("shellTool background children", () => {
  it("returns promptly with output and stops a background sleep", async () => {
    const t0 = Date.now();
    const r = await run("sleep 30 & echo hi; echo $! >&2");
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(r.text).toMatch(first("0"));
    const pid = Number(/^hi\n(\d+)\n$/.exec(body(r.text))?.[1]);
    expect(Number.isInteger(pid)).toBe(true);
    expect(isDead(pid)).toBe(true); // gone when the call returns
  });

  it("stops a background child that detached its output too, and one in a session of its own", async () => {
    const r = await run("sleep 30 >/dev/null 2>&1 & echo $!; setsid sleep 31 >/dev/null 2>&1 & echo $!");
    const pids = body(r.text).trim().split("\n").map(Number);
    expect(pids.length).toBe(2);
    expect(pids.map(isDead)).toEqual([true, true]);
  });
});

describe("processStartTime", () => {
  it("returns the start time of a live process and null for a dead one", async () => {
    const child = spawn("sleep", ["30"], { stdio: "ignore", detached: true });
    spawned.push(child);
    const pid = child.pid as number;
    expect(processStartTime(pid)).toMatch(/^\d+$/);
    expect(processStartTime(pid)).toBe(processStartTime(pid));
    process.kill(pid, "SIGKILL");
    await new Promise((r) => child.once("exit", r));
    expect(processStartTime(pid)).toBeNull();
    expect(processStartTime(2 ** 22 + 12345)).toBeNull();
  });

  it("parses a command name holding spaces and parentheses", async () => {
    const dir = join(root, "bin");
    await mkdir(dir);
    const weird = join(dir, "x) S 1 (y");
    await symlink((await import("node:child_process")).execFileSync("which", ["sleep"]).toString().trim(), weird);
    const self = processStartTime(process.pid);
    const child = spawn(weird, ["30"], { stdio: "ignore", detached: true });
    spawned.push(child);
    const pid = child.pid as number;
    // Until the child has exec'd, its name is still this process's.
    let stat = "";
    await until(async () => (stat = await readFile(`/proc/${pid}/stat`, "latin1")).includes("(x) S 1 (y)"), "the child to exec");
    expect(stat).toContain("(x) S 1 (y)");
    const start = processStartTime(pid);
    expect(start).toMatch(/^\d+$/);
    // Splitting on spaces would shift the fields by four and give a small number such as a priority.
    expect(BigInt(start as string)).toBeGreaterThanOrEqual(BigInt(self as string));
    const naive = stat.split(" ")[21];
    expect(start).not.toBe(naive);
    // The same value comes from a split after the last ")".
    expect(start).toBe(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
  });

  it.skipIf(!existsSync("/usr/bin/perl"))("treats a zombie as gone", async () => {
    // The perl parent never waits, so its exited child stays a zombie.
    const sh = spawn("perl", ["-e", '$|=1; my $p = fork(); exit 0 if $p == 0; print "$p\\n"; sleep 5;'], {
      stdio: ["ignore", "pipe", "ignore"],
      detached: true,
    });
    spawned.push(sh);
    const out = await new Promise<string>((resolve) => sh.stdout?.once("data", (d: Buffer) => resolve(d.toString())));
    const pid = Number(out.trim());
    stray.push(pid);
    const state = (text: string): string => text.slice(text.lastIndexOf(")") + 2, text.lastIndexOf(")") + 3);
    let stat = "";
    await until(async () => state((stat = await readFile(`/proc/${pid}/stat`, "latin1"))) === "Z", "the child to become a zombie");
    expect(stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3)).toBe("Z");
    expect(processStartTime(pid)).toBeNull();
  });
});
