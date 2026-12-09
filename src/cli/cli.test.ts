/**
 * The CLI against the real built binary (dist/cli/main.js) and a real daemon process. Each test has
 * its own HOME under /tmp (socket paths are limited to 108 bytes), its own fake model and its own
 * daemon. Every wait has a deadline; every process is cleaned up in afterEach.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_DAEMON_MESSAGE } from "./connect.js";
import { statePaths } from "../paths.js";

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const CLI = join(REPO, "dist", "cli", "main.js");

/** A single CLI command must exit by itself within this long. */
const CMD_TIMEOUT_MS = 20_000;
/** A daemon must answer `daemon status` within this long of being started. */
const DAEMON_UP_MS = 15_000;
/** Per-test budget for the tests that start daemons. */
const TEST_MS = 60_000;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

interface StatusJson {
  uptime_ms: number;
  started_ms: number;
  build: string;
  running: number;
  threads_loaded: number;
  connections: number;
  pid: number;
}

interface ThreadJson {
  thread: {
    id: number;
    cwd: string;
    model: string;
    status: { state: string };
    head_seq: number;
    usage: { input: number; output: number };
  };
  snapshot: Record<string, unknown>;
}

/** A daemon started by a test. Its stderr is kept for failure messages. */
class DaemonProc {
  stderr = "";
  readonly pid: number;
  readonly child: ChildProcess;

  constructor(child: ChildProcess, pid: number) {
    this.child = child;
    this.pid = pid;
  }
}

interface Ctx {
  home: string;
  gate: string;
  socket: string;
  fake: FakeModel;
  daemons: DaemonProc[];
}

const liveDaemons = new Set<DaemonProc>();

// Last-resort safety net: never leave a daemon behind if the test runner dies.
process.once("exit", () => {
  for (const d of liveDaemons) {
    try {
      process.kill(-d.pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
});

function cleanEnv(home: string): NodeJS.ProcessEnv {
  return { PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin", HOME: home };
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Polls `pred` until it returns true, or fails at the deadline. Exceptions count as "not yet". */
async function waitFor(label: string, ms: number, pred: () => boolean | Promise<boolean>): Promise<void> {
  const deadline = Date.now() + ms;
  let last: unknown;
  for (;;) {
    try {
      if (await pred()) return;
      last = undefined;
    } catch (err) {
      last = err;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  const why = last === undefined ? "" : `: ${errText(last)}`;
  throw new Error(`timed out after ${ms} ms waiting for ${label}${why}`);
}

/** True while the process exists and is not a zombie. */
function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.charAt(stat.lastIndexOf(")") + 2) !== "Z";
  } catch {
    return true;
  }
}

function runCli(ctx: Ctx, args: readonly string[], timeoutMs = CMD_TIMEOUT_MS): Promise<CliResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd: ctx.home,
      env: cleanEnv(ctx.home),
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const label = `daemon ${args.join(" ")}`;
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`${label} did not exit within ${timeoutMs} ms; stderr: ${stderr}`));
    }, timeoutMs);
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      if (signal !== null) {
        reject(new Error(`${label} was killed by ${signal}; stderr: ${stderr}`));
        return;
      }
      resolve({ code: code ?? -1, stdout, stderr });
    });
  });
}

async function startDaemon(ctx: Ctx): Promise<DaemonProc> {
  const child = spawn(process.execPath, [CLI, "daemon", "run"], {
    cwd: ctx.home,
    env: cleanEnv(ctx.home),
    stdio: ["ignore", "pipe", "pipe"],
    detached: true,
  });
  if (child.pid === undefined) throw new Error("failed to spawn the daemon");
  const daemon = new DaemonProc(child, child.pid);
  child.stdout?.resume();
  child.stderr?.on("data", (chunk: Buffer) => {
    daemon.stderr += chunk.toString("utf8");
  });
  ctx.daemons.push(daemon);
  liveDaemons.add(daemon);
  try {
    await waitFor("the daemon to answer", DAEMON_UP_MS, async () => {
      const r = await runCli(ctx, ["daemon", "status", "--json"]);
      return r.code === 0;
    });
  } catch (err) {
    throw new Error(`${errText(err)}; daemon stderr: ${daemon.stderr}`, { cause: err });
  }
  return daemon;
}

