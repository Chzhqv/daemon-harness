/**
 * Part 9e, T2 to T5: `daemon daemon upgrade` against a real daemon and the fake model, and against a
 * stub on the daemon's socket. While a member is in a run, the CLI waits for it, asking the daemon
 * only for its status; the daemon is not told anything meanwhile. Then it asks for a forced upgrade,
 * and the daemon starts again in place: the same pid, a new start. `--now` does not wait. The tests
 * pass `--always`, since the daemon they start runs this CLI's own build.
 */
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { statePaths } from "../paths.js";
import { buildString } from "../version.js";
import { CLI_PATH, createEnv, gateExists, isProcessAlive, readLog, releaseGate, slowCommand, waitFor, type TestEnv } from "../../test/helpers/harness.js";
import { daemonUpgrade, UPGRADE_WAIT_S } from "./commands.js";

/** What the CLI says when it waits for the members in a run. */
const WAITING = "1 member(s) working; upgrading once they settle (--now interrupts them)";
/** What it says when it is refused for a thread's run (`daemon new`). */
const THREAD_RUN_REFUSED = "1 run(s) active; an upgrade interrupts them. Use --now to upgrade anyway (daemon daemon upgrade --now), or wait for them";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

let env: TestEnv | undefined;
/** Daemons a CLI started: no harness tracks them, so each test's end stops them. */
const started = new Set<number>();
let stub: Server | undefined;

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
  stub?.close();
  stub = undefined;
  const e = env;
  env = undefined;
  if (e) await e.teardown();
});

interface Status {
  pid: number;
  started_ms: number;
  running: number;
  build: string;
}

async function status(e: TestEnv): Promise<Status | null> {
  const r = await e.run(["daemon", "status", "--json"]);
  return r.code === 0 ? (JSON.parse(r.stdout.join("")) as Status) : null;
}

type Row = { seq: number; event: Record<string, unknown> };

async function rows(e: TestEnv, args: string[]): Promise<Row[]> {
  const r = await e.run(args);
  expect(r.code, r.stderr.join("\n")).toBe(0);
  return r.stdout.filter((l) => l.trim() !== "").map((l) => JSON.parse(l) as Row);
}
async function restartPosts(e: TestEnv, board: string): Promise<Record<string, unknown>[]> {
  const events = (await rows(e, ["board", "watch", board, "--json", "--no-follow"])).map((r) => r.event);
  return events.filter((ev) => ev["type"] === "posted" && String(ev["body"]).startsWith("[restart]"));
}
async function settles(e: TestEnv, board: string, handle: string): Promise<string[]> {
  return (await rows(e, ["trace", board, handle, "--json"])).flatMap((r) => (r.event["type"] === "run_settled" ? [String(r.event["reason"])] : []));
}
/** What a board keeps across an upgrade (its head and counts move with the runs). */
async function kept(e: TestEnv): Promise<unknown[]> {
  const r = await e.run(["board", "list", "--all", "--json"]);
  expect(r.code, r.stderr.join("\n")).toBe(0);
  return (JSON.parse(r.stdout.join("")) as Record<string, unknown>[]).map(({ id, title, cwd, project_root, created_ms, archived }) => ({ id, title, cwd, project_root, created_ms, archived }));
}
const logged = (e: TestEnv): string[] =>
  readFileSync(join(e.stateDir, "daemon.log"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => (JSON.parse(l) as { msg: string }).msg);

/** A board whose lead runs one gated command (`gate`), then says `after`. */
async function heldBoard(e: TestEnv, gate: string, title: string): Promise<string> {
  const created = await e.run(["board", "new", "--cwd", e.workDir, "--driver", "daemon", "--title", title, "--", "run it"]);
  expect(created.code, created.stderr.join("\n")).toBe(0);
  await waitFor(() => gateExists(e.gatesDir, "started", gate), 15_000, `the command ${gate} to start`);
  return created.stdout.join("").trim();
}
const shellTurn = (e: TestEnv, gate: string) => ({ toolCalls: [{ id: `c-${gate}`, name: "shell", arguments: { command: slowCommand(e.gatesDir, gate) } }] });

interface StubCall {
  method: string;
  at: number;
  working?: number;
}

/**
 * A stub on the daemon's socket, of build 0.0.9+old: it answers `initialize`, `daemon.status` with
 * each of `working` members working in turn (then 0), and `daemon.shutdown` with {}, after which it
 * goes as a daemon does: its socket first, then each connection. It records each call.
 */
async function openStub(e: TestEnv, working: number[]): Promise<{ calls: StubCall[]; closedAt: () => number }> {
  mkdirSync(e.stateDir, { recursive: true, mode: 0o700 });
  const socket = join(e.stateDir, "daemon.sock");
  // A pid no process has: the stub's process is "gone" once the stub closes.
  const deadPid = spawnSync("true").pid;
  const calls: StubCall[] = [];
  let closedAt = 0;
  const conns = new Set<Socket>();
  const server = createServer((conn) => {
    conns.add(conn);
    let text = "";
    conn.on("data", (chunk: Buffer) => {
      text += chunk.toString("utf8");
      for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n")) {
        const req = JSON.parse(text.slice(0, i)) as { id: number; method: string };
        text = text.slice(i + 1);
        const call: StubCall = { method: req.method, at: performance.now() };
        calls.push(call);
        let result: unknown = {};
        if (req.method === "initialize") result = { protocol: 1, daemon: { version: "0.0.9", build: "0.0.9+old", pid: deadPid, started_ms: 1 } };
        if (req.method === "daemon.status") {
          call.working = working.shift() ?? 0;
          result = { uptime_ms: 1, started_ms: 1, build: "0.0.9+old", running: call.working, threads_loaded: 0, boards_loaded: 1, members_working: call.working, connections: 1 };
        }
        conn.write(`${JSON.stringify({ jsonrpc: "2.0", id: req.id, result })}\n`);
        if (req.method === "daemon.shutdown") {
          server.close();
          rmSync(socket, { force: true });
          closedAt = Date.now();
          for (const c of conns) c.end();
        }
      }
    });
    conn.on("error", () => undefined);
  });
  stub = server;
  await new Promise<void>((resolve) => server.listen(socket, resolve));
  return { calls, closedAt: () => closedAt };
}

