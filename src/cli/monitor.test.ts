/**
 * `daemon monitor` and `daemon new --follow`. First the pure decisions of MonitorState and the line formats;
 * then the built binary against a real daemon process, including a daemon that is SIGKILLed and
 * restarted while a monitor is attached. Each real-process test has its own HOME under /tmp (socket
 * paths are limited to 108 bytes), its own fake model and daemon. Every wait has a deadline and every
 * process and directory is cleaned up in afterEach, also when the test failed.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { eventsFile, statePaths } from "../paths.js";
import { NO_DAEMON_MESSAGE, connectDaemon } from "./connect.js";
import { MonitorState, formatJson, formatLine, monitor, type MonitorNote } from "./monitor.js";

// ---------------------------------------------------------------- pure logic

function note(seq: number, type: string, extra: Record<string, unknown> = {}): MonitorNote {
  return { seq, at_ms: 1_700_000_000_000 + seq, thread: 1, event: { type, ...extra } };
}
const status = (seq: number, state: string): MonitorNote => note(seq, "status", { status: { state } });
const settled = (seq: number, reason: string): MonitorNote => note(seq, "run_settled", { run: 1, reason });
const other = (seq: number): MonitorNote => note(seq, "tool_result");

describe("MonitorState ordering", () => {
  it("prints seq lastSeq+1 and advances", () => {
    const s = new MonitorState(0);
    expect(s.onEvent(other(1))).toEqual({ action: "print" });
    expect(s.lastSeq).toBe(1);
    expect(s.onEvent(other(2))).toEqual({ action: "print" });
    expect(s.lastSeq).toBe(2);
  });

  it("prints a long run in order", () => {
    const s = new MonitorState(0);
    for (let seq = 1; seq <= 50; seq++) expect(s.onEvent(other(seq)).action).toBe("print");
    expect(s.lastSeq).toBe(50);
  });

  it("drops a seq it already printed, and a seq equal to lastSeq", () => {
    const s = new MonitorState(0);
    s.onEvent(other(1));
    s.onEvent(other(2));
    expect(s.onEvent(other(2))).toEqual({ action: "drop" });
    expect(s.onEvent(other(1))).toEqual({ action: "drop" });
    expect(s.lastSeq).toBe(2);
    expect(s.onEvent(other(3))).toEqual({ action: "print" });
  });

  it("drops everything up to the starting seq of --after", () => {
    const s = new MonitorState(5);
    expect(s.lastSeq).toBe(5);
    expect(s.onEvent(other(3))).toEqual({ action: "drop" });
    expect(s.onEvent(other(5))).toEqual({ action: "drop" });
    expect(s.onEvent(other(6))).toEqual({ action: "print" });
  });

  it("reports a gap with what was expected, and does not advance", () => {
    const s = new MonitorState(0);
    s.onEvent(other(1));
    expect(s.onEvent(other(3))).toEqual({ action: "gap", expected: 2, got: 3 });
    expect(s.lastSeq).toBe(1);
  });

  it("reports a gap on the very first event when it does not follow --after", () => {
    expect(new MonitorState(0).onEvent(other(2))).toEqual({ action: "gap", expected: 1, got: 2 });
    expect(new MonitorState(4).onEvent(other(6))).toEqual({ action: "gap", expected: 5, got: 6 });
  });

  it("drops a duplicate replay after a resubscribe, then continues in order", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    for (let seq = 1; seq <= 3; seq++) s.onEvent(other(seq));
    s.startSubscription();
    expect(s.onEvent(other(3))).toEqual({ action: "drop" });
    expect(s.onEvent(other(4))).toEqual({ action: "print" });
    expect(s.lastSeq).toBe(4);
  });
});

describe("MonitorState finishing", () => {
  it("does not finish on an idle status during replay", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(status(1, "running"));
    s.onEvent(settled(2, "done"));
    expect(s.onEvent(status(3, "idle"))).toEqual({ action: "print" });
    expect(s.onEvent(status(4, "running"))).toEqual({ action: "print" });
    expect(s.onSnapshot({ status: { state: "running" } })).toEqual({ action: "wait" });
  });

  it("does not finish on an interrupted status during replay", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    expect(s.onEvent(status(1, "interrupted"))).toEqual({ action: "print" });
  });

  it("finishes at the snapshot with 0 after a done run", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(settled(1, "done"));
    s.onEvent(status(2, "idle"));
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 0 });
  });

  it.each([
    ["done", 0],
    ["error", 1],
    ["aborted", 1],
    ["interrupted", 1],
  ])("finishes at the snapshot for a run that settled %s with %i", (reason, code) => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(settled(1, reason));
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code });
  });

  it("finishes at once with 0 for a thread that never ran", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 0 });
  });

  it("treats a null status as not busy", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    expect(s.onSnapshot({ status: null })).toEqual({ action: "finish", code: 0 });
  });

  it("uses the last run_settled when there are several", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(settled(1, "error"));
    s.onEvent(settled(2, "done"));
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 0 });
    const t = new MonitorState(0);
    t.startSubscription();
    t.onEvent(settled(1, "done"));
    t.onEvent(settled(2, "aborted"));
    expect(t.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 1 });
  });

  it.each(["running", "slot", "compacting"])("waits on a snapshot that is %s", (state) => {
    const s = new MonitorState(0);
    s.startSubscription();
    expect(s.onSnapshot({ status: { state } })).toEqual({ action: "wait" });
  });

  it("finishes after a busy snapshot when a live status goes idle", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(status(1, "running"));
    expect(s.onSnapshot({ status: { state: "running" } })).toEqual({ action: "wait" });
    expect(s.onEvent(other(2))).toEqual({ action: "print" });
    expect(s.onEvent(settled(3, "done"))).toEqual({ action: "print" });
    expect(s.onEvent(status(4, "idle"))).toEqual({ action: "finish", code: 0 });
  });

  it("gives 1 for a run that settled error and then went idle", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onSnapshot({ status: { state: "running" } });
    s.onEvent(settled(1, "error"));
    expect(s.onEvent(status(2, "idle"))).toEqual({ action: "finish", code: 1 });
  });

  it("does not finish on a live status that is still busy", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onSnapshot({ status: { state: "running" } });
    expect(s.onEvent(status(1, "slot"))).toEqual({ action: "print" });
    expect(s.onEvent(status(2, "compacting"))).toEqual({ action: "print" });
    expect(s.onEvent(status(3, "running"))).toEqual({ action: "print" });
  });

  it("gives 1 for an interrupted status, whatever the last run said", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onSnapshot({ status: { state: "running" } });
    s.onEvent(settled(1, "done"));
    expect(s.onEvent(status(2, "interrupted"))).toEqual({ action: "finish", code: 1 });
    const t = new MonitorState(0);
    t.startSubscription();
    expect(t.onSnapshot({ status: { state: "interrupted" } })).toEqual({ action: "finish", code: 1 });
  });

  it("a duplicate status event after the snapshot does not finish", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(status(1, "running"));
    s.onSnapshot({ status: { state: "running" } });
    expect(s.onEvent(status(1, "idle"))).toEqual({ action: "drop" });
  });
});

describe("MonitorState with --after", () => {
  it("asks for the history when after > 0, no run_settled was seen and the status is idle", () => {
    const s = new MonitorState(5);
    s.startSubscription();
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "need-history" });
    expect(s.needsHistory()).toBe(true);
  });

  it("takes the exit code from the history", () => {
    const failed = new MonitorState(5);
    failed.startSubscription();
    failed.onSnapshot({ status: { state: "idle" } });
    failed.provideHistory("error");
    expect(failed.needsHistory()).toBe(false);
    expect(failed.finishCode()).toBe(1);

    const fine = new MonitorState(5);
    fine.startSubscription();
    fine.onSnapshot({ status: { state: "idle" } });
    fine.provideHistory("done");
    expect(fine.finishCode()).toBe(0);

    const never = new MonitorState(5);
    never.startSubscription();
    never.onSnapshot({ status: { state: "idle" } });
    never.provideHistory(null);
    expect(never.finishCode()).toBe(0);
  });

  it("does not ask for the history when a run_settled was seen after the start", () => {
    const s = new MonitorState(5);
    s.startSubscription();
    s.onEvent(settled(6, "error"));
    s.onEvent(status(7, "idle"));
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 1 });
  });

  it("never asks for the history when it started at 0", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 0 });
    expect(s.needsHistory()).toBe(false);
  });

  it("does not ask for the history when the thread is interrupted", () => {
    const s = new MonitorState(5);
    s.startSubscription();
    expect(s.onSnapshot({ status: { state: "interrupted" } })).toEqual({ action: "finish", code: 1 });
  });

  it("does not ask for the history while the thread is busy", () => {
    const s = new MonitorState(5);
    s.startSubscription();
    expect(s.onSnapshot({ status: { state: "running" } })).toEqual({ action: "wait" });
  });

  it("needs the history when a live idle status ends a thread whose run settled before the start", () => {
    const s = new MonitorState(5);
    s.startSubscription();
    s.onSnapshot({ status: { state: "compacting" } });
    expect(s.onEvent(status(6, "idle")).action).toBe("finish");
    expect(s.needsHistory()).toBe(true);
    s.provideHistory("aborted");
    expect(s.finishCode()).toBe(1);
  });

  it("history does not override a reason seen live", () => {
    const s = new MonitorState(5);
    s.startSubscription();
    s.onEvent(settled(6, "done"));
    s.provideHistory("error");
    expect(s.finishCode()).toBe(0);
  });
});

describe("MonitorState across a resubscribe", () => {
  it("treats the new snapshot as the decider", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onEvent(status(1, "running"));
    expect(s.onSnapshot({ status: { state: "running" } })).toEqual({ action: "wait" });
    s.onEvent(other(2));

    s.startSubscription();
    // Replay of what the new subscription sends: a duplicate, then new events, one of them idle.
    expect(s.onEvent(other(2))).toEqual({ action: "drop" });
    expect(s.onEvent(settled(3, "interrupted"))).toEqual({ action: "print" });
    expect(s.onEvent(status(4, "idle"))).toEqual({ action: "print" });
    expect(s.onSnapshot({ status: { state: "idle" } })).toEqual({ action: "finish", code: 1 });
  });

  it("does not let a live-phase status of the old subscription finish a replay", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onSnapshot({ status: { state: "running" } });
    s.startSubscription();
    expect(s.onEvent(status(1, "idle"))).toEqual({ action: "print" });
    expect(s.onSnapshot({ status: { state: "running" } })).toEqual({ action: "wait" });
    expect(s.onEvent(status(2, "idle"))).toEqual({ action: "finish", code: 0 });
  });

  it("a second snapshot that is busy keeps waiting", () => {
    const s = new MonitorState(0);
    s.startSubscription();
    s.onSnapshot({ status: { state: "running" } });
    s.startSubscription();
    expect(s.onSnapshot({ status: { state: "slot" } })).toEqual({ action: "wait" });
  });
});

describe("line formats", () => {
  it("a human line has the time, the thread, the seq, the type and a summary, and no raw newline", () => {
    const n = note(7, "user_message", {
      content: [{ type: "text", text: "first line\nsecond line\r\nthird" }],
    });
    const line = formatLine(n);
    expect(line).toMatch(/^\d\d:\d\d:\d\d\.\d{3} t1 #7 user_message first line$/);
    expect(line).not.toMatch(/[\r\n\u2028\u2029]/u);
  });

  it("never lets content put a newline or control character in the line", () => {
    const lines = [
      formatLine(note(1, "run_settled", { reason: "error", error: "bad\nthing\u2028here\u0007" })),
      formatLine(note(2, "weird\ntype")),
      formatLine(
        note(3, "tool_result", { is_error: false, ms: 3, content: [{ type: "text", text: "\n\nout\nmore" }] }),
      ),
      formatLine(
        note(4, "assistant_message", {
          stop: "tool_use",
          content: [{ type: "tool_call", id: "c", code: '$daemon-native {"name":"sh\\nell","args":{}}' }],
        }),
      ),
    ];
    for (const line of lines) expect(line).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
    expect(lines[2]).toContain("out");
  });

  it("summarises the tool name, the settle reason and the status", () => {
    const call = formatLine(
      note(4, "assistant_message", {
        stop: "tool_use",
        content: [{ type: "tool_call", id: "c1", code: '$daemon-native {"name":"shell","args":{"command":"ls"}}' }],
      }),
    );
    expect(call).toContain("tool shell");
    expect(formatLine(settled(5, "aborted"))).toContain("run_settled aborted");
    expect(formatLine(status(6, "idle"))).toMatch(/status idle$/);
    expect(formatLine(note(8, "future_event"))).toMatch(/#8 future_event$/);
  });

  it("json has the envelope fields only, and keeps any other field but the subscription", () => {
    const withSub = { ...note(3, "status", { status: { state: "idle" } }), subscription: 9, extra: "kept" };
    const parsed = JSON.parse(formatJson(withSub)) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(["thread", "seq", "at_ms", "event", "extra"]);
    expect(parsed["subscription"]).toBeUndefined();
    const plain = JSON.parse(formatJson({ ...note(3, "status"), subscription: 1 })) as Record<string, unknown>;
    expect(Object.keys(plain).sort()).toEqual(["at_ms", "event", "seq", "thread"]);
    expect(formatJson(withSub)).not.toContain("\n");
  });
});

// ---------------------------------------------------------------- real processes

const REPO = fileURLToPath(new URL("../../", import.meta.url));
const CLI = join(REPO, "dist", "cli", "main.js");

/** A single CLI command must exit by itself within this long. */
const CMD_TIMEOUT_MS = 20_000;
const DAEMON_UP_MS = 15_000;
const TEST_MS = 90_000;

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

