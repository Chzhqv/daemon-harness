/**
 * Part 9a, E: `daemon daemon restart` against a real daemon and the fake model. It is refused while
 * a run is active, unless --force. With no run it stops the daemon and starts a new one in the
 * background: a new pid in a session of its own, its output appended to daemon.log, the same boards.
 * A daemon that exits as it starts is reported with the last lines of the log.
 */
import { chmodSync, readFileSync, readlinkSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createEnv, gateExists, isProcessAlive, readGatePid, releaseGate, slowCommand, waitFor, type TestEnv } from "../../test/helpers/harness.js";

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

/** Runs a restart and records the daemon it says it started. */
async function restart(e: TestEnv, force = false): Promise<{ code: number | null; out: string; err: string; pid: number | null }> {
  const r = await e.run(["daemon", "restart", ...(force ? ["--force"] : [])], 40_000);
  const out = r.stdout.join("\n");
  const pid = /^daemon restarted \(pid (\d+)\)$/.exec(out)?.[1];
  if (pid !== undefined) started.add(Number(pid));
  return { code: r.code, out, err: r.stderr.join("\n"), pid: pid === undefined ? null : Number(pid) };
}

describe("E: daemon daemon restart", () => {
  it("is refused while a run is active; with no run it starts a new daemon in a session of its own, writing to daemon.log, with the same boards", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "shell", arguments: { command: slowCommand(e.gatesDir, "run") } }] }, { text: "done" });
    const first = await e.startDaemon();
    const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--title", "kept", "--", "run it"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    const second = await e.run(["board", "new", "--cwd", e.workDir, "--no-lead", "--title", "also kept"]);
    expect(second.code, second.stderr.join("\n")).toBe(0);
    await waitFor(() => gateExists(e.gatesDir, "started", "run"), 15_000, "the run's command to start");
    const before = await status(e);
    expect(before).toMatchObject({ pid: first.pid, running: 1 });

    // A run is active: refused, with the stop's rule and the reference's words; nothing changes.
    const refused = await restart(e);
    expect(refused).toEqual({ code: 1, out: "", err: "1 run(s) active; a restart interrupts them. Use --force to restart anyway (daemon daemon restart --force), or wait for them", pid: null });
    expect(await status(e)).toMatchObject({ pid: first.pid, running: 1 });

    // No run: the old daemon stops, a new one answers, in a session of its own, writing to the log.
    releaseGate(e.gatesDir, "run");
    await waitFor(async () => (await status(e))?.running === 0, 15_000, "the run to end");
    const listed = await boards(e);
    expect(listed.map((b) => (b as { title: string }).title)).toEqual(["kept", "also kept"]);
    const done = await restart(e);
    expect(done.code, done.err).toBe(0);
    expect(done.err).toBe("");
    const pid = done.pid!;
    expect(pid).not.toBe(first.pid);
    await first.waitForExit(5000);
    expect(isProcessAlive(first.pid)).toBe(false);
    expect(await status(e)).toMatchObject({ pid, running: 0 });
    expect(sessionOf(pid)).toBe(pid);
    const log = join(e.stateDir, "daemon.log");
    expect([readlinkSync(`/proc/${pid}/fd/0`), readlinkSync(`/proc/${pid}/fd/1`), readlinkSync(`/proc/${pid}/fd/2`)]).toEqual(["/dev/null", log, log]);
    const logged = readFileSync(log, "utf8");
    expect(logged).toContain(`"msg":"shutting down: restart"`);
    expect(logged).toContain(`"msg":"daemon starting: pid ${pid},`);
    expect(await boards(e)).toEqual(listed);

    const stop = await e.run(["daemon", "stop"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await waitFor(() => !isProcessAlive(pid), 10_000, "the restarted daemon to stop");
  });

  it("restarts with --force while a run is active: the new daemon has swept the run's command before it answers", { timeout: 90_000 }, async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "shell", arguments: { command: slowCommand(e.gatesDir, "run") } }] }, { text: "picked up again" });
    const first = await e.startDaemon();
    const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--", "run it"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    await waitFor(() => gateExists(e.gatesDir, "started", "run"), 15_000, "the run's command to start");
    const leader = readGatePid(e.gatesDir, "run");
    expect((await status(e))?.running).toBe(1);

    const done = await restart(e, true);
    expect(done.code, done.err).toBe(0);
    expect(done.pid).not.toBe(first.pid);
    expect(isProcessAlive(leader)).toBe(false);
    await first.waitForExit(5000);

    const stop = await e.run(["daemon", "stop", "--force"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await waitFor(() => !isProcessAlive(done.pid!), 10_000, "the restarted daemon to stop");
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
