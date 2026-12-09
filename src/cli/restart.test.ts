/**
 * Part 9a, E, part 9c, F and G, and part 9e, T1: `daemon daemon restart` against a real daemon and
 * the fake model. It stops the daemon and starts a new one in the background: a new pid in a session
 * of its own, its output appended to daemon.log, the same boards. It waits for nobody: while a
 * member is in a run, or a thread's run is active, it is refused unless --force (`daemon daemon
 * upgrade` waits for the members). With --force the member it cut is told so after the restart, in
 * one `[restart]` post that wakes it. A daemon that exits as it starts is reported with the last
 * lines of the log.
 */
import { chmodSync, existsSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEnv, gateExists, isProcessAlive, readGatePid, releaseGate, slowCommand, waitFor, type TestEnv } from "../../test/helpers/harness.js";

/** What the CLI says when it refuses for the members in a run. */
const REFUSED = "1 member(s) working; a restart interrupts them. Use --force to restart anyway, or `daemon daemon upgrade` to wait for them";

let env: TestEnv | undefined;
/** The daemons the restarts started: no harness tracks them, so each test's end stops them. */
const started = new Set<number>();

afterEach(async () => {
  for (const pid of started) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // gone
      }
    }
  }
  for (const pid of started) await waitFor(() => !isProcessAlive(pid), 10_000, `daemon ${pid} to be gone`);
  started.clear();
  const e = env;
  env = undefined;
  if (e) await e.teardown();
});

interface Status {
  pid: number;
  running: number;
  started_ms: number;
}

async function status(e: TestEnv): Promise<Status | null> {
  const r = await e.run(["daemon", "status", "--json"]);
  return r.code === 0 ? (JSON.parse(r.stdout.join("")) as Status) : null;
}

async function boards(e: TestEnv): Promise<unknown[]> {
  const r = await e.run(["board", "list", "--all", "--json"]);
  expect(r.code, r.stderr.join("\n")).toBe(0);
  return JSON.parse(r.stdout.join("")) as unknown[];
}

/** The session a process is in: the fourth field after the command's name in /proc/<pid>/stat. */
function sessionOf(pid: number): number {
  const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
  return Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
}

/** The daemon a restart's output says it started, from its last line. */
function startedPid(out: string[]): number | null {
  const pid = /^daemon restarted \(pid (\d+)\)$/.exec(out.at(-1) ?? "")?.[1];
  if (pid === undefined) return null;
  started.add(Number(pid));
  return Number(pid);
}

/** Runs a restart and records the daemon it says it started. */
async function restart(e: TestEnv, force = false): Promise<{ code: number | null; out: string; err: string; pid: number | null }> {
  const r = await e.run(["daemon", "restart", ...(force ? ["--force"] : [])], 40_000);
  return { code: r.code, out: r.stdout.join("\n"), err: r.stderr.join("\n"), pid: startedPid(r.stdout) };
}

type Row = { seq: number; event: Record<string, unknown> };

/** One JSON line per row, as `board watch --json --no-follow` and `trace --json` print them. */
async function rows(e: TestEnv, args: string[]): Promise<Row[]> {
  const r = await e.run(args);
  expect(r.code, r.stderr.join("\n")).toBe(0);
  return r.stdout.filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Row);
}
/** The board's `[restart]` posts. */
async function restartPosts(e: TestEnv, board: string): Promise<Record<string, unknown>[]> {
  const events = (await rows(e, ["board", "watch", board, "--json", "--no-follow"])).map((r) => r.event);
  return events.filter((ev) => ev["type"] === "posted" && String(ev["body"]).startsWith("[restart]"));
}
/** How each run of a member settled, in order. */
async function settles(e: TestEnv, board: string, handle: string): Promise<string[]> {
  return (await rows(e, ["trace", board, handle, "--json"])).flatMap((r) => (r.event["type"] === "run_settled" ? [String(r.event["reason"])] : []));
}