class DaemonProc {
  stderr = "";
  constructor(
    readonly child: ChildProcess,
    readonly pid: number,
  ) {}
}

/** A CLI process whose output is read as it comes. */
class Proc {
  stdout = "";
  stderr = "";
  readonly child: ChildProcess;
  readonly closed: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  readonly label: string;

  constructor(child: ChildProcess, label: string) {
    this.child = child;
    this.label = label;
    child.stdout?.on("data", (chunk: Buffer) => {
      this.stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      this.stderr += chunk.toString("utf8");
    });
    this.closed = new Promise((resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code, signal) => resolve({ code, signal }));
    });
  }

  /** Complete lines of stdout so far. */
  get lines(): string[] {
    const cut = this.stdout.lastIndexOf("\n");
    return cut < 0 ? [] : this.stdout.slice(0, cut).split("\n");
  }

  /** Waits for the process to exit by itself; kills it and fails at the deadline. */
  async exit(ms = CMD_TIMEOUT_MS): Promise<CliResult> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        reject(new Error(`${this.label} did not exit within ${ms} ms; stdout: ${this.stdout}; stderr: ${this.stderr}`));
      }, ms);
    });
    try {
      const done = await Promise.race([this.closed, timeout]);
      if (done.signal !== null) throw new Error(`${this.label} was killed by ${done.signal}; stderr: ${this.stderr}`);
      return { code: done.code ?? -1, stdout: this.stdout, stderr: this.stderr };
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }
}

