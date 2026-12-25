/**
 * The daemon as a real process: lock, start order, serving, shutdown and surviving. Every daemon here
 * is `runDaemon` from the built dist/, in its own process, with only PATH and HOME in its environment.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { processStartTime } from "../agent/tools/shell.js";
import { BoardStore } from "../board/store.js";
import { statePaths, type StatePaths } from "../paths.js";
import { nativeToolCall } from "../proto/events.js";
import { code } from "../proto/rpc.js";
import { RpcError } from "../rpc/error.js";
import { RpcClient } from "../rpc/client.js";
import { connectUnix } from "../rpc/unix.js";
import { INHIBIT_ARGV, fakeInhibit, groupOf, inhibitStarts } from "../../test/helpers/fake-inhibit.js";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";

const ROOT = fileURLToPath(new URL("../../", import.meta.url));
const MAIN_URL = pathToFileURL(join(ROOT, "dist", "daemon", "main.js")).href;
const RPC_DIST = (name: string): string => pathToFileURL(join(ROOT, "dist", "rpc", name)).href;
const PATH = process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin";
const WAIT_MS = 20_000;

const DEFAULT_SCRIPT = `import { runDaemon } from ${JSON.stringify(MAIN_URL)};\nprocess.exit(await runDaemon());\n`;

// ------------------------------------------------------------------ small helpers

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor<T>(
  what: string,
  fn: () => T | false | null | undefined | Promise<T | false | null | undefined>,
  ms = WAIT_MS,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await fn();
    if (value !== false && value !== null && value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(10);
  }
}

function alive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    const state = stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3);
    return state !== "Z" && state !== "X";
  } catch {
    return false;
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  for (const target of [-pid, pid]) {
    try {
      process.kill(target, sig);
    } catch {
      // gone, or not a group leader
    }
  }
}

// ------------------------------------------------------------------ environment

interface Env {
  home: string;
  paths: StatePaths;
  work: string;
  gates: string;
  fake: FakeModel;
}

interface Daemon {
  proc: ChildProcess;
  pid: number;
  stdout: string;
  stderr: string;
  exitInfo: { code: number | null; signal: NodeJS.Signals | null } | null;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const envs: Env[] = [];
const daemons: Daemon[] = [];
const clients: RpcClient[] = [];
const extraPids: number[] = [];

async function makeEnv(): Promise<Env> {
  const home = await mkdtemp("/tmp/daemon-d-");
  const fake = await startFakeModel();
  const work = join(home, "work");
  const gates = join(home, "g");
  mkdirSync(work, { recursive: true });
  mkdirSync(gates, { recursive: true });
  mkdirSync(join(home, ".daemon"), { recursive: true });
  writeFileSync(
    join(home, ".daemon", "config.toml"),
    `default_model = "fake/scripted"\n\n[providers.fake]\nurl = ${JSON.stringify(fake.url)}\n`,
  );
  const env: Env = { home, paths: statePaths(home), work, gates, fake };
  envs.push(env);
  return env;
}

function startDaemon(
  env: Env,
  options: { script?: string; stdout?: "collect" | "pipe-only"; path?: string } = {},
): Daemon {
  const proc = spawn(process.execPath, ["--input-type=module", "-e", options.script ?? DEFAULT_SCRIPT], {
    detached: true,
    cwd: env.home,
    env: { PATH: options.path ?? PATH, HOME: env.home },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const daemon = {
    proc,
    pid: proc.pid ?? 0,
    stdout: "",
    stderr: "",
    exitInfo: null,
  } as Daemon;
  if (options.stdout !== "pipe-only") {
    proc.stdout?.on("data", (c: Buffer) => (daemon.stdout += c.toString("utf8")));
  }
  proc.stderr?.on("data", (c: Buffer) => (daemon.stderr += c.toString("utf8")));
  proc.stdout?.on("error", () => {});
  proc.stderr?.on("error", () => {});
  daemon.exited = new Promise((resolve) => {
    proc.once("exit", (exitCode, sig) => {
      daemon.exitInfo = { code: exitCode, signal: sig };
      resolve(daemon.exitInfo);
    });
    proc.once("error", () => {
      daemon.exitInfo = { code: null, signal: null };
      resolve(daemon.exitInfo);
    });
  });
  daemons.push(daemon);
  return daemon;
}

const CLIENT_INFO = { name: "main-test", version: "0" };

async function openClient(env: Env, notes?: Array<{ method: string; params: unknown }>): Promise<RpcClient> {
  const socket = await connectUnix(env.paths.socket);
  const client = new RpcClient(socket, (method, params) => notes?.push({ method, params }));
  clients.push(client);
  await client.call("initialize", { protocol: 1, client: CLIENT_INFO });
  return client;
}

function logTail(env: Env): string {
  try {
    return readFileSync(env.paths.log, "utf8").split("\n").slice(-15).join("\n");
  } catch {
    return "(no daemon.log)";
  }
}

/** Connects and initializes, retrying until the daemon is serving. */
async function waitReady(env: Env, daemon: Daemon, notes?: Array<{ method: string; params: unknown }>): Promise<RpcClient> {
  const deadline = Date.now() + WAIT_MS;
  for (;;) {
    if (daemon.exitInfo !== null) {
      throw new Error(
        `daemon exited ${JSON.stringify(daemon.exitInfo)}: stdout=${daemon.stdout} stderr=${daemon.stderr}\n${logTail(env)}`,
      );
    }
    try {
      return await openClient(env, notes);
    } catch (err) {
      if (Date.now() > deadline) throw new Error(`daemon never served: ${String(err)}\n${logTail(env)}`);
      await sleep(10);
    }
  }
}