describe("E: daemon daemon restart", () => {
  it("T1. is refused while the lead's run is active: exit 1 with the members' message, at once; the daemon keeps its pid and start, the run goes on and settles done, and nobody gets a [restart] post", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "shell", arguments: { command: slowCommand(e.gatesDir, "run") } }] }, { text: "done" });
    const first = await e.startDaemon();
    const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--title", "kept", "--", "run it"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    const board = created.stdout.join("").trim();
    await waitFor(() => gateExists(e.gatesDir, "started", "run"), 15_000, "the run's command to start");
    const before = (await status(e))!;
    expect(before).toMatchObject({ pid: first.pid, running: 1 });
    const listed = await boards(e);

    // The lead is in a run: refused at once, without waiting for it.
    const cli = e.spawn(["daemon", "restart"]);
    const deadline = Date.now() + 10_000;
    while (!cli.exited && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
    expect({ exited: cli.exited, code: cli.exitCode, out: cli.stdout, err: cli.stderr }).toEqual({ exited: true, code: 1, out: [], err: [REFUSED] });
    // Nothing changed: the same daemon, started when it was, the run still open.
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 1 });
    expect(isProcessAlive(first.pid)).toBe(true);

    releaseGate(e.gatesDir, "run");
    await waitFor(async () => (await settles(e, board, "lead")).length === 1, 15_000, "the lead's run to settle");
    expect(await settles(e, board, "lead")).toEqual(["done"]);
    expect(await restartPosts(e, board)).toEqual([]);
    expect(existsSync(join(e.stateDir, "restart.json"))).toBe(false);
    expect(readFileSync(join(e.stateDir, "daemon.log"), "utf8")).not.toContain("shutting down");
    expect((await boards(e)).length).toBe(listed.length);
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 0 });

    const stop = await e.run(["daemon", "stop"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await first.waitForExit(10_000);
  });

  it("a restart with nobody working stops the daemon and starts a new one, in a session of its own, writing to daemon.log, with the same boards", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    const first = await e.startDaemon();
    for (const title of ["kept", "also kept"]) {
      const created = await e.run(["board", "new", "--cwd", e.workDir, "--no-lead", "--title", title]);
      expect(created.code, created.stderr.join("\n")).toBe(0);
    }
    // What a restart keeps of each board.
    const kept = async (): Promise<unknown[]> =>
      (await boards(e)).map((b) => {
        const { id, title, cwd, project_root, created_ms, archived } = b as Record<string, unknown>;
        return { id, title, cwd, project_root, created_ms, archived };
      });
    const listed = await kept();
    expect(listed.map((b) => (b as { title: string }).title)).toEqual(["kept", "also kept"]);

    const done = await restart(e);
    expect(done.code, done.err).toBe(0);
    expect(done.out.split("\n")).toEqual([`daemon restarted (pid ${String(done.pid)})`]);
    const pid = done.pid!;
    expect(pid).not.toBe(first.pid);
    await first.waitForExit(5000);
    expect(isProcessAlive(first.pid)).toBe(false);
    expect(await status(e)).toMatchObject({ pid, running: 0 });
    expect(sessionOf(pid)).toBe(pid);
    const log = join(e.stateDir, "daemon.log");
    expect([readlinkSync(`/proc/${pid}/fd/0`), readlinkSync(`/proc/${pid}/fd/1`), readlinkSync(`/proc/${pid}/fd/2`)]).toEqual(["/dev/null", log, log]);
    const logged = readFileSync(log, "utf8");
    expect(logged).toContain(`"msg":"restart: 0 member(s) working; not waiting"`);
    expect(logged).toContain(`"msg":"shutting down: restart"`);
    expect(logged).toContain(`"msg":"daemon starting: pid ${pid},`);
    expect(logged).toMatch(/"msg":"restart note from [^"]+: it names 0 member\(s\); told nobody"/);
    expect(await kept()).toEqual(listed);

    const stop = await e.run(["daemon", "stop"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await waitFor(() => !isProcessAlive(pid), 10_000, "the restarted daemon to stop");
  });

  it("F. restarts with --force while a run is active, without waiting: the new daemon has swept the run's command before it answers, and the lead gets one [restart] post naming run 1 and its job, and runs once more", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "shell", arguments: { command: slowCommand(e.gatesDir, "run") } }] }, { text: "picked up again" });
    const first = await e.startDaemon();
    const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--", "run it"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    const board = created.stdout.join("").trim();
    await waitFor(() => gateExists(e.gatesDir, "started", "run"), 15_000, "the run's command to start");
    const leader = readGatePid(e.gatesDir, "run");
    expect((await status(e))?.running).toBe(1);

    const t0 = Date.now();
    const done = await restart(e, true);
    expect(done.code, done.err).toBe(0);
    // It did not wait for the run: no waiting line, and well within the drain's window.
    expect(done.out.split("\n")).toEqual([`daemon restarted (pid ${String(done.pid)})`]);
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(done.pid).not.toBe(first.pid);
    expect(isProcessAlive(leader)).toBe(false);
    await first.waitForExit(5000);

    // The new daemon told the lead what the restart cut, once, and the lead ran once more.
    await waitFor(async () => (await settles(e, board, "lead")).length === 2, 20_000, "the lead's run after the restart");
    expect(await settles(e, board, "lead")).toEqual(["interrupted", "done"]);
    const posts = await restartPosts(e, board);
    expect(posts.map((p) => ({ author: p["author"], thread: p["thread"], wake: p["wake"], body: p["body"] }))).toEqual([
      { author: "system", thread: 2, wake: ["lead"], body: "[restart] @lead: the daemon restarted while your run 1 was open: the run was cut, and your job j1 was stopped." },
    ]);
    // One wake has the post and the cut run's post, given again.
    const trace = (await rows(e, ["trace", board, "lead", "--json"])).map((r) => r.event);
    const second = trace.slice(trace.findIndex((ev) => ev["type"] === "run_started" && ev["run"] === 2));
    const wake = second.filter((ev) => ev["type"] === "context" && ev["kind"] === "wake").map((ev) => String(ev["text"]));
    expect(wake).toHaveLength(1);
    for (const part of [String(posts[0]!["body"]), "run it", "Your previous run was interrupted"]) expect(wake[0]).toContain(part);
    const logged = readFileSync(join(e.stateDir, "daemon.log"), "utf8");
    expect(logged).toContain(`"msg":"restart: 1 member(s) working; --force: not waiting"`);
    expect(logged).toContain(`told ${board} @lead"`);

    const stop = await e.run(["daemon", "stop", "--force"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await waitFor(() => !isProcessAlive(done.pid!), 10_000, "the restarted daemon to stop");
  });

  it("G. is still refused while a thread's run is active, unless --force; nothing changes", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueue({ toolCalls: [{ id: "c1", name: "shell", arguments: { command: slowCommand(e.gatesDir, "thread") } }] }, { text: "done" });
    const first = await e.startDaemon();
    const created = await e.run(["new", "run it"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    await waitFor(() => gateExists(e.gatesDir, "started", "thread"), 15_000, "the thread's command to start");
    expect(await status(e)).toMatchObject({ pid: first.pid, running: 1 });

    const refused = await restart(e);
    expect(refused).toEqual({ code: 1, out: "", err: "1 run(s) active; a restart interrupts them. Use --force to restart anyway (daemon daemon restart --force), or wait for them", pid: null });
    expect(await status(e)).toMatchObject({ pid: first.pid, running: 1 });
    expect(isProcessAlive(first.pid)).toBe(true);

    releaseGate(e.gatesDir, "thread");
    await waitFor(async () => (await status(e))?.running === 0, 15_000, "the thread's run to end");
    const stop = await e.run(["daemon", "stop"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await first.waitForExit(10_000);
  });

  it("reports a daemon that exits as it starts with the end of the log; with no daemon it starts none", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    const first = await e.startDaemon();
    // The running daemon opened its database at its start; the next one cannot, and stops there.
    const db = join(e.stateDir, "daemon.db");
    chmodSync(db, 0o000);
    const failed = await restart(e);
    chmodSync(db, 0o600);
    expect(failed.code).toBe(1);
    expect(failed.pid).toBeNull();
    await first.waitForExit(5000);
    const log = join(e.stateDir, "daemon.log");
    expect(failed.err).toMatch(new RegExp(`^the daemon exited 1 before it answered; the end of ${log}:\\n(  .*\\n)*  daemon daemon run: .+$`));
    expect(failed.err.split("\n").length).toBeLessThanOrEqual(9);
    expect(await status(e)).toBeNull();

    const none = await restart(e);
    expect(none.code).toBe(2);
    expect(none.err).toBe("no daemon running; start one with: daemon daemon run");
    expect(await status(e)).toBeNull();

    const usage = await e.run(["daemon", "restart", "now"]);
    expect(usage.code).toBe(2);
    expect(usage.stderr.join("\n")).toContain("unexpected argument now");
  });
});