interface Ctx {
  home: string;
  gate: string;
  fake: FakeModel;
  daemons: DaemonProc[];
  procs: Proc[];
  extraHomes: string[];
  closers: Array<() => Promise<void>>;
}

const liveDaemons = new Set<DaemonProc>();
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
  throw new Error(`timed out after ${ms} ms waiting for ${label}${last === undefined ? "" : `: ${errText(last)}`}`);
}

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

function spawnCli(ctx: Ctx, args: readonly string[], home = ctx.home): Proc {
  const child = spawn(process.execPath, [CLI, ...args], {
    cwd: ctx.home,
    env: cleanEnv(home),
    stdio: ["ignore", "pipe", "pipe"],
  });
  const proc = new Proc(child, `daemon ${args.join(" ")}`);
  ctx.procs.push(proc);
  return proc;
}

function runCli(ctx: Ctx, args: readonly string[], timeoutMs = CMD_TIMEOUT_MS): Promise<CliResult> {
  return spawnCli(ctx, args).exit(timeoutMs);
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

async function killDaemon(daemon: DaemonProc): Promise<void> {
  try {
    process.kill(-daemon.pid, "SIGKILL");
  } catch {
    // already gone
  }
  await waitFor(`daemon ${daemon.pid} to be gone`, 10_000, () => !isAlive(daemon.pid));
  liveDaemons.delete(daemon);
}

async function threadState(ctx: Ctx, id: string): Promise<string> {
  const r = await runCli(ctx, ["thread", id, "show", "--json"]);
  expect(r.code, r.stderr).toBe(0);
  return (JSON.parse(r.stdout) as { thread: { status: { state: string } } }).thread.status.state;
}

async function waitIdle(ctx: Ctx, id: string): Promise<void> {
  await waitFor(`thread ${id} to be idle`, 15_000, async () => (await threadState(ctx, id)) === "idle");
}

/** A shell command that records its pid, announces it started, then blocks until the test writes go<n>. */
function gated(gate: string, n = 1): string {
  return `echo $$ > ${gate}/pid${n}; touch ${gate}/started${n}; until [ -e ${gate}/go${n} ] || [ ! -d ${gate} ]; do sleep 0.02; done`;
}

function shellCall(id: string, command: string) {
  return { toolCalls: [{ id, name: "shell", arguments: { command } }] };
}

const started = (c: Ctx, n = 1): boolean => existsSync(join(c.gate, `started${n}`));
const release = (c: Ctx, n = 1): void => writeFileSync(join(c.gate, `go${n}`), "");

async function setup(): Promise<Ctx> {
  const home = await mkdtemp("/tmp/daemon-m-");
  const gate = join(home, "gate");
  mkdirSync(gate);
  const fake = await startFakeModel();
  mkdirSync(join(home, ".daemon"), { recursive: true });
  writeFileSync(
    join(home, ".daemon", "config.toml"),
    `default_model = "fake/scripted"\n\n[providers.fake]\nurl = ${JSON.stringify(fake.url)}\n`,
  );
  return { home, gate, fake, daemons: [], procs: [], extraHomes: [], closers: [] };
}

async function teardown(ctx: Ctx): Promise<void> {
  for (let n = 1; n <= 9; n++) {
    try {
      release(ctx, n);
    } catch {
      // the gate dir may be gone
    }
  }
  for (const p of ctx.procs) p.child.kill("SIGKILL");
  for (const close of ctx.closers) {
    try {
      await close();
    } catch {
      // best effort
    }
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
    for (const h of ctx.extraHomes) await rm(h, { recursive: true, force: true });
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

interface LogLine {
  thread: number;
  seq: number;
  at_ms: number;
  event: { type: string };
}

/** The thread's stored log, one parsed object per line. */
function readLog(c: Ctx, id: number): LogLine[] {
  const file = eventsFile(statePaths(c.home), id);
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as LogLine);
}

function jsonLines(stdout: string): LogLine[] {
  return stdout
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as LogLine);
}

/** Checks that human-readable lines are exactly the seqs and types of `expected`, in order. */
function expectHuman(lines: readonly string[], expected: readonly LogLine[]): void {
  const parsed = lines.map((l) => {
    const m = /^\d\d:\d\d:\d\d\.\d{3} t(\d+) #(\d+) (\S+)/.exec(l);
    if (m === null) throw new Error(`not an event line: ${JSON.stringify(l)}`);
    return { thread: Number(m[1]), seq: Number(m[2]), type: m[3] };
  });
  expect(parsed).toEqual(expected.map((e) => ({ thread: e.thread, seq: e.seq, type: e.event.type })));
}

function expectGapless(seqs: readonly number[], first: number): void {
  expect(seqs).toEqual(seqs.map((_, i) => first + i));
}

/** Starts the gated run of thread t1 and waits until its shell has started. */
async function startGatedRun(c: Ctx, extra: Array<ReturnType<typeof shellCall> | { text: string }> = []): Promise<void> {
  c.fake.enqueue(shellCall("c1", gated(c.gate)), ...extra, { text: "all done" });
  const created = await runCli(c, ["new", "wait for the gate"]);
  expect(created.stdout).toBe("t1\n");
  await waitFor("the gated command to start", 15_000, () => started(c));
}

describe("daemon monitor", () => {
  it("attached before the run ends: prints every event, gapless and equal to the log, exits 0", async () => {
    const c = current();
    await startDaemon(c);
    await startGatedRun(c);

    const m = spawnCli(c, ["monitor", "t1", "--json"]);
    await waitFor("the replay on stdout", 15_000, () => m.lines.length >= 4);
    release(c);
    const r = await m.exit();

    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    const log = readLog(c, 1);
    expect(log.length).toBeGreaterThan(6);
    expect(jsonLines(r.stdout)).toEqual(log);
    expectGapless(
      jsonLines(r.stdout).map((e) => e.seq),
      1,
    );
    expect(log.at(-1)?.event.type).toBe("status");
  }, TEST_MS);

  it("human lines carry the same events in the same order", async () => {
    const c = current();
    await startDaemon(c);
    await startGatedRun(c);

    const m = spawnCli(c, ["monitor", "1"]);
    await waitFor("the replay on stdout", 15_000, () => m.lines.length >= 4);
    release(c);
    const r = await m.exit();

    expect(r.code, r.stderr).toBe(0);
    expectHuman(r.stdout.trimEnd().split("\n"), readLog(c, 1));
    expect(r.stdout).toContain("tool shell");
    expect(r.stdout).toContain("run_settled done");
    expect(r.stdout).not.toContain("delta");
  }, TEST_MS);

  it("attached after the run ended: prints the whole log and exits 0 at once", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "hello back" });
    expect((await runCli(c, ["new", "hello"])).stdout).toBe("t1\n");
    await waitIdle(c, "t1");

    const r = await runCli(c, ["monitor", "t1", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(jsonLines(r.stdout)).toEqual(readLog(c, 1));

    const human = await runCli(c, ["monitor", "t1"]);
    expect(human.code, human.stderr).toBe(0);
    expectHuman(human.stdout.trimEnd().split("\n"), readLog(c, 1));
  }, TEST_MS);

  it("--after k prints only the events after k", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "hello back" });
    await runCli(c, ["new", "hello"]);
    await waitIdle(c, "t1");
    const log = readLog(c, 1);
    expect(log.length).toBeGreaterThan(4);

    for (const k of [1, 3, log.length - 1]) {
      const r = await runCli(c, ["monitor", "t1", "--after", String(k), "--json"]);
      expect(r.code, r.stderr).toBe(0);
      expect(jsonLines(r.stdout), `--after ${k}`).toEqual(log.slice(k));
    }
    const atHead = await runCli(c, ["monitor", "t1", "--after", String(log.length)]);
    expect(atHead.code, atHead.stderr).toBe(0);
    expect(atHead.stdout).toBe("");
    const past = await runCli(c, ["monitor", "t1", "--after", String(log.length + 50)]);
    expect(past.code, past.stderr).toBe(0);
    expect(past.stdout).toBe("");
  }, TEST_MS);

  it("--after past a run that settled error still exits 1", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ status: 400 });
    await runCli(c, ["new", "this one fails"]);
    await waitIdle(c, "t1");
    const log = readLog(c, 1);
    const settledAt = log.find((e) => e.event.type === "run_settled");
    expect(settledAt).toBeDefined();
    expect((settledAt?.event as unknown as { reason: string }).reason).toBe("error");

    const full = await runCli(c, ["monitor", "t1"]);
    expect(full.code, full.stderr).toBe(1);

    for (const k of [settledAt?.seq ?? 0, log.length, log.length + 10]) {
      const r = await runCli(c, ["monitor", "t1", "--after", String(k), "--json"]);
      expect(r.code, `--after ${k}: ${r.stderr}`).toBe(1);
      expect(jsonLines(r.stdout), `--after ${k}`).toEqual(log.slice(k));
    }
  }, TEST_MS);

  it("--after past a run that settled done exits 0", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "fine" });
    await runCli(c, ["new", "hello"]);
    await waitIdle(c, "t1");
    const log = readLog(c, 1);
    const r = await runCli(c, ["monitor", "t1", "--after", String(log.length)]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stdout).toBe("");
  }, TEST_MS);

  it("--after in the middle of a running thread still reports the failure of a run that ends later", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gated(c.gate)), { status: 400 });
    await runCli(c, ["new", "block, then fail"]);
    await waitFor("the gated command to start", 15_000, () => started(c));
    const m = spawnCli(c, ["monitor", "t1", "--after", "2", "--json"]);
    await waitFor("some output", 15_000, () => m.lines.length >= 1);
    release(c);
    const r = await m.exit();
    expect(r.code, r.stderr).toBe(1);
    expect(jsonLines(r.stdout)).toEqual(readLog(c, 1).slice(2));
  }, TEST_MS);

  it("a thread that never ran exits 0 at once", async () => {
    const c = current();
    await startDaemon(c);
    const session = await connectDaemon(statePaths(c.home));
    let id: number;
    try {
      id = (await session.client.call("thread.create", { cwd: c.home })).thread.id;
    } finally {
      session.client.close();
    }
    const r = await runCli(c, ["monitor", `t${id}`, "--json"]);
    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    expect(jsonLines(r.stdout)).toEqual(readLog(c, id));
  }, TEST_MS);

  it("--json lines have exactly the four Envelope keys", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "hi" });
    await runCli(c, ["new", "hello"]);
    await waitIdle(c, "t1");
    const r = await runCli(c, ["monitor", "t1", "--json"]);
    expect(r.code, r.stderr).toBe(0);
    const lines = r.stdout.split("\n").filter((l) => l !== "");
    expect(lines.length).toBeGreaterThan(3);
    for (const line of lines) {
      expect(Object.keys(JSON.parse(line) as object).sort()).toEqual(["at_ms", "event", "seq", "thread"]);
    }
  }, TEST_MS);

  it("an unknown thread exits 1 with its message on stderr", async () => {
    const c = current();
    await startDaemon(c);
    const r = await runCli(c, ["monitor", "t99"]);
    expect(r.code).toBe(1);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim()).not.toBe("");
  }, TEST_MS);

  it("an invalid --after, or a bad id, exits 2 as a usage error", async () => {
    const c = current();
    for (const args of [
      ["monitor", "t1", "--after", "abc"],
      ["monitor", "t1", "--after", "1.5"],
      ["monitor", "t1", "--after", "-1"],
      ["monitor", "t1", "--after", "1e3"],
      ["monitor", "t1", "--after", "0x10"],
      ["monitor", "t1", "--after", "99999999999999999999"],
      ["monitor", "t1", "--after"],
      ["monitor"],
      ["monitor", "nope"],
      ["monitor", "t1", "t2"],
    ]) {
      const r = await runCli(c, args);
      expect(r.code, args.join(" ")).toBe(2);
      expect(r.stdout, args.join(" ")).toBe("");
      expect(r.stderr, args.join(" ")).toContain("daemon:");
    }
  }, TEST_MS);

  it("with no daemon it prints the message and exits 2, without retrying", async () => {
    const c = current();
    const started = Date.now();
    const r = await runCli(c, ["monitor", "t1"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim()).toBe(NO_DAEMON_MESSAGE);
    expect(Date.now() - started).toBeLessThan(10_000);
  }, TEST_MS);

  it("exits quietly when stdout is closed (monitor | head -1)", async () => {
    const c = current();
    await startDaemon(c);
    await startGatedRun(c);

    const m = spawnCli(c, ["monitor", "t1"]);
    await waitFor("the first line", 15_000, () => m.lines.length >= 1);
    m.child.stdout?.destroy();
    release(c);
    const r = await m.exit();
    expect(r.code).toBe(0);
    expect(r.stderr).toBe("");
  }, TEST_MS);
});