describe("daemon daemon upgrade", { timeout: 90_000 }, () => {
  it("T2. waits in the CLI while the lead's run is held, and tells the daemon nothing: killed meanwhile, it leaves the daemon as it was, with the same pid and start, its run settling done, no note and no [restart] post, and runs starting again", async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", shellTurn(e, "run"), { text: "done" }, { text: "again" });
    const first = await e.startDaemon();
    const board = await heldBoard(e, "run", "kept");
    const before = (await status(e))!;
    expect(before).toMatchObject({ pid: first.pid, running: 1 });

    const cli = e.spawn(["daemon", "upgrade", "--always"]);
    await waitFor(() => cli.stdout.includes(WAITING) || cli.exited, 15_000, "the upgrade to say it waits");
    expect({ out: cli.stdout, err: cli.stderr, exited: cli.exited }).toEqual({ out: [WAITING], err: [], exited: false });
    // Past a look at the status: still waiting, and the daemon as it was.
    await sleep(2_500);
    expect(cli.exited).toBe(false);
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 1 });
    cli.sendSignal("SIGKILL");
    await cli.waitForExit(5_000);

    releaseGate(e.gatesDir, "run");
    await waitFor(async () => (await settles(e, board, "lead")).length === 1, 15_000, "the lead's run to settle");
    expect(await settles(e, board, "lead")).toEqual(["done"]);
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 0 });
    expect(existsSync(join(e.stateDir, "restart.json"))).toBe(false);
    expect(await restartPosts(e, board)).toEqual([]);
    expect(logged(e).filter((m) => m.startsWith("shutting down") || m.startsWith("upgrade:"))).toEqual([]);
    // Nothing was drained: a post that wakes the lead starts a run.
    const post = await e.run(["post", board, "--wake", "lead", "--", "once more"]);
    expect(post.code, post.stderr.join("\n")).toBe(0);
    await waitFor(async () => (await settles(e, board, "lead")).length === 2, 15_000, "the lead's next run");
    expect(await settles(e, board, "lead")).toEqual(["done", "done"]);
  });

  it("T3. waits for the lead's run to settle, then has the daemon start again in place: the same pid with a new start, the same boards, nobody told of a restart; with --now it does not wait: it cuts the run, and the lead gets one [restart] post naming run 1 and its job, the pid still the same", async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", shellTurn(e, "run"), { text: "done" }, shellTurn(e, "cut"), { text: "picked up again" });
    const first = await e.startDaemon();
    const board = await heldBoard(e, "run", "kept");
    const before = (await status(e))!;
    const boards = await kept(e);

    const cli = e.spawn(["daemon", "upgrade", "--always"]);
    await waitFor(() => cli.stdout.includes(WAITING) || cli.exited, 15_000, "the upgrade to say it waits");
    await sleep(2_500);
    expect({ out: cli.stdout, exited: cli.exited }).toEqual({ out: [WAITING], exited: false });
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 1 });
    releaseGate(e.gatesDir, "run");
    const exit = await cli.waitForExit(30_000);
    expect(exit.code, cli.stderr.join("\n")).toBe(0);
    expect(cli.stderr).toEqual([]);
    expect(cli.stdout).toEqual([WAITING, `upgrading daemon ${before.build} -> ${before.build}`, `daemon upgraded (pid ${first.pid}, build ${before.build})`]);
    const after = (await status(e))!;
    expect(after.pid).toBe(first.pid);
    expect(after.started_ms).toBeGreaterThan(before.started_ms);
    expect(first.exited).toBe(false);
    expect(await kept(e)).toEqual(boards);
    expect(await settles(e, board, "lead")).toEqual(["done"]);
    expect(await restartPosts(e, board)).toEqual([]);
    const msgs = logged(e);
    expect(msgs).toContain("upgrade: 0 member(s) working; not waiting");
    expect(msgs).toContain(`restart note from ${before.build}: it names 0 member(s); told nobody`);

    // --now, with a run open on another board: not waited for, cut, and told after the exec.
    const other = await heldBoard(e, "cut", "cut");
    const t0 = performance.now();
    const now = await e.run(["daemon", "upgrade", "--always", "--now"], 30_000);
    expect(now.code, now.stderr.join("\n")).toBe(0);
    expect(now.stdout).toEqual([`upgrading daemon ${before.build} -> ${before.build}`, `daemon upgraded (pid ${first.pid}, build ${before.build})`]);
    expect(performance.now() - t0).toBeLessThan(20_000);
    const third = (await status(e))!;
    expect(third.pid).toBe(first.pid);
    expect(third.started_ms).toBeGreaterThan(after.started_ms);
    await waitFor(async () => (await settles(e, other, "lead")).length === 2, 20_000, "the lead's run after the upgrade");
    expect(await settles(e, other, "lead")).toEqual(["interrupted", "done"]);
    const posts = await restartPosts(e, other);
    expect(posts.map((p) => ({ author: p["author"], thread: p["thread"], wake: p["wake"], body: p["body"] }))).toEqual([
      { author: "system", thread: 2, wake: ["lead"], body: "[restart] @lead: the daemon restarted while your run 1 was open: the run was cut, and your job j1 was stopped." },
    ]);
    expect(logged(e)).toContain("upgrade: 1 member(s) working; --now: not waiting");
    expect(await restartPosts(e, board)).toEqual([]);
  });

  it("T4. against a stub that answers 1, 1, then 0 members working: it asks only for the status, every 2 s, sends the upgrade only once none works, and starts a daemon itself once none has answered for 1.5 s", async () => {
    const e = (env = await createEnv());
    const { calls, closedAt } = await openStub(e, [1, 1, 0]);

    const r = await e.run(["daemon", "upgrade"], 40_000);
    const pid = Number(/^daemon started \(pid (\d+)\)$/.exec(r.stdout.at(-1) ?? "")?.[1] ?? 0);
    if (pid > 0) started.add(pid);
    expect(r.code, r.stderr.join("\n")).toBe(0);
    expect(r.stdout).toEqual([WAITING, `upgrading daemon 0.0.9+old -> ${(await status(e))?.build}`, `daemon started (pid ${pid})`]);
    // Only the status while members work, every 2 s, and the upgrade once none does.
    expect(calls.map((c) => c.method)).toEqual(["initialize", "daemon.status", "daemon.status", "daemon.status", "daemon.shutdown"]);
    expect(calls.map((c) => c.working)).toEqual([undefined, 1, 1, 0, undefined]);
    for (const [a, b] of [[1, 2], [2, 3]] as const) expect(calls[b]!.at - calls[a]!.at).toBeGreaterThanOrEqual(1_900);
    // A daemon of its own, started only after no daemon answered for 1.5 s.
    const now = (await status(e))!;
    expect(now.pid).toBe(pid);
    expect(now.started_ms - closedAt()).toBeGreaterThanOrEqual(1_500);
    expect(logged(e)).toContain(`daemon starting: pid ${pid}, build ${now.build}`);
  });

  it("status says when the daemon runs another build than the CLI's, on its build line only; --json is as it was", async () => {
    const e = (env = await createEnv());
    await openStub(e, [0, 0]);
    const ours = await e.run(["daemon", "status"]);
    expect(ours.code, ours.stderr.join("\n")).toBe(0);
    expect(ours.stdout.filter((l) => l.startsWith("build: "))).toEqual([`build: 0.0.9+old · differs from this CLI (${buildString()}); run \`daemon daemon upgrade\``]);
    expect(ours.stdout.filter((l) => l.includes("differs"))).toHaveLength(1);
    const json = await e.run(["daemon", "status", "--json"]);
    expect(JSON.parse(json.stdout.join(""))).toMatchObject({ build: "0.0.9+old", pid: expect.any(Number) });
    expect(json.stdout.join("")).not.toContain("differs");
  });

  it("is done at once when the daemon runs this build, unless --always; refused while a thread's run is active, unless --now; gives up after --wait seconds; and takes --wait only as a whole number", async () => {
    const e = (env = await createEnv());
    e.fake.enqueue(shellTurn(e, "thread"), { text: "done" });
    const first = await e.startDaemon();
    const before = (await status(e))!;
    const created = await e.run(["new", "run it"]);
    expect(created.code, created.stderr.join("\n")).toBe(0);
    await waitFor(() => gateExists(e.gatesDir, "started", "thread"), 15_000, "the thread's command to start");

    const same = await e.run(["daemon", "upgrade"]);
    expect({ code: same.code, out: same.stdout, err: same.stderr }).toEqual({ code: 0, out: [`daemon already runs this build (${before.build})`], err: [] });
    const refused = await e.run(["daemon", "upgrade", "--always"]);
    expect({ code: refused.code, out: refused.stdout, err: refused.stderr }).toEqual({
      code: 1,
      out: [],
      err: ["1 run(s) active; an upgrade interrupts them. Use --now to upgrade anyway (daemon daemon upgrade --now), or wait for them"],
    });
    releaseGate(e.gatesDir, "thread");
    await waitFor(async () => (await status(e))?.running === 0, 15_000, "the thread's run to end");

    e.fake.enqueueFor("You are @lead", shellTurn(e, "run"), { text: "done" });
    await heldBoard(e, "run", "held");
    const t0 = performance.now();
    const gaveUp = await e.run(["daemon", "upgrade", "--always", "--wait", "0"]);
    expect(performance.now() - t0).toBeLessThan(5_000);
    expect({ code: gaveUp.code, out: gaveUp.stdout, err: gaveUp.stderr }).toEqual({
      code: 1,
      out: [WAITING],
      err: ["1 member(s) still working after 0s; run `daemon daemon upgrade --now` to interrupt them"],
    });
    for (const bad of ["-1", "1.5", "soon"]) {
      const r = await e.run(["daemon", "upgrade", `--wait=${bad}`]);
      expect(r.code).toBe(2);
      expect(r.stderr.join("\n")).toContain(`--wait must be a non-negative integer, not ${bad}`);
    }
    // None of it touched the daemon.
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 1 });
    expect(logged(e).filter((m) => m.startsWith("shutting down") || m.startsWith("upgrade:"))).toEqual([]);
    releaseGate(e.gatesDir, "run");
  });

  it("T5. a stop during the upgrade's wait stops the daemon at once, since the daemon was not asked to wait; the upgrade then fails and starts nothing", async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", shellTurn(e, "run"), { text: "done" });
    const first = await e.startDaemon();
    await heldBoard(e, "run", "kept");
    const cli = e.spawn(["daemon", "upgrade", "--always"]);
    await waitFor(() => cli.stdout.includes(WAITING) || cli.exited, 15_000, "the upgrade to say it waits");
    expect({ out: cli.stdout, exited: cli.exited }).toEqual({ out: [WAITING], exited: false });

    const t0 = performance.now();
    const stop = await e.run(["daemon", "stop", "--force"]);
    expect(stop.code, stop.stderr.join("\n")).toBe(0);
    await first.waitForExit(5_000);
    expect(performance.now() - t0).toBeLessThan(2_000);
    expect(stop.stdout).toEqual(["daemon stopped"]);

    const exit = await cli.waitForExit(10_000);
    expect(exit.code).toBe(1);
    expect(cli.stdout).toEqual([WAITING]);
    expect(cli.stderr).toHaveLength(1);
    // Nothing comes back: past the grace a daemon would be started after.
    await sleep(2_500);
    expect(await status(e)).toBeNull();
  });

  it("T-G3a. its wait for the daemon it starts is on the monotonic clock: with the wall clock moved ahead by the 15 s of that wait once it has begun, it still waits, and the daemon, which answers after about 1 s, is reported started", async () => {
    const e = (env = await createEnv());
    await openStub(e, [0]);
    const marker = join(e.home, "daemon-pid");
    // The daemon it starts: its first second is a sleep, then the built CLI's `daemon run`, with only
    // PATH and the scratch HOME. It writes its pid first (the exec keeps it), so the test can stop it.
    const command = {
      program: "/usr/bin/env",
      args: ["-i", `PATH=${process.env["PATH"] ?? "/usr/bin:/bin"}`, `HOME=${e.home}`, "/bin/sh", "-c", `echo $$ > '${marker}'; sleep 1; exec '${process.execPath}' '${CLI_PATH}' "$@"`, "sh"],
    };
    const out: string[] = [];
    const err: string[] = [];
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    try {
      const upgrading = daemonUpgrade(
        { paths: statePaths(e.home), now: false, waitS: UPGRADE_WAIT_S, always: false, command },
        { out: (line) => out.push(line), err: (line) => err.push(line) },
      );
      await waitFor(() => existsSync(marker), 20_000, "the daemon's command to start");
      // The CLI's wait for it has begun (its deadline is set as the command is spawned): the wall clock jumps 15 s ahead.
      moved = vi.spyOn(Date, "now").mockImplementation(() => wall() + 15_000);
      const code = await upgrading;
      moved.mockRestore();
      moved = undefined;
      const pid = Number(readFileSync(marker, "utf8").trim());
      expect({ code, out, err }).toEqual({ code: 0, out: [`upgrading daemon 0.0.9+old -> ${buildString()}`, `daemon started (pid ${pid})`], err: [] });
      expect(await status(e)).toMatchObject({ pid });
    } finally {
      moved?.mockRestore();
      // The test stops the daemon it started, by its pid, on either code.
      if (existsSync(marker)) {
        const pid = Number(readFileSync(marker, "utf8").trim());
        if (pid > 1) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // gone
          }
          await waitFor(() => !isProcessAlive(pid), 10_000, `daemon ${pid} to be gone`);
        }
      }
    }
  });

  it("T-FB1. a thread's run (daemon new) that starts while it waits for the lead's run makes it refuse once the lead's run has settled, as one active before the wait does: exit 1, the daemon as it was, and the thread's run, read as t1, settles done once its gate opens", async () => {
    const e = (env = await createEnv());
    e.fake.enqueueFor("You are @lead", shellTurn(e, "run"), { text: "done" });
    const first = await e.startDaemon();
    const board = await heldBoard(e, "run", "kept");
    const before = (await status(e))!;

    const cli = e.spawn(["daemon", "upgrade", "--always"]);
    await waitFor(() => cli.stdout.includes(WAITING) || cli.exited, 15_000, "the upgrade to say it waits");
    expect({ out: cli.stdout, err: cli.stderr, exited: cli.exited }).toEqual({ out: [WAITING], err: [], exited: false });
    // While it waits, a thread's run starts and is held in a gated command.
    e.fake.enqueue(shellTurn(e, "thread"), { text: "thread done" });
    const created = await e.run(["new", "--cwd", e.workDir, "--", "thread work"]);
    expect({ code: created.code, out: created.stdout, err: created.stderr }).toEqual({ code: 0, out: ["t1"], err: [] });
    await waitFor(() => gateExists(e.gatesDir, "started", "thread"), 15_000, "the thread's command to start");
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 2, members_working: 1 });

    releaseGate(e.gatesDir, "run");
    const exit = await cli.waitForExit(30_000);
    expect({ code: exit.code, out: cli.stdout, err: cli.stderr }).toEqual({ code: 1, out: [WAITING], err: [THREAD_RUN_REFUSED] });
    expect(await settles(e, board, "lead")).toEqual(["done"]);
    expect(await status(e)).toMatchObject({ pid: first.pid, started_ms: before.started_ms, running: 1, members_working: 0 });
    expect(first.exited).toBe(false);
    expect(logged(e).filter((m) => m.startsWith("shutting down") || m.startsWith("upgrade:"))).toEqual([]);
    expect(existsSync(join(e.stateDir, "restart.json"))).toBe(false);

    // The thread's run goes on and settles done once its gate opens, read through the daemon under the id `daemon new` printed.
    releaseGate(e.gatesDir, "thread");
    const followed = await e.run(["monitor", "t1", "--json"], 30_000);
    expect(followed.code, followed.stderr.join("\n")).toBe(0);
    const events = followed.stdout.filter((l) => l.trim() !== "").map((l) => (JSON.parse(l) as { event: Record<string, unknown> }).event);
    expect(events.filter((ev) => ev["type"] === "run_settled").map((ev) => ({ run: ev["run"], reason: ev["reason"] }))).toEqual([{ run: 1, reason: "done" }]);
  });

  it("T-FB2. with --now it cuts a thread's run, and the daemon's log counts it as the drain starts and names it, t1, as cut; the thread's own log records the run's end", async () => {
    const e = (env = await createEnv());
    e.fake.enqueue(shellTurn(e, "thread"), { text: "thread done" });
    const first = await e.startDaemon();
    const before = (await status(e))!;
    const created = await e.run(["new", "--cwd", e.workDir, "--", "thread work"]);
    expect({ code: created.code, out: created.stdout, err: created.stderr }).toEqual({ code: 0, out: ["t1"], err: [] });
    await waitFor(() => gateExists(e.gatesDir, "started", "thread"), 15_000, "the thread's command to start");
    expect(await status(e)).toMatchObject({ pid: first.pid, running: 1, members_working: 0 });

    const now = await e.run(["daemon", "upgrade", "--always", "--now"], 30_000);
    expect({ code: now.code, out: now.stdout, err: now.stderr }).toEqual({
      code: 0,
      out: [`upgrading daemon ${before.build} -> ${before.build}`, `daemon upgraded (pid ${first.pid}, build ${before.build})`],
      err: [],
    });
    const msgs = logged(e);
    expect(msgs.filter((m) => m.startsWith("upgrade: the drain took"))).toEqual([expect.stringMatching(/^upgrade: the drain took \d+\.\d s; it cuts thread t1's run$/)]);
    expect(msgs.filter((m) => m.startsWith("upgrade: ") && m.includes("working"))).toEqual(["upgrade: 0 member(s) working, 1 thread run(s) active; not waiting"]);
    expect(msgs).toContain(`restart note from ${before.build}: it names 0 member(s); told nobody`);

    // The thread's own log, threads/t1/events.jsonl under the scratch home, read from the file: the run
    // started once and settled interrupted, before the exec, so the next start's recovery had nothing to do.
    const settled = readLog(e.home, "t1").lines.filter((l) => l.event.type === "run_settled").map((l) => ({ run: l.event["run"], reason: l.event["reason"] }));
    expect(settled).toEqual([{ run: 1, reason: "interrupted" }]);
    expect(msgs).toContain("recovery: thread 1: nothing to do");
    // The same through the daemon after the upgrade: `daemon thread <id> show` (the id before the verb).
    const show = await e.run(["thread", "t1", "show", "--json"]);
    expect(show.code, show.stderr.join("\n")).toBe(0);
    expect(JSON.parse(show.stdout.join(""))).toMatchObject({ thread: { id: 1, status: { state: "interrupted" } } });
  });
});