async function status(ctx: Ctx): Promise<StatusJson> {
  const r = await runCli(ctx, ["daemon", "status", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as StatusJson;
}

async function threadJson(ctx: Ctx, id: string): Promise<ThreadJson> {
  const r = await runCli(ctx, ["thread", id, "show", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as ThreadJson;
}

async function waitIdle(ctx: Ctx, id: string): Promise<void> {
  await waitFor(`thread ${id} to be idle`, 15_000, async () => {
    const t = await threadJson(ctx, id);
    return t.thread.status.state === "idle";
  });
}

/** A shell command that announces it started, then blocks until the test writes the go file. */
function gatedCommand(gate: string): string {
  return `touch ${gate}/started; until [ -e ${gate}/go ] || [ ! -d ${gate} ]; do sleep 0.02; done`;
}

function shellCall(id: string, command: string) {
  return { toolCalls: [{ id, name: "shell", arguments: { command } }] };
}

async function setup(): Promise<Ctx> {
  const home = await mkdtemp("/tmp/daemon-c-");
  const gate = join(home, "gate");
  mkdirSync(gate);
  const fake = await startFakeModel();
  mkdirSync(join(home, ".daemon"), { recursive: true });
  writeFileSync(
    join(home, ".daemon", "config.toml"),
    `default_model = "fake/scripted"\n\n[providers.fake]\nurl = ${JSON.stringify(fake.url)}\n`,
  );
  return { home, gate, socket: statePaths(home).socket, fake, daemons: [] };
}

async function teardown(ctx: Ctx): Promise<void> {
  // Release any gated shell first, so a stuck run cannot hold anything up.
  try {
    writeFileSync(join(ctx.gate, "go"), "");
  } catch {
    // the gate dir may be gone
  }
  for (const d of ctx.daemons) {
    if (isAlive(d.pid)) {
      try {
        process.kill(-d.pid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  for (const d of ctx.daemons) {
    try {
      await waitFor(`daemon ${d.pid} to be gone`, 10_000, () => !isAlive(d.pid));
    } catch {
      // reported by the test itself if it mattered
    }
    liveDaemons.delete(d);
  }
  try {
    await ctx.fake.close();
  } finally {
    await rm(ctx.home, { recursive: true, force: true });
  }
}

let ctx: Ctx | undefined;

beforeEach(async () => {
  ctx = await setup();
});

afterEach(async () => {
  const c = ctx;
  ctx = undefined;
  if (c) await teardown(c);
});

function current(): Ctx {
  if (ctx === undefined) throw new Error("no test context");
  return ctx;
}

describe("daemon with a daemon", () => {
  it("daemon status prints the fields, and --json adds the daemon's pid", async () => {
    const c = current();
    const daemon = await startDaemon(c);

    const text = await runCli(c, ["daemon", "status"]);
    expect(text.code, text.stderr).toBe(0);
    const fields = new Map(
      text.stdout
        .trimEnd()
        .split("\n")
        .map((line) => {
          const at = line.indexOf(": ");
          return [line.slice(0, at), line.slice(at + 2)] as const;
        }),
    );
    for (const key of ["uptime_ms", "started_ms", "build", "running", "threads_loaded", "connections", "pid"]) {
      expect(fields.has(key), `field ${key}`).toBe(true);
    }
    expect(fields.get("pid")).toBe(String(daemon.pid));
    expect(fields.get("running")).toBe("0");

    const json = await runCli(c, ["daemon", "status", "--json"]);
    expect(json.code, json.stderr).toBe(0);
    expect(json.stdout.trimEnd().split("\n")).toHaveLength(1);
    const parsed = JSON.parse(json.stdout) as StatusJson;
    expect(parsed.pid).toBe(daemon.pid);
    expect(parsed.running).toBe(0);
  }, TEST_MS);

  it("daemon run a second time prints 'daemon already running' and exits 0", async () => {
    const c = current();
    const daemon = await startDaemon(c);

    const again = await runCli(c, ["daemon", "run"]);
    expect(again.code, again.stderr).toBe(0);
    expect(again.stdout).toBe("daemon already running\n");

    expect((await status(c)).pid).toBe(daemon.pid);
  }, TEST_MS);

  it("new prints exactly one id and exits 0 while the gated run goes on", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gatedCommand(c.gate)), { text: "all done" });

    const created = await runCli(c, ["new", "wait for the gate"]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toBe("t1\n");
    expect(created.stderr).toBe("");

    await waitFor("the gated command to start", 15_000, () => existsSync(join(c.gate, "started")));
    expect((await threadJson(c, "t1")).thread.status.state).toBe("running");
    expect((await status(c)).running).toBe(1);

    writeFileSync(join(c.gate, "go"), "");
    await waitIdle(c, "t1");
    expect((await status(c)).running).toBe(0);
    expect(c.fake.requests).toHaveLength(2);
  }, TEST_MS);

  it("board wait returns only once a worker whose wake the delay holds back has run", async () => {
    const c = current();
    await startDaemon(c);
    // The lead starts a worker and ends its run. The brief is an agent's post, so the worker's wake
    // comes the daemon's 2 s later, and until then nobody is in a run.
    c.fake.enqueueFor("You are @lead,", { toolCalls: [{ id: "s1", name: "member_spawn", arguments: { handle: "w1", brief: "W1 TASK: say done" } }] }, { text: "started w1" });
    c.fake.enqueueFor("You are @w1,", { text: "W1 DONE" });
    const created = await runCli(c, ["board", "new", "--cwd", c.home, "--", "start one worker"]);
    expect(created.code, created.stderr).toBe(0);
    expect(created.stdout).toBe("b1\n");

    const waited = await runCli(c, ["board", "wait", "b1", "--timeout", "30"]);
    expect(waited.code, waited.stderr).toBe(0);
    // By then the worker had been asked and its run had ended.
    expect(c.fake.requests.filter((r) => JSON.stringify(r.body.messages[0]).includes("You are @w1,"))).toHaveLength(1);
    const trace = await runCli(c, ["trace", "b1", "w1", "--json"]);
    expect(trace.code, trace.stderr).toBe(0);
    expect(trace.stdout).toContain('"type":"run_settled"');
  }, TEST_MS);

  it("new defaults --cwd to the working directory and makes --cwd absolute", async () => {
    const c = current();
    await startDaemon(c);
    mkdirSync(join(c.home, "work"));
    c.fake.enqueue({ text: "one" }, { text: "two" });

    expect((await runCli(c, ["new", "first"])).stdout).toBe("t1\n");
    expect((await runCli(c, ["new", "--cwd", "work", "second"])).stdout).toBe("t2\n");
    await waitIdle(c, "t1");
    await waitIdle(c, "t2");

    expect((await threadJson(c, "t1")).thread.cwd).toBe(realpathSync(c.home));
    expect((await threadJson(c, "t2")).thread.cwd).toBe(realpathSync(join(c.home, "work")));
  }, TEST_MS);

  it("board new prints only the board id on stdout, and what the board runs on on stderr", async () => {
    const c = current();
    await startDaemon(c);
    const r = await runCli(c, ["board", "new", "--cwd", c.home]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("b1\n"); // a script reads the id from here
    expect(r.stderr).toMatch(/^lead: fake\/\S+, effort default; workers by default: fake\/\S+, effort default\n$/);
    const bare = await runCli(c, ["board", "new", "--cwd", c.home, "--no-lead"]);
    expect([bare.stdout, bare.stderr]).toEqual(["b2\n", "lead: none; workers by default: none\n"]);
    // The running daemon serves the member API on its own socket, which only its owner can open.
    expect((await stat(join(c.home, ".local", "state", "daemon-harness", "member.sock"))).mode & 0o777).toBe(0o600);
  });

  it("new --model passes the model; an unknown model exits 1 with the reason", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "ok" });

    const ok = await runCli(c, ["new", "--model", "fake/other", "hello"]);
    expect(ok.code, ok.stderr).toBe(0);
    await waitIdle(c, "t1");
    expect((await threadJson(c, "t1")).thread.model).toBe("fake/other");

    const bad = await runCli(c, ["new", "--model", "nope/x", "hello"]);
    expect(bad.code).toBe(1);
    expect(bad.stdout).toBe("");
    expect(bad.stderr).toContain('unknown model "nope/x"');
  }, TEST_MS);

  it("a prompt after -- may start with a dash", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "ok" });

    const r = await runCli(c, ["new", "--", "-x please"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("t1\n");
    await c.fake.waitForRequests(1);
    expect(JSON.stringify(c.fake.requests[0]?.body)).toContain("-x please");
  }, TEST_MS);

  it("thread show prints the fields, and --json prints {thread, snapshot}", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "hello back" });
    expect((await runCli(c, ["new", "hello"])).stdout).toBe("t1\n");
    await waitIdle(c, "t1");

    const json = await threadJson(c, "t1");
    const text = await runCli(c, ["thread", "t1", "show"]);
    expect(text.code, text.stderr).toBe(0);
    expect(text.stdout.split("\n")).toEqual(
      expect.arrayContaining([
        "id: t1",
        "status: idle",
        "model: fake/scripted",
        `cwd: ${realpathSync(c.home)}`,
        `head seq: ${json.thread.head_seq}`,
        `usage input: ${json.thread.usage.input}`,
        `usage output: ${json.thread.usage.output}`,
      ]),
    );

    const bare = await runCli(c, ["thread", "1", "show"]);
    expect(bare.code, bare.stderr).toBe(0);

    const raw = await runCli(c, ["thread", "t1", "show", "--json"]);
    expect(raw.code, raw.stderr).toBe(0);
    const parsed = JSON.parse(raw.stdout) as Record<string, unknown>;
    expect(Object.keys(parsed).sort()).toEqual(["snapshot", "thread"]);
    expect((parsed["thread"] as { id: number }).id).toBe(1);
  }, TEST_MS);

  it("an unknown thread exits 1 with its message", async () => {
    const c = current();
    await startDaemon(c);
    const r = await runCli(c, ["thread", "t99", "show"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim()).not.toBe("");
  }, TEST_MS);

  it("daemon stop refuses during a run and leaves the daemon up; --force stops it, and the thread shows interrupted after a restart", async () => {
    const c = current();
    const first = await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gatedCommand(c.gate)));
    expect((await runCli(c, ["new", "block"])).stdout).toBe("t1\n");
    await waitFor("the gated command to start", 15_000, () => existsSync(join(c.gate, "started")));

    const refused = await runCli(c, ["daemon", "stop"]);
    expect(refused.code).toBe(1);
    expect(refused.stdout).toBe("");
    expect(refused.stderr).toContain("1 run(s) active");
    expect(refused.stderr).toContain("--force");
    expect(isAlive(first.pid)).toBe(true);
    expect((await status(c)).running).toBe(1);

    const forced = await runCli(c, ["daemon", "stop", "--force"]);
    expect(forced.code, forced.stderr).toBe(0);
    expect(forced.stdout).toBe("daemon stopped\n");
    await waitFor("the first daemon to exit", 15_000, () => !isAlive(first.pid));

    const second = await startDaemon(c);
    expect(second.pid).not.toBe(first.pid);
    expect((await threadJson(c, "t1")).thread.status.state).toBe("interrupted");
  }, TEST_MS);

  it("daemon stop when idle: the daemon has exited by the time the command returns", async () => {
    const c = current();
    const daemon = await startDaemon(c);

    const r = await runCli(c, ["daemon", "stop"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("daemon stopped\n");
    expect(isAlive(daemon.pid)).toBe(false);

    const after = await runCli(c, ["daemon", "status"]);
    expect(after.code).toBe(1);
    expect(after.stderr.trim()).toBe(NO_DAEMON_MESSAGE);
  }, TEST_MS);

  it("a daemon killed with SIGKILL leaves a stale socket, which reads as no daemon", async () => {
    const c = current();
    const daemon = await startDaemon(c);
    process.kill(daemon.pid, "SIGKILL");
    await waitFor("the killed daemon to be gone", 10_000, () => !isAlive(daemon.pid));
    expect(existsSync(c.socket)).toBe(true);

    const st = await runCli(c, ["daemon", "status"]);
    expect(st.code).toBe(1);
    expect(st.stderr.trim()).toBe(NO_DAEMON_MESSAGE);

    const created = await runCli(c, ["new", "hello"]);
    expect(created.code).toBe(2);
    expect(created.stderr.trim()).toBe(NO_DAEMON_MESSAGE);
  }, TEST_MS);
});

describe("daemon without a daemon", () => {
  it("status exits 1; new, thread show and stop exit 2, each with the message", async () => {
    const c = current();
    const st = await runCli(c, ["daemon", "status"]);
    expect(st.code).toBe(1);
    expect(st.stderr.trim()).toBe(NO_DAEMON_MESSAGE);

    const stJson = await runCli(c, ["daemon", "status", "--json"]);
    expect(stJson.code).toBe(1);

    const created = await runCli(c, ["new", "hello"]);
    expect(created.code).toBe(2);
    expect(created.stderr.trim()).toBe(NO_DAEMON_MESSAGE);

    const shown = await runCli(c, ["thread", "t1", "show"]);
    expect(shown.code).toBe(2);
    expect(shown.stderr.trim()).toBe(NO_DAEMON_MESSAGE);

    const stopped = await runCli(c, ["daemon", "stop"]);
    expect(stopped.code).toBe(2);
    expect(stopped.stderr.trim()).toBe(NO_DAEMON_MESSAGE);
  }, TEST_MS);
});

describe("daemon usage and help", () => {
  it("unknown commands, unknown flags, missing values and missing prompts exit 2", async () => {
    const c = current();
    const cases: Array<{ args: string[]; message: string }> = [
      { args: [], message: "no command given" },
      { args: ["bogus"], message: "unknown command bogus" },
      { args: ["daemon"], message: "needs a command" },
      { args: ["daemon", "bogus"], message: "unknown daemon command bogus" },
      { args: ["daemon", "status", "--bogus"], message: "unknown flag --bogus" },
      { args: ["daemon", "stop", "--json"], message: "unknown flag --json" },
      { args: ["new", "--cwd"], message: "--cwd needs a value" },
      { args: ["new", "--model"], message: "--model needs a value" },
      { args: ["new", "--model", "fake/scripted"], message: "exactly one prompt" },
      { args: ["new", "one", "two"], message: "exactly one prompt" },
      { args: ["new", ""], message: "the prompt is empty" },
      { args: ["new", "--json", "hello"], message: "only with --follow" },
      { args: ["monitor"], message: "monitor needs a thread id" },
      { args: ["monitor", "xyz"], message: "not a thread id" },
      { args: ["monitor", "t1", "--after", "1.5"], message: "--after must be a non-negative integer" },
      { args: ["monitor", "t1", "--after", "-1"], message: "--after" },
      { args: ["monitor", "t1", "--after"], message: "--after needs a value" },
      { args: ["thread", "xyz", "show"], message: "not a thread id" },
      { args: ["thread", "t1", "bogus"], message: "needs the command show" },
    ];
    for (const { args, message } of cases) {
      const r = await runCli(c, args);
      expect(r.code, `daemon ${args.join(" ")}`).toBe(2);
      expect(r.stdout, `daemon ${args.join(" ")}`).toBe("");
      expect(r.stderr, `daemon ${args.join(" ")}`).toContain(message);
    }
  }, TEST_MS);

  it("--help prints the usage and exits 0", async () => {
    const c = current();
    for (const args of [["--help"], ["daemon", "status", "--help"]]) {
      const r = await runCli(c, args);
      expect(r.code, `daemon ${args.join(" ")}`).toBe(0);
      expect(r.stdout).toContain("daemon daemon run");
      expect(r.stdout).toContain("daemon thread <id> show [--json]");
    }
  }, TEST_MS);
});