describe("daemon new --follow", () => {
  it("prints the id first, then the events, and exits 0", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gated(c.gate)), { text: "all done" });

    const f = spawnCli(c, ["new", "--follow", "run a gated command"]);
    await waitFor("the id and some events", 15_000, () => f.lines.length >= 3);
    expect(f.lines[0]).toBe("t1");
    release(c);
    const r = await f.exit();

    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr).toBe("");
    const lines = r.stdout.trimEnd().split("\n");
    expect(lines[0]).toBe("t1");
    expectHuman(lines.slice(1), readLog(c, 1));
  }, TEST_MS);

  it("with --json prints the id line and then Envelope lines", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ text: "hi" });
    const r = await runCli(c, ["new", "--follow", "--json", "hello"]);
    expect(r.code, r.stderr).toBe(0);
    const [first, ...rest] = r.stdout.split("\n").filter((l) => l !== "");
    expect(first).toBe("t1");
    expect(rest.map((l) => JSON.parse(l) as LogLine)).toEqual(readLog(c, 1));
  }, TEST_MS);

  it("exits 1 when the run fails", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue({ status: 400 });
    const r = await runCli(c, ["new", "--follow", "fail please"]);
    expect(r.code, r.stderr).toBe(1);
    expect(r.stdout.startsWith("t1\n")).toBe(true);
    expect(r.stdout).toContain("run_settled error");
  }, TEST_MS);

  it("without a daemon exits 2 and prints no id", async () => {
    const c = current();
    const r = await runCli(c, ["new", "--follow", "hello"]);
    expect(r.code).toBe(2);
    expect(r.stdout).toBe("");
    expect(r.stderr.trim()).toBe(NO_DAEMON_MESSAGE);
  }, TEST_MS);

  it("a SIGKILLed follower does not stop the run, and a new monitor sees everything", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gated(c.gate)), { text: "all done" });

    const f = spawnCli(c, ["new", "--follow", "run a gated command"]);
    await waitFor("the id and some events", 15_000, () => f.lines.length >= 3);
    await waitFor("the gated command to start", 15_000, () => started(c));
    f.child.kill("SIGKILL");
    await f.closed;

    expect(await threadState(c, "t1")).toBe("running");
    release(c);
    await waitIdle(c, "t1");

    const m = await runCli(c, ["monitor", "t1", "--json"]);
    expect(m.code, m.stderr).toBe(0);
    const log = readLog(c, 1);
    expect(jsonLines(m.stdout)).toEqual(log);
    expect(log.some((e) => e.event.type === "run_settled")).toBe(true);
  }, TEST_MS);
});