function modeOf(path: string): number {
  return statSync(path).mode & 0o777;
}

// ------------------------------------------------------------------ gated shell

const gatedCommand = (g: string, prefix = ""): string =>
  `${prefix}echo $$ > ${g}/pid; touch ${g}/started; until [ -e ${g}/go ] || [ ! -d ${g} ]; do sleep 0.02; done`;

function scriptGatedRun(env: Env, prefix = ""): void {
  env.fake.enqueue(
    { toolCalls: [{ id: "c1", name: "shell", arguments: { command: gatedCommand(env.gates, prefix) } }] },
    { text: "all done" },
  );
}

const started = (env: Env): boolean => existsSync(join(env.gates, "started"));
const release = (env: Env): void => writeFileSync(join(env.gates, "go"), "");
const gatePid = (env: Env): number => Number(readFileSync(join(env.gates, "pid"), "utf8").trim());

// ------------------------------------------------------------------ logs on disk

interface Stored {
  seq: number;
  event: { type: string; [key: string]: unknown };
}

function readEvents(env: Env, thread: number): Stored[] {
  const file = join(env.paths.threadsDir, `t${thread}`, "events.jsonl");
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as Stored);
}

function writeThread(env: Env, id: number, lines: string[]): void {
  const dir = join(env.paths.threadsDir, `t${id}`);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "meta.json"),
    `${JSON.stringify({ id, cwd: env.work, project_root: env.work, model: "fake/scripted", created_ms: 1 })}\n`,
  );
  writeFileSync(join(dir, "events.jsonl"), lines.length === 0 ? "" : `${lines.join("\n")}\n`);
}

const usage = { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 0 };

function envelopes(thread: number, events: unknown[]): string[] {
  return events.map((event, i) => JSON.stringify({ thread, seq: i + 1, at_ms: 1000 + i, event }));
}

const userMessage = {
  type: "user_message",
  from: { kind: "user" },
  delivery: "auto",
  hops: 0,
  content: [{ type: "text", text: "go" }],
};

const FINISHED_RUN = [
  { type: "status", status: { state: "running", run: 1, since: 1 } },
  userMessage,
  { type: "run_started", run: 1, cause: { kind: "user" } },
  {
    type: "assistant_message",
    run: 1,
    model: "m",
    content: [{ type: "text", text: "hi" }],
    usage,
    stop: "end_turn",
  },
  { type: "run_settled", run: 1, reason: "done" },
  { type: "status", status: { state: "idle" } },
];

// ------------------------------------------------------------------ lifecycle

afterEach(async () => {
  for (const client of clients.splice(0)) {
    try {
      client.close();
    } catch {
      // already gone
    }
  }
  for (const daemon of daemons.splice(0)) {
    if (daemon.pid > 0) signal(daemon.pid, "SIGKILL");
  }
  for (const pid of extraPids.splice(0)) signal(pid, "SIGKILL");
  for (const env of envs.splice(0)) {
    try {
      release(env); // lets any gated command end by itself
    } catch {
      // the directory is gone already
    }
    try {
      signal(gatePid(env), "SIGKILL");
    } catch {
      // never started
    }
    await env.fake.close().catch(() => undefined);
    await rm(env.home, { recursive: true, force: true }).catch(() => undefined);
  }
});

afterAll(() => {
  for (const daemon of daemons.splice(0)) if (daemon.pid > 0) signal(daemon.pid, "SIGKILL");
});

// ------------------------------------------------------------------ tests