describe("daemon monitor across a daemon restart", () => {
  it("prints a notice on stderr, adds nothing twice, finishes with 1, and its stdout equals the log", async () => {
    const c = current();
    const first = await startDaemon(c);
    await startGatedRun(c);

    const m = spawnCli(c, ["monitor", "t1", "--json"]);
    await waitFor("the replay on stdout", 15_000, () => m.lines.length >= 4);
    const before = m.lines.length;

    await killDaemon(first);
    await waitFor("the reconnect notice", 15_000, () => m.stderr.includes("reconnecting"));
    // The monitor keeps trying for a while with no daemon at all.
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(m.stdout).not.toContain("reconnecting");
    expect(m.lines.length).toBe(before);

    await startDaemon(c);
    const r = await m.exit(30_000);

    expect(r.code, r.stderr).toBe(1);
    expect(r.stderr.match(/reconnecting/g)).toHaveLength(1);
    const log = readLog(c, 1);
    expect(jsonLines(r.stdout)).toEqual(log);
    expectGapless(
      jsonLines(r.stdout).map((e) => e.seq),
      1,
    );
    expect(log.length).toBeGreaterThan(before);
  }, TEST_MS);

  it("also holds for human lines", async () => {
    const c = current();
    const first = await startDaemon(c);
    await startGatedRun(c);

    const m = spawnCli(c, ["monitor", "t1"]);
    await waitFor("the replay on stdout", 15_000, () => m.lines.length >= 4);
    await killDaemon(first);
    await waitFor("the reconnect notice", 15_000, () => m.stderr.includes("reconnecting"));
    await startDaemon(c);
    const r = await m.exit(30_000);

    expect(r.code, r.stderr).toBe(1);
    expectHuman(r.stdout.trimEnd().split("\n"), readLog(c, 1));
  }, TEST_MS);

  it("a follower started with new --follow survives the restart the same way", async () => {
    const c = current();
    const first = await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gated(c.gate)), { text: "all done" });
    const f = spawnCli(c, ["new", "--follow", "--json", "run a gated command"]);
    await waitFor("the id and some events", 15_000, () => f.lines.length >= 4);
    await killDaemon(first);
    await waitFor("the reconnect notice", 15_000, () => f.stderr.includes("reconnecting"));
    await startDaemon(c);
    const r = await f.exit(30_000);
    expect(r.code, r.stderr).toBe(1);
    const [id, ...rest] = r.stdout.split("\n").filter((l) => l !== "");
    expect(id).toBe("t1");
    expect(rest.map((l) => JSON.parse(l) as LogLine)).toEqual(readLog(c, 1));
  }, TEST_MS);
});

/**
 * A relay between a monitor and the real daemon socket, which can cut every connection while the
 * daemon and its run stay up. This gives reconnects in a row with a thread that is still busy.
 */
class Relay {
  readonly sockets = new Set<Socket>();
  connections = 0;
  readonly #server: Server;

  private constructor(server: Server) {
    this.#server = server;
  }

  static async start(listenAt: string, target: string): Promise<Relay> {
    mkdirSync(dirname(listenAt), { recursive: true });
    const relay = new Relay(
      createServer((client) => {
        relay.connections++;
        const upstream = createConnection(target);
        relay.sockets.add(client);
        relay.sockets.add(upstream);
        const stop = (): void => {
          client.destroy();
          upstream.destroy();
          relay.sockets.delete(client);
          relay.sockets.delete(upstream);
        };
        client.on("error", stop).on("close", stop);
        upstream.on("error", stop).on("close", stop);
        client.pipe(upstream);
        upstream.pipe(client);
      }),
    );
    await new Promise<void>((resolve, reject) => {
      relay.#server.once("error", reject);
      relay.#server.listen(listenAt, () => resolve());
    });
    return relay;
  }

  cut(): void {
    for (const s of [...this.sockets]) s.destroy();
  }

  close(): Promise<void> {
    this.cut();
    return new Promise((resolve) => this.#server.close(() => resolve()));
  }
}

describe("daemon monitor across several dropped connections", () => {
  it("reconnects again and again while the run goes on, with no gap and no duplicate", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue(
      shellCall("c1", gated(c.gate, 1)),
      shellCall("c2", gated(c.gate, 2)),
      shellCall("c3", gated(c.gate, 3)),
      { text: "all done" },
    );
    expect((await runCli(c, ["new", "three gated commands"])).stdout).toBe("t1\n");
    await waitFor("the first gated command", 15_000, () => started(c, 1));

    const relayHome = await mkdtemp("/tmp/daemon-m-");
    c.extraHomes.push(relayHome);
    const relay = await Relay.start(statePaths(relayHome).socket, statePaths(c.home).socket);
    c.closers.push(() => relay.close());

    const m = spawnCli(c, ["monitor", "t1", "--json"], relayHome);
    await waitFor("the replay on stdout", 15_000, () => m.lines.length >= 4);

    for (let n = 1; n <= 3; n++) {
      const connections = relay.connections;
      relay.cut();
      relay.cut();
      await waitFor(`reconnect ${n}`, 15_000, () => relay.connections > connections && relay.sockets.size >= 2);
      await waitFor(`gated command ${n}`, 15_000, () => started(c, n));
      release(c, n);
      if (n < 3) await waitFor(`gated command ${n + 1}`, 15_000, () => started(c, n + 1));
    }
    const r = await m.exit(30_000);

    expect(r.code, r.stderr).toBe(0);
    expect(r.stderr.match(/reconnecting/g)?.length ?? 0).toBeGreaterThanOrEqual(3);
    expect(r.stdout).not.toContain("reconnecting");
    const log = readLog(c, 1);
    expect(jsonLines(r.stdout)).toEqual(log);
    expectGapless(
      jsonLines(r.stdout).map((e) => e.seq),
      1,
    );
  }, TEST_MS);

  it("many cuts in quick succession still print each event once", async () => {
    const c = current();
    await startDaemon(c);
    c.fake.enqueue(shellCall("c1", gated(c.gate, 1)), { text: "all done" });
    await runCli(c, ["new", "one gated command"]);
    await waitFor("the gated command", 15_000, () => started(c, 1));

    const relayHome = await mkdtemp("/tmp/daemon-m-");
    c.extraHomes.push(relayHome);
    const relay = await Relay.start(statePaths(relayHome).socket, statePaths(c.home).socket);
    c.closers.push(() => relay.close());
    const m = spawnCli(c, ["monitor", "t1", "--json"], relayHome);
    await waitFor("the replay on stdout", 15_000, () => m.lines.length >= 4);

    for (let i = 0; i < 6; i++) {
      const connections = relay.connections;
      relay.cut();
      await waitFor(`reconnect ${i + 1}`, 15_000, () => relay.connections > connections);
    }
    release(c, 1);
    const r = await m.exit(30_000);
    expect(r.code, r.stderr).toBe(0);
    expect(jsonLines(r.stdout)).toEqual(readLog(c, 1));
  }, TEST_MS);
});