describe("runDaemon in a real process", { timeout: 90_000 }, () => {
  it("starts: state dir 0700, socket 0600, status answers, daemon.log exists, pid matches", async () => {
    const env = await makeEnv();
    const daemon = startDaemon(env);
    const notes: Array<{ method: string; params: unknown }> = [];
    const client = await waitReady(env, daemon, notes);

    expect(modeOf(env.paths.stateDir)).toBe(0o700);
    expect(modeOf(env.paths.socket)).toBe(0o600);
    expect(existsSync(env.paths.log)).toBe(true);
    for (const line of readFileSync(env.paths.log, "utf8").split("\n").filter((l) => l.length > 0)) {
      const parsed = JSON.parse(line) as { at: unknown; msg: unknown };
      expect(typeof parsed.at).toBe("string");
      expect(typeof parsed.msg).toBe("string");
    }

    const init = await client.call("initialize", { protocol: 1, client: CLIENT_INFO });
    expect(init.daemon.pid).toBe(daemon.pid);
    expect(init.daemon.build).toMatch(/^0\.1\.0(\+[0-9a-f]{7}(\.dirty-[0-9a-f]{8})?)?$/);
    const status = await client.call("daemon.status", {});
    expect(status.connections).toBe(1);
    expect(status.threads_loaded).toBe(0);

    expect(daemon.stdout).toBe("");
    expect(daemon.stderr).toBe("");
  });

  it("chmods a state dir that already existed with a looser mode", async () => {
    const env = await makeEnv();
    mkdirSync(env.paths.stateDir, { recursive: true, mode: 0o755 });
    const daemon = startDaemon(env);
    await waitReady(env, daemon);
    expect(modeOf(env.paths.stateDir)).toBe(0o700);
  });

  it("counts connections exactly, down once when each closes", async () => {
    const env = await makeEnv();
    const daemon = startDaemon(env);
    const a = await waitReady(env, daemon);
    const b = await openClient(env);
    const c = await openClient(env);
    expect((await a.call("daemon.status", {})).connections).toBe(3);
    b.close();
    c.close();
    await waitFor("two connections to be counted down", async () => {
      return (await a.call("daemon.status", {})).connections === 1;
    });
    await sleep(50);
    expect((await a.call("daemon.status", {})).connections).toBe(1);
  });

  it("five daemons at once: exactly one survives, four print 'daemon already running' and exit 0", async () => {
    const env = await makeEnv();
    const five = Array.from({ length: 5 }, () => startDaemon(env));
    await waitFor("four daemons to exit", () => five.filter((d) => d.exitInfo !== null).length >= 4);
    const losers = five.filter((d) => d.exitInfo !== null);
    const winners = five.filter((d) => d.exitInfo === null);
    expect(winners).toHaveLength(1);
    expect(losers).toHaveLength(4);
    for (const loser of losers) {
      expect(loser.exitInfo).toEqual({ code: 0, signal: null });
      expect(loser.stdout).toBe("daemon already running\n");
    }
    const winner = winners[0] as Daemon;
    const client = await waitReady(env, winner);
    expect((await client.call("initialize", { protocol: 1, client: CLIENT_INFO })).daemon.pid).toBe(winner.pid);
    expect(alive(winner.pid)).toBe(true);
    // One writer: the log has one start line.
    const starts = readFileSync(env.paths.log, "utf8").split("\n").filter((l) => l.includes("daemon starting"));
    expect(starts).toHaveLength(1);
  });

  it("restarts at once after SIGKILL: the stale socket and lock do not block it", async () => {
    const env = await makeEnv();
    const first = startDaemon(env);
    await waitReady(env, first);
    first.proc.kill("SIGKILL");
    await first.exited;
    expect(existsSync(env.paths.socket)).toBe(true); // stale

    const second = startDaemon(env);
    const client = await waitReady(env, second);
    expect((await client.call("initialize", { protocol: 1, client: CLIENT_INFO })).daemon.pid).toBe(second.pid);
    expect(second.stdout).toBe("");
  });

  it("SIGTERM during a gated shell call: exit 0, the run is interrupted on disk, nothing left behind", async () => {
    const env = await makeEnv();
    scriptGatedRun(env);
    const first = startDaemon(env);
    const client = await waitReady(env, first);
    const created = await client.call("thread.create", { cwd: env.work, text: "run it" });
    const id = created.thread.id;
    await waitFor("the gated command to start", () => started(env));
    const shellPid = gatePid(env);
    expect(alive(shellPid)).toBe(true);

    first.proc.kill("SIGTERM");
    expect(await first.exited).toEqual({ code: 0, signal: null });

    const events = readEvents(env, id);
    const types = events.map((e) => e.event.type);
    const result = events.find((e) => e.event.type === "tool_result");
    expect(result?.event["is_error"]).toBe(true);
    const settledAt = types.lastIndexOf("run_settled");
    expect(settledAt).toBeGreaterThan(types.indexOf("tool_result"));
    expect(events[settledAt]?.event["reason"]).toBe("interrupted");
    expect(events.at(-1)?.event).toMatchObject({ type: "status", status: { state: "interrupted" } });
    expect(types.filter((t) => t === "run_settled")).toHaveLength(1);

    expect(await waitFor("the shell to be gone", () => !alive(shellPid))).toBe(true);
    expect(existsSync(env.paths.socket)).toBe(false);
    expect(first.stdout).toBe("");
    expect(first.stderr).toBe("");
    expect(env.fake.requests).toHaveLength(1);

    // A later daemon finds nothing to repair.
    const before = events.length;
    const second = startDaemon(env);
    const again = await waitReady(env, second);
    const got = await again.call("thread.get", { thread: id });
    expect(got.thread.status).toEqual({ state: "interrupted" });
    expect(readEvents(env, id)).toHaveLength(before);
  });

  it("daemon.shutdown over RPC: {} reply, a daemon.shutting_down notification, then exit 0", async () => {
    const env = await makeEnv();
    const daemon = startDaemon(env);
    const notes: Array<{ method: string; params: unknown }> = [];
    const client = await waitReady(env, daemon, notes);
    const reply = await client.call("daemon.shutdown", { force: false, reason: "test" });
    expect(reply).toEqual({});
    await waitFor("daemon.shutting_down", () => notes.some((n) => n.method === "daemon.shutting_down"));
    expect(notes.find((n) => n.method === "daemon.shutting_down")?.params).toEqual({ reason: "test" });
    expect(await daemon.exited).toEqual({ code: 0, signal: null });
    expect(existsSync(env.paths.socket)).toBe(false);
    await waitFor("the client to see the close", () => client.isClosed);
  });

  it("an upgrade that is not forced waits for the member in a run: the daemon serves meanwhile, a SIGTERM waits for the drain, and it stops once the run has settled done, with a note that names nobody, and reports that it must start again in place", async () => {
    const env = await makeEnv();
    scriptGatedRun(env);
    const daemon = startDaemon(env);
    const client = await waitReady(env, daemon);
    const created = await client.call("board.create", { cwd: env.work, lead: true, text: "run it" });
    await waitFor("the gated command to start", () => started(env));
    expect((await client.call("daemon.status", {})).members_working).toBe(1);

    expect(await client.call("daemon.shutdown", { force: false, reason: "upgrade" })).toEqual({});
    daemon.proc.kill("SIGTERM");
    await sleep(1_200);
    // Still up, and serving as before: a new connection, the status, a new board.
    expect(daemon.exitInfo).toBeNull();
    const other = await openClient(env);
    expect((await other.call("daemon.status", {})).members_working).toBe(1);
    const second = await other.call("board.create", { cwd: env.work, lead: false, title: "made while it drains" });
    expect(second.board.title).toBe("made while it drains");

    release(env);
    // The script only exits with what runDaemon resolved: REEXEC, as `daemon daemon run` would exec.
    expect(await daemon.exited).toEqual({ code: 75, signal: null });
    const log = readFileSync(env.paths.log, "utf8");
    expect(log).toContain(`"msg":"upgrade: 1 member(s) working; waiting up to 300 s for their runs to end, starting no new run"`);
    expect(log).toMatch(/"msg":"upgrade: the drain took \d+\.\d s; it cuts nothing"/);
    expect(log).toContain(`"msg":"shutting down: upgrade"`);
    const msgs = log.split("\n").filter((l) => l !== "").map((l) => (JSON.parse(l) as { msg: string }).msg);
    expect(msgs.slice(-2)).toEqual(["stopped", `upgrade: starting the daemon again in place, as pid ${daemon.pid}`]);
    expect(JSON.parse(readFileSync(join(env.paths.stateDir, "restart.json"), "utf8"))).toEqual({ from: expect.stringMatching(/^0\.1\.0/), members: [] });
    // The run ended by itself before the daemon stopped: done, its cursor moved.
    const store = BoardStore.open(env.paths.db);
    try {
      const settled = store.traceEnvelopes(created.board.id, "lead").flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
      expect(settled).toEqual(["done"]);
    } finally {
      store.close();
    }
  });

  it("a restart does not wait, even when not forced: it cuts the member in a run at once, names it in the note, and stops with 0, starting nothing in place", async () => {
    const env = await makeEnv();
    scriptGatedRun(env);
    const daemon = startDaemon(env);
    const client = await waitReady(env, daemon);
    const created = await client.call("board.create", { cwd: env.work, lead: true, text: "run it" });
    await waitFor("the gated command to start", () => started(env));

    expect(await client.call("daemon.shutdown", { force: false, reason: "restart" })).toEqual({});
    const exit = await Promise.race([daemon.exited, sleep(8_000).then(() => "still running after 8 s")]);
    expect(exit).toEqual({ code: 0, signal: null });
    const log = readFileSync(env.paths.log, "utf8");
    expect(log).toContain(`"msg":"restart: 1 member(s) working; not waiting"`);
    expect(log).toMatch(/"msg":"restart: the drain took 0\.\d s; it cuts \S+ @lead run 1 jobs j\d+"/);
    expect(log).not.toContain("starting the daemon again in place");
    const note = JSON.parse(readFileSync(join(env.paths.stateDir, "restart.json"), "utf8")) as { members: unknown[] };
    expect(note.members).toEqual([{ board: created.board.id, handle: "lead", run: 1, jobs: [expect.any(Number)] }]);
  });

  it("runs `[notify] command` with a board's notice, and leaves no command of one running when it stops", async () => {
    const env = await makeEnv();
    const noted = join(env.home, "noted");
    const pidFile = join(env.home, "notify-pid");
    // The command writes the notice and then stays: only the daemon's stop ends it.
    const command = `echo $$ > '${pidFile}'; echo "$DAEMON_NOTICE_KIND $DAEMON_NOTICE_BOARD $DAEMON_NOTICE_FROM" >> '${noted}'; cat >> '${noted}'; sleep 600`;
    appendFileSync(env.paths.configFile, `\n[notify]\ndesktop = false\ncommand = ${JSON.stringify(command)}\n`);
    env.fake.enqueue(
      { toolCalls: [{ id: "c1", name: "board_post", arguments: { thread: "general", body: "Merge it?", wake: ["human"] } }] },
      { text: "all done" },
    );
    const daemon = startDaemon(env);
    const client = await waitReady(env, daemon);
    const created = await client.call("board.create", { cwd: env.work, lead: true, text: "run it" });
    const text = await waitFor("the command to write the notice", () => {
      const now = existsSync(noted) ? readFileSync(noted, "utf8") : "";
      return now.endsWith("}\n") && now;
    });
    const [vars, json] = text.split("\n");
    expect(vars).toBe(`post b${created.board.id} lead`);
    expect(JSON.parse(json ?? "")).toMatchObject({ kind: "post", from: "lead", text: "Merge it?", body: "Merge it?" });
    const pid = Number(readFileSync(pidFile, "utf8"));
    extraPids.push(pid);
    expect(alive(pid)).toBe(true);

    expect(await client.call("daemon.shutdown", { force: false, reason: "test" })).toEqual({});
    expect(await daemon.exited).toEqual({ code: 0, signal: null });
    await waitFor("the command to be gone", () => !alive(pid));
    expect(readFileSync(env.paths.log, "utf8")).not.toContain("notify:");
  });

  it("refuses thread.create during shutdown with -32005 (or has closed the connection)", async () => {
    const env = await makeEnv();
    // The command ignores SIGTERM, so the run takes about 2 s to be killed and shutdown stays open.
    scriptGatedRun(env, "trap '' TERM; ");
    const daemon = startDaemon(env);
    const notes: Array<{ method: string; params: unknown }> = [];
    const client = await waitReady(env, daemon, notes);
    await client.call("thread.create", { cwd: env.work, text: "hold" });
    await waitFor("the gated command to start", () => started(env));

    await client.call("daemon.shutdown", { force: false });
    await waitFor("daemon.shutting_down", () => notes.some((n) => n.method === "daemon.shutting_down"));
    const outcome = await client.call("thread.create", { cwd: env.work, text: "late" }).then(
      () => "accepted" as const,
      (err: unknown) => err,
    );
    expect(outcome).not.toBe("accepted");
    if (outcome instanceof RpcError && outcome.code !== code.INTERNAL) {
      expect(outcome.code).toBe(code.SHUTTING_DOWN);
    } else {
      expect(client.isClosed || (outcome instanceof RpcError && outcome.message === "connection closed")).toBe(true);
    }
    expect(await daemon.exited).toEqual({ code: 0, signal: null });
  });

  it("ignores SIGHUP", async () => {
    const env = await makeEnv();
    const daemon = startDaemon(env);
    const client = await waitReady(env, daemon);
    process.kill(daemon.pid, "SIGHUP");
    process.kill(daemon.pid, "SIGHUP");
    expect((await client.call("daemon.status", {})).connections).toBe(1);
    expect(daemon.exitInfo).toBeNull();
    expect(alive(daemon.pid)).toBe(true);
    const fresh = await openClient(env);
    expect((await fresh.call("daemon.status", {})).connections).toBe(2);
  });

  it("survives a broken stdout and stderr and still does work", async () => {
    const env = await makeEnv();
    // Something in the process keeps writing to both streams: a closed pipe must not kill the daemon.
    const script =
      `import { runDaemon } from ${JSON.stringify(MAIN_URL)};\n` +
      `const t = setInterval(() => { process.stdout.write("noise\\n"); process.stderr.write("noise\\n"); }, 10);\n` +
      `t.unref();\n` +
      `process.exit(await runDaemon());\n`;
    const daemon = startDaemon(env, { script, stdout: "pipe-only" });
    daemon.proc.stdout?.destroy();
    daemon.proc.stderr?.destroy();
    const client = await waitReady(env, daemon);

    env.fake.enqueue({ text: "worked" });
    const created = await client.call("thread.create", { cwd: env.work, text: "do some work" });
    await waitFor("the run to settle", async () => {
      const got = await client.call("thread.get", { thread: created.thread.id });
      return got.thread.status.state === "idle";
    });
    // Let the noise run for a moment after the work, then check it is still there.
    const deadline = Date.now() + 200;
    while (Date.now() < deadline) {
      expect(daemon.exitInfo).toBeNull();
      await sleep(20);
    }
    expect((await client.call("daemon.status", {})).connections).toBe(1);
    expect(alive(daemon.pid)).toBe(true);
  });

  it("ends an orphaned process group at startup", async () => {
    const env = await makeEnv();
    const orphan = spawn("/bin/sh", ["-c", "sleep 300"], { detached: true, stdio: "ignore", env: { PATH } });
    orphan.unref();
    const pid = orphan.pid ?? 0;
    extraPids.push(pid);
    expect(pid).toBeGreaterThan(1);
    const start = processStartTime(pid);
    expect(start).not.toBeNull();
    mkdirSync(env.paths.processGroupsDir, { recursive: true });
    const record = join(env.paths.processGroupsDir, `${pid}-${start}`);
    writeFileSync(record, `${pid}\n`);

    const daemon = startDaemon(env);
    await waitReady(env, daemon);
    // Served means swept: the sweep is step 4.
    expect(alive(pid)).toBe(false);
    expect(existsSync(record)).toBe(false);
    expect(readFileSync(env.paths.log, "utf8")).toContain(`ended orphaned process group ${pid}`);
  });

  it("recovers before serving: the first answer shows the thread interrupted, never running", async () => {
    const env = await makeEnv();
    writeThread(
      env,
      1,
      envelopes(1, [
        { type: "status", status: { state: "running", run: 1, since: 1 } },
        userMessage,
        { type: "run_started", run: 1, cause: { kind: "user" } },
        {
          type: "assistant_message",
          run: 1,
          model: "m",
          content: [{ type: "text", text: "calling" }, nativeToolCall("c1", "shell", { command: "true" })],
          usage,
          stop: "tool_use",
        },
      ]),
    );
    const daemon = startDaemon(env);
    // Connect the moment the socket appears.
    await waitFor("the socket to appear", () => existsSync(env.paths.socket) || daemon.exitInfo !== null);
    const client = await waitReady(env, daemon);
    const got = await client.call("thread.get", { thread: 1 });
    expect(got.thread.status).toEqual({ state: "interrupted" });
    expect(got.snapshot.status).toEqual({ state: "interrupted" });
    const events = await client.call("thread.events", { thread: 1, after_seq: 0 });
    const types = events.events.map((e) => e.event.type);
    expect(types.slice(-3)).toEqual(["tool_result", "run_settled", "status"]);
    expect((await client.call("daemon.status", {})).running).toBe(0);
  });

  it("starts over a corrupt thread log and still serves a healthy thread", async () => {
    const env = await makeEnv();
    writeThread(env, 1, ["this is not json", ...envelopes(1, FINISHED_RUN)]);
    writeThread(env, 2, envelopes(2, FINISHED_RUN));
    const daemon = startDaemon(env);
    const client = await waitReady(env, daemon);

    const healthy = await client.call("thread.get", { thread: 2 });
    expect(healthy.thread.status).toEqual({ state: "idle" });
    expect(healthy.snapshot.head_seq).toBe(FINISHED_RUN.length);
    const broken = await client.call("thread.get", { thread: 1 }).then(
      () => null,
      (err: unknown) => err,
    );
    expect(broken).toBeInstanceOf(RpcError);
    expect((broken as RpcError).code).toBe(code.INTERNAL);

    env.fake.enqueue({ text: "still fine" });
    const created = await client.call("thread.create", { cwd: env.work, text: "new work" });
    expect(created.thread.id).toBe(3);
    await waitFor("the new run to settle", async () => {
      return (await client.call("thread.get", { thread: 3 })).thread.status.state === "idle";
    });
    expect(readFileSync(env.paths.log, "utf8")).toContain("corrupt log");
  });

  it("a client SIGKILLed mid-run leaves the run going to done and the daemon up", async () => {
    const env = await makeEnv();
    scriptGatedRun(env);
    const daemon = startDaemon(env);
    const watcher = await waitReady(env, daemon);

    const clientScript =
      `import { connectUnix } from ${JSON.stringify(RPC_DIST("unix.js"))};\n` +
      `import { RpcClient } from ${JSON.stringify(RPC_DIST("client.js"))};\n` +
      `const c = new RpcClient(await connectUnix(${JSON.stringify(env.paths.socket)}));\n` +
      `await c.call("initialize", { protocol: 1, client: { name: "victim", version: "0" } });\n` +
      `const r = await c.call("thread.create", { cwd: ${JSON.stringify(env.work)}, text: "run" });\n` +
      `await c.call("thread.subscribe", { thread: r.thread.id, after_seq: 0 });\n` +
      `process.stdout.write(r.thread.id + "\\n");\n` +
      `setInterval(() => {}, 1000);\n`;
    const victim = spawn(process.execPath, ["--input-type=module", "-e", clientScript], {
      detached: true,
      env: { PATH, HOME: env.home },
      stdio: ["ignore", "pipe", "pipe"],
    });
    extraPids.push(victim.pid ?? 0);
    let out = "";
    victim.stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    let err = "";
    victim.stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
    const id = Number(await waitFor("the victim to create its thread", () => {
      if (victim.exitCode !== null) throw new Error(`victim died: ${err}`);
      return out.includes("\n") ? out.trim() : false;
    }));
    await waitFor("the gated command to start", () => started(env));
    expect((await watcher.call("daemon.status", {})).connections).toBe(2);

    victim.kill("SIGKILL");
    await waitFor("the victim's connection to be counted down", async () => {
      return (await watcher.call("daemon.status", {})).connections === 1;
    });
    expect(daemon.exitInfo).toBeNull();

    release(env);
    await waitFor("the run to settle", async () => {
      return (await watcher.call("thread.get", { thread: id })).thread.status.state === "idle";
    });
    const events = readEvents(env, id);
    const settled = events.filter((e) => e.event.type === "run_settled");
    expect(settled).toHaveLength(1);
    expect(settled[0]?.event["reason"]).toBe("done");
    expect(alive(daemon.pid)).toBe(true);
  });

  it("can run twice in one process: process listeners are removed when it resolves", async () => {
    const env = await makeEnv();
    const script =
      `import { runDaemon } from ${JSON.stringify(MAIN_URL)};\n` +
      `const names = ["SIGTERM", "SIGINT", "SIGHUP", "uncaughtException", "unhandledRejection"];\n` +
      `const before = names.map((n) => process.listenerCount(n));\n` +
      `const a = await runDaemon();\n` +
      `process.stdout.write("first " + a + "\\n");\n` +
      `const b = await runDaemon();\n` +
      `const after = names.map((n) => process.listenerCount(n));\n` +
      `process.stdout.write("second " + b + " " + JSON.stringify(before) + JSON.stringify(after) + "\\n");\n` +
      `process.exit(0);\n`;
    const daemon = startDaemon(env, { script });
    const first = await waitReady(env, daemon);
    first.close();
    process.kill(daemon.pid, "SIGTERM");
    await waitFor("the first run to end", () => daemon.stdout.includes("first 0\n"));
    const second = await waitReady(env, daemon);
    second.close();
    process.kill(daemon.pid, "SIGTERM");
    expect(await daemon.exited).toEqual({ code: 0, signal: null });
    const line = daemon.stdout.split("\n").find((l) => l.startsWith("second 0 "));
    expect(line).toBeDefined();
    const [, before, after] = (line as string).match(/^second 0 (\[[^\]]*\])(\[[^\]]*\])$/) ?? [];
    expect(after).toBe(before);
    expect(readdirSync(env.paths.stateDir)).not.toContain("daemon.sock");
  });

  // ---------------------------------------------------------------- [power] keep_awake

  /**
   * Starts a daemon with `[power] keep_awake = true` whose `systemd-inhibit` is the test's script,
   * first on its PATH, and a board whose lead runs what the test has scripted. Returns once the
   * inhibitor is held, with the pid the script recorded: the process that became `cat`.
   */
  async function startHolding(env: Env): Promise<{ daemon: Daemon; client: RpcClient; inhibitor: number }> {
    appendFileSync(join(env.home, ".daemon", "config.toml"), "\n[power]\nkeep_awake = true\n");
    const bin = join(env.home, "bin");
    const calls = join(env.home, "inhibit-calls");
    fakeInhibit(bin, calls);
    const daemon = startDaemon(env, { path: `${bin}:${PATH}` });
    const client = await waitReady(env, daemon);
    await waitFor("the setting to be read", async () => (await client.call("daemon.status", {})).keep_awake === "idle");
    expect(inhibitStarts(calls)).toEqual([]);
    await client.call("board.create", { cwd: env.work, lead: true, text: "run it" });
    // The daemon looks every 2 s whether work is under way.
    await waitFor("the inhibitor to be held", async () => (await client.call("daemon.status", {})).keep_awake === "holding");
    const starts = inhibitStarts(calls);
    for (const s of starts) extraPids.push(s.pid);
    expect(starts.map((s) => s.args)).toEqual([INHIBIT_ARGV]);
    const inhibitor = starts[0]?.pid ?? 0;
    expect(groupOf(inhibitor)).toEqual(["cat"]);
    return { daemon, client, inhibitor };
  }

  const powerLines = (env: Env): string[] =>
    readFileSync(env.paths.log, "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => (JSON.parse(l) as { msg: string }).msg)
      .filter((m) => m.startsWith("power:") || m === "stopped");

  it("keep_awake: a daemon killed with SIGKILL while a member is in a run leaves no inhibitor, with no daemon left to release it", async () => {
    const env = await makeEnv();
    // The member's run stays open: the model never finishes its answer.
    env.fake.enqueue({ text: "never said", hold: new Promise<void>(() => undefined) });
    const { daemon, client, inhibitor } = await startHolding(env);
    expect((await client.call("daemon.status", {})).members_working).toBe(1);

    process.kill(daemon.pid, "SIGKILL");
    expect(await daemon.exited).toEqual({ code: null, signal: "SIGKILL" });
    // Nobody is left to close the pipe but the kernel: `cat` reads the end of its input and goes.
    await waitFor("the inhibitor and its cat to be gone", () => groupOf(inhibitor).length === 0, 5_000);
    expect(powerLines(env)).toEqual(["power: keeping the computer awake while members work"]);
  });

  it("keep_awake: a command started while the inhibitor is held does not hold its pipe: the daemon is killed, the command runs on, and the inhibitor is gone", async () => {
    const env = await makeEnv();
    let go: () => void = () => undefined;
    env.fake.enqueue(
      { toolCalls: [{ id: "c1", name: "shell", arguments: { command: gatedCommand(env.gates) } }], hold: new Promise<void>((resolve) => (go = resolve)) },
      { text: "all done" },
    );
    const { daemon, inhibitor } = await startHolding(env);
    go(); // only now does the member start its command
    await waitFor("the gated command to start", () => started(env));
    const command = gatePid(env);

    process.kill(daemon.pid, "SIGKILL");
    await daemon.exited;
    await waitFor("the inhibitor and its cat to be gone", () => groupOf(inhibitor).length === 0, 5_000);
    expect(alive(command)).toBe(true); // orphaned and still running: it was never what kept the pipe open
  });

  it("keep_awake: the daemon's stop releases the inhibitor before the process exits", async () => {
    const env = await makeEnv();
    env.fake.enqueue({ text: "never said", hold: new Promise<void>(() => undefined) });
    const { daemon, inhibitor } = await startHolding(env);

    process.kill(daemon.pid, "SIGTERM");
    expect(await daemon.exited).toEqual({ code: 0, signal: null });
    expect(groupOf(inhibitor)).toEqual([]); // gone already when the daemon is: nothing was left to the kernel
    expect(powerLines(env)).toEqual(["power: keeping the computer awake while members work", "power: released", "stopped"]);
  });
});