describe("monitor() in process", () => {
  it("gives exit 2 within its deadline when the daemon never comes back", async () => {
    const c = current();
    const first = await startDaemon(c);
    await startGatedRun(c);

    const out: string[] = [];
    const err: string[] = [];
    const reconnectMs = 700;
    const run = monitor(
      statePaths(c.home),
      { thread: 1, after: 0, json: true, reconnectMs },
      { out: (l) => out.push(l), err: (l) => err.push(l) },
    );
    await waitFor("the replay", 15_000, () => out.length >= 4);
    const printed = out.length;

    await killDaemon(first);
    const killedAt = Date.now();
    const code = await Promise.race([
      run,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error("monitor() did not give up")), 10_000)),
    ]);
    const took = Date.now() - killedAt;

    expect(code).toBe(2);
    expect(took).toBeLessThan(reconnectMs + 3_000);
    expect(out.length).toBe(printed);
    expect(err.filter((l) => l.includes("lost the connection"))).toHaveLength(1);
    expect(err.at(-1)).toContain("gave up");
  }, TEST_MS);

  it("T-G3d. its reconnect window is on the monotonic clock: with the wall clock moved an hour ahead as it says it lost the connection, it still tries for the whole window, then gives up with exit 2", async () => {
    const c = current();
    const first = await startDaemon(c);
    await startGatedRun(c);

    const out: string[] = [];
    const err: string[] = [];
    const reconnectMs = 1500;
    // The monitor takes the moment it lost the connection before it prints that line, and this test
    // takes its own in the line's callback, a little later. The monitor's last try passes the window
    // by under 1 ms, so under load the test can measure a little less than the window. The bound
    // allows 50 ms for that, and stays far above the about 100 ms after which a window on the wall
    // clock gave up.
    const marginMs = 50;
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    let lostAt: number | null = null;
    let gaveUpAt: number | null = null;
    // Every wait of this test from the kill on is on the monotonic clock: none reads the moved one.
    const until = async (label: string, ms: number, pred: () => boolean): Promise<void> => {
      const end = performance.now() + ms;
      while (!pred()) {
        if (performance.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${label}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    try {
      const run = monitor(
        statePaths(c.home),
        { thread: 1, after: 0, json: true, reconnectMs },
        {
          out: (l) => out.push(l),
          err: (l) => {
            err.push(l);
            if (l.includes("lost the connection") && lostAt === null) {
              // It has taken the time it lost the connection: the wall clock jumps an hour ahead.
              lostAt = performance.now();
              moved = vi.spyOn(Date, "now").mockImplementation(() => wall() + 60 * 60_000);
            }
            if (l.includes("gave up")) gaveUpAt = performance.now();
          },
        },
      );
      await waitFor("the replay", 15_000, () => out.length >= 4);
      const printed = out.length;

      // The daemon goes for good, killed as killDaemon does, and waited for on the monotonic clock.
      process.kill(-first.pid, "SIGKILL");
      await until(`daemon ${first.pid} to be gone`, 10_000, () => !isAlive(first.pid));
      liveDaemons.delete(first);
      const code = await Promise.race([
        run,
        new Promise<never>((_, reject) => setTimeout(() => reject(new Error("monitor() did not give up")), 20_000)),
      ]);

      expect(code).toBe(2);
      expect(out.length).toBe(printed);
      expect(err.filter((l) => l.includes("lost the connection"))).toHaveLength(1);
      expect(err.at(-1)).toContain("gave up");
      expect(lostAt).not.toBeNull();
      expect(gaveUpAt).not.toBeNull();
      // On the monotonic clock, from the line that says it lost the connection: the whole window,
      // less the margin.
      expect(gaveUpAt! - lostAt!).toBeGreaterThanOrEqual(reconnectMs - marginMs);
      expect(gaveUpAt! - lostAt!).toBeLessThan(reconnectMs + 3_000);
    } finally {
      moved?.mockRestore();
    }
  }, TEST_MS);

  it("exits 2 with the no-daemon message on the first connect, without retrying", async () => {
    const c = current();
    const err: string[] = [];
    const t0 = Date.now();
    const code = await monitor(
      statePaths(c.home),
      { thread: 1, after: 0, json: false, reconnectMs: 5_000 },
      { out: () => undefined, err: (l) => err.push(l) },
    );
    expect(code).toBe(2);
    expect(err).toEqual([NO_DAEMON_MESSAGE]);
    expect(Date.now() - t0).toBeLessThan(2_000);
  });

  it("retries a missing daemon after a drop, and continues when it returns", async () => {
    const c = current();
    const first = await startDaemon(c);
    await startGatedRun(c);

    const out: string[] = [];
    const err: string[] = [];
    const run = monitor(
      statePaths(c.home),
      { thread: 1, after: 0, json: true, reconnectMs: 20_000 },
      { out: (l) => out.push(l), err: (l) => err.push(l) },
    );
    await waitFor("the replay", 15_000, () => out.length >= 4);
    await killDaemon(first);
    await waitFor("the notice", 5_000, () => err.length >= 1);
    await startDaemon(c);
    const code = await run;

    expect(code).toBe(1);
    expect(err.filter((l) => l.includes("lost the connection"))).toHaveLength(1);
    expect(out.map((l) => JSON.parse(l) as LogLine)).toEqual(readLog(c, 1));
  }, TEST_MS);
});
