import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { startFakeModel } from "./fake-model.js";
import type { FakeModel } from "./fake-model.js";

/** Repo root, resolved from this file (test/helpers/harness.ts). */
export const REPO_ROOT = fileURLToPath(new URL("../../", import.meta.url));
/** The system under test. Run with process.execPath. */
export const CLI_PATH = join(REPO_ROOT, "dist", "cli", "main.js");

export interface EventLike {
  type: string;
  [key: string]: unknown;
}

export interface Envelope {
  thread: number;
  seq: number;
  at_ms: number;
  event: EventLike;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function tail(lines: readonly string[], n: number): string {
  return lines.slice(-n).join("\n");
}

// ---------------------------------------------------------------------------
// Process tracking
// ---------------------------------------------------------------------------

const allChildren = new Set<Child>();
const liveEnvs = new Set<TestEnv>();

// Last-resort safety net: if the test runner dies, do not leave processes behind.
process.once("exit", () => {
  for (const c of allChildren) c.killNow();
  for (const env of liveEnvs) env.killGatePids();
});

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface RunResult extends ExitInfo {
  stdout: string[];
  stderr: string[];
}

/** A spawned `node dist/cli/main.js ...` process (or another CLI's) with live line buffers. */
export class Child {
  /** Live stdout lines; grows while the process runs. */
  readonly stdout: string[] = [];
  /** Live stderr lines; grows while the process runs. */
  readonly stderr: string[] = [];
  readonly label: string;
  readonly pid: number;
  private readonly proc: ChildProcess;
  private readonly detached: boolean;
  private spawnError: Error | undefined;
  private readonly exitPromise: Promise<void>;

  constructor(args: string[], home: string, detached: boolean, cli: string = CLI_PATH) {
    this.label = `daemon ${args.join(" ")}`;
    this.detached = detached;
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
      HOME: home,
    };
    this.proc = spawn(process.execPath, [cli, ...args], {
      cwd: home,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
    });
    if (this.proc.pid === undefined) {
      throw new Error(`failed to spawn ${this.label}`);
    }
    this.pid = this.proc.pid;
    collectLines(this.proc.stdout, this.stdout);
    collectLines(this.proc.stderr, this.stderr);
    this.exitPromise = new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (!done) {
          done = true;
          resolve();
        }
      };
      // 'close' means stdio is drained; if a grandchild keeps a pipe open, stop waiting soon after 'exit'.
      this.proc.once("close", finish);
      this.proc.once("exit", () => setTimeout(finish, 300));
      this.proc.once("error", (err: Error) => {
        this.spawnError = err;
        this.stderr.push(`spawn error: ${err.message}`);
        finish();
      });
    });
    allChildren.add(this);
  }

  get exitCode(): number | null {
    return this.proc.exitCode;
  }

  get signalCode(): NodeJS.Signals | null {
    return this.proc.signalCode;
  }

  /** True once the process has terminated (exit code or signal recorded). */
  get exited(): boolean {
    return this.proc.exitCode !== null || this.proc.signalCode !== null || this.spawnError !== undefined;
  }

  sendSignal(signal: NodeJS.Signals): void {
    try {
      this.proc.kill(signal);
    } catch {
      // already gone
    }
  }

  /** Wait for exit (and for its stdout/stderr to drain). Rejects on timeout; does not kill. */
  async waitForExit(timeoutMs: number, label = this.label): Promise<ExitInfo> {
    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(
          new Error(
            `timed out after ${timeoutMs}ms waiting for exit of ${label} (pid ${this.pid})\n` +
              `stderr tail:\n${tail(this.stderr, 15)}\nstdout tail:\n${tail(this.stdout, 5)}`,
          ),
        );
      }, timeoutMs);
    });
    try {
      await Promise.race([this.exitPromise, timeout]);
    } finally {
      if (timer) clearTimeout(timer);
    }
    return { code: this.exitCode, signal: this.signalCode };
  }

  /** SIGKILL the process and, if it was spawned detached, its whole process group. */
  killNow(): void {
    if (this.detached) {
      try {
        process.kill(-this.pid, "SIGKILL");
      } catch {
        // group already gone
      }
    }
    try {
      this.proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }
}

function collectLines(stream: Readable | null, sink: string[]): void {
  if (!stream) return;
  let partial = "";
  stream.setEncoding("utf8");
  stream.on("data", (chunk: string) => {
    partial += chunk;
    let i = partial.indexOf("\n");
    while (i >= 0) {
      sink.push(partial.slice(0, i));
      partial = partial.slice(i + 1);
      i = partial.indexOf("\n");
    }
  });
  stream.on("end", () => {
    if (partial.length > 0) sink.push(partial);
    partial = "";
  });
  stream.on("error", () => undefined);
}

// ---------------------------------------------------------------------------
// waitFor
// ---------------------------------------------------------------------------

function diagnostics(): string {
  const parts: string[] = [];
  for (const env of liveEnvs) {
    const logPath = join(env.stateDir, "daemon.log");
    if (existsSync(logPath)) {
      const lines = readFileSync(logPath, "utf8").split("\n").filter((l) => l.length > 0);
      parts.push(`--- tail of ${logPath} ---\n${tail(lines, 20)}`);
    } else {
      parts.push(`--- no daemon.log at ${logPath} ---`);
    }
  }
  for (const c of allChildren) {
    const state = c.exited ? `exited code=${String(c.exitCode)} signal=${String(c.signalCode)}` : "running";
    parts.push(`--- ${c.label} (pid ${c.pid}, ${state}) stderr tail ---\n${tail(c.stderr, 10)}`);
  }
  return parts.join("\n");
}

/**
 * Poll `condition` every 10 ms. A condition may throw to fail fast.
 * On timeout (or a throw) the error carries the label plus daemon.log and child stderr diagnostics.
 */
export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  timeoutMs: number,
  label: string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    let ok: boolean;
    try {
      ok = await condition();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`waiting for ${label}: ${msg}\n${diagnostics()}`, { cause: err });
    }
    if (ok) return;
    if (Date.now() >= deadline) {
      throw new Error(`timed out after ${timeoutMs}ms waiting for: ${label}\n${diagnostics()}`);
    }
    await sleep(10);
  }
}

/** Wait until `child` has printed at least `n` stdout lines; fails at once if it exits first. */
export async function waitForLines(child: Child, n: number, timeoutMs: number, label: string): Promise<void> {
  await waitFor(
    async () => {
      if (child.stdout.length >= n) return true;
      if (child.exited) {
        await child.waitForExit(1000);
        if (child.stdout.length >= n) return true;
        throw new Error(
          `${child.label} exited (code=${String(child.exitCode)} signal=${String(child.signalCode)}) ` +
            `after ${child.stdout.length} stdout line(s), wanted ${n}. stderr:\n${tail(child.stderr, 15)}`,
        );
      }
      return false;
    },
    timeoutMs,
    label,
  );
}

// ---------------------------------------------------------------------------
// Gates
// ---------------------------------------------------------------------------

/** The slow-tool shell command from SPEC section 13, with paths filled in. */
export function slowCommand(gatesDir: string, name: string): string {
  const g = gatesDir;
  const n = name;
  return `echo $$ > ${g}/pid-${n}; touch ${g}/started-${n}; until [ -e ${g}/go-${n} ]; do sleep 0.02; done; echo done-${n}`;
}

export function gatePath(gatesDir: string, kind: "pid" | "started" | "go", name: string): string {
  return join(gatesDir, `${kind}-${name}`);
}

export function gateExists(gatesDir: string, kind: "pid" | "started" | "go", name: string): boolean {
  return existsSync(gatePath(gatesDir, kind, name));
}

export function releaseGate(gatesDir: string, name: string): void {
  writeFileSync(gatePath(gatesDir, "go", name), "");
}

export function readGatePid(gatesDir: string, name: string): number {
  const pid = Number(readFileSync(gatePath(gatesDir, "pid", name), "utf8").trim());
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`pid-${name} does not hold a pid`);
  return pid;
}

// ---------------------------------------------------------------------------
// Logs and processes
// ---------------------------------------------------------------------------

/** "t3" or "3" or 3 to 3. */
export function parseThreadId(value: string | number | undefined): number {
  if (typeof value === "number") return value;
  const m = /^t?(\d+)$/.exec((value ?? "").trim());
  if (!m) throw new Error(`expected a thread id like t1, got ${JSON.stringify(value)}`);
  return Number(m[1] ?? "NaN");
}

export function threadDir(home: string, threadId: string | number): string {
  return join(home, ".local", "state", "daemon-harness", "threads", `t${parseThreadId(threadId)}`);
}

export interface LogFile {
  path: string;
  raw: string;
  bytes: Buffer;
  endsWithNewline: boolean;
  lines: Envelope[];
}

/** Read and parse threads/t<id>/events.jsonl. Throws, naming the line, if any line is not valid JSON. */
export function readLog(home: string, threadId: string | number): LogFile {
  const path = join(threadDir(home, threadId), "events.jsonl");
  const bytes = readFileSync(path);
  const raw = bytes.toString("utf8");
  const parts = raw.split("\n");
  if (parts[parts.length - 1] === "") parts.pop();
  return {
    path,
    raw,
    bytes,
    endsWithNewline: raw.endsWith("\n"),
    lines: parts.map((line, i) => parseJsonLine(line, `${path} line ${i + 1}`)),
  };
}

export function parseJsonLine(line: string, where: string): Envelope {
  try {
    return JSON.parse(line) as Envelope;
  } catch (err) {
    throw new Error(`${where} is not valid JSON: ${JSON.stringify(line.slice(0, 120))} (${String(err)})`);
  }
}

/** Parse stdout lines of `--json` output into envelopes; any non-JSON line is an error. */
export function parseEnvelopes(lines: readonly string[], where: string): Envelope[] {
  return lines.map((line, i) => parseJsonLine(line, `${where} stdout line ${i + 1}`));
}

/** How long `TestEnv.killHomeProcesses` keeps looking for processes of its home. */
const HOME_KILL_MS = 2000;

/**
 * Every process of this user, but this one, whose environment holds exactly `HOME=<home>` (Linux: it
 * reads /proc; elsewhere none). A process that cannot be read is skipped, and so is a zombie, whose
 * environment is gone: it runs nothing.
 */
export function processesWithHome(home: string): number[] {
  if (process.platform !== "linux") return [];
  const entry = `HOME=${home}`;
  const uid = process.getuid?.();
  let names: string[];
  try {
    names = readdirSync("/proc");
  } catch {
    return [];
  }
  const out: number[] = [];
  for (const name of names) {
    if (!/^\d+$/.test(name) || Number(name) === process.pid) continue;
    try {
      if (uid !== undefined && statSync(`/proc/${name}`).uid !== uid) continue;
      if (readFileSync(`/proc/${name}/environ`, "latin1").split("\0").includes(entry)) out.push(Number(name));
    } catch {
      // gone, or not ours to read
    }
  }
  return out;
}

/**
 * process.kill(pid, 0), plus: on Linux a zombie (state Z) whose parent never reaped it counts as dead,
 * because it no longer runs or holds anything.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (stat.slice(close + 2, close + 3) === "Z") return false;
  } catch {
    // /proc unavailable or process just vanished
  }
  return true;
}

// ---------------------------------------------------------------------------
// Test environment
// ---------------------------------------------------------------------------

export function assertLoopbackUrl(url: string): void {
  let host: string;
  try {
    host = new URL(url).hostname;
  } catch {
    throw new Error(`refusing model url that does not parse: ${url}`);
  }
  if (host !== "127.0.0.1") throw new Error(`refusing model url not on 127.0.0.1: ${url}`);
}

export class TestEnv {
  readonly home: string;
  readonly workDir: string;
  readonly gatesDir: string;
  readonly stateDir: string;
  readonly fake: FakeModel;
  /** The CLI every command runs: the repository's `dist/cli/main.js` unless `createEnv` was given another. */
  readonly cli: string;
  private readonly children: Child[] = [];

  constructor(home: string, workDir: string, gatesDir: string, fake: FakeModel, cli: string = CLI_PATH) {
    this.home = home;
    this.workDir = workDir;
    this.gatesDir = gatesDir;
    this.fake = fake;
    this.cli = cli;
    this.stateDir = join(home, ".local", "state", "daemon-harness");
    liveEnvs.add(this);
  }

  /** Spawn `node <cli> <args>` with an environment of only PATH and HOME. */
  spawn(args: string[], opts: { detached?: boolean } = {}): Child {
    const child = new Child(args, this.home, opts.detached ?? false, this.cli);
    this.children.push(child);
    return child;
  }

  /** Spawn, wait for exit, collect output. Kills the child and throws on timeout. */
  async run(args: string[], timeoutMs = 15_000): Promise<RunResult> {
    const child = this.spawn(args);
    try {
      const exit = await child.waitForExit(timeoutMs);
      return { ...exit, stdout: child.stdout, stderr: child.stderr };
    } catch (err) {
      child.killNow();
      throw err;
    }
  }

  /**
   * Spawn `daemon daemon run` detached, then poll `daemon daemon status --json` until it answers.
   * If the daemon process exits first, throws at once with its stderr.
   */
  async startDaemon(timeoutMs = 10_000): Promise<Child> {
    const daemon = this.spawn(["daemon", "run"], { detached: true });
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      if (daemon.exited) await this.failEarlyExit(daemon);
      const status = await this.run(["daemon", "status", "--json"], 5_000);
      if (daemon.exited) await this.failEarlyExit(daemon);
      if (status.code === 0) {
        try {
          const parsed: unknown = JSON.parse(status.stdout.join("\n"));
          if (typeof parsed === "object" && parsed !== null) return daemon;
        } catch {
          // not an answer yet
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `daemon did not answer 'daemon status --json' within ${timeoutMs}ms ` +
            `(last status exit=${String(status.code)}, stderr: ${tail(status.stderr, 5)})\n${diagnostics()}`,
        );
      }
      await sleep(25);
    }
  }

  private async failEarlyExit(daemon: Child): Promise<never> {
    await daemon.waitForExit(1000).catch(() => undefined);
    throw new Error(
      `daemon process exited before it answered: ${daemon.label} ` +
        `(code=${String(daemon.exitCode)} signal=${String(daemon.signalCode)}). ` +
        `Is ${this.cli} built?\n` +
        `daemon stderr:\n${daemon.stderr.join("\n") || "(empty)"}\n` +
        `daemon stdout:\n${daemon.stdout.join("\n") || "(empty)"}`,
    );
  }

  /** SIGKILL every process whose pid a slow command recorded in the gates dir. */
  killGatePids(): void {
    let names: string[];
    try {
      names = readdirSync(this.gatesDir);
    } catch {
      return;
    }
    for (const name of names) {
      if (!name.startsWith("pid-")) continue;
      let pid: number;
      try {
        pid = Number(readFileSync(join(this.gatesDir, name), "utf8").trim());
      } catch {
        continue;
      }
      if (!Number.isInteger(pid) || pid <= 1 || !isProcessAlive(pid)) continue;
      for (const target of [-pid, pid]) {
        try {
          process.kill(target, "SIGKILL");
        } catch {
          // gone or not a group leader
        }
      }
    }
  }

  /**
   * SIGKILLs every process of this user whose environment holds exactly `HOME=<this home>`: what the
   * env started that no child tracks, such as a daemon its CLI started detached (`daemon daemon
   * restart`, `upgrade`) and what that daemon started. It reads /proc and asks no socket, so a daemon
   * that is wedged or mid-exec goes too. It looks again until none is left or `HOME_KILL_MS` pass,
   * since one may fork meanwhile. A process it cannot read is skipped.
   */
  async killHomeProcesses(): Promise<void> {
    const end = performance.now() + HOME_KILL_MS;
    for (;;) {
      const left = processesWithHome(this.home);
      if (left.length === 0) return;
      for (const pid of left) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone, or not ours to signal
        }
      }
      if (performance.now() >= end) return;
      await sleep(20);
    }
  }

  /**
   * SIGKILL everything still tracked (daemon process groups included), then every other process of
   * this home (`killHomeProcesses`), close the fake, remove HOME.
   */
  async teardown(): Promise<void> {
    for (const c of this.children) c.killNow();
    this.killGatePids();
    await Promise.all(this.children.map((c) => c.waitForExit(3000).catch(() => undefined)));
    this.killGatePids();
    await this.killHomeProcesses();
    for (const c of this.children) allChildren.delete(c);
    liveEnvs.delete(this);
    await this.fake.close().catch(() => undefined);
    await rm(this.home, { recursive: true, force: true });
  }
}

/**
 * Create the temp HOME, config, work and gates dirs, and the fake model server. `cli` names another
 * built CLI for every command to run (a scratch copy's `dist/cli/main.js`).
 */
export async function createEnv(opts: { cli?: string } = {}): Promise<TestEnv> {
  const fake = await startFakeModel();
  let home: string | undefined;
  try {
    assertLoopbackUrl(fake.url);
    // Literally /tmp, not os.tmpdir(): the socket path must stay under 108 bytes.
    home = await mkdtemp("/tmp/daemon-");
    const workDir = join(home, "work");
    const gatesDir = join(home, "gates");
    await mkdir(workDir, { recursive: true });
    await mkdir(gatesDir, { recursive: true });
    await mkdir(join(home, ".daemon"), { recursive: true });
    writeFileSync(
      join(home, ".daemon", "config.toml"),
      `default_model = "fake/scripted"\n\n[providers.fake]\nurl = ${JSON.stringify(fake.url)}\n`,
    );
    return new TestEnv(home, workDir, gatesDir, fake, opts.cli);
  } catch (err) {
    await fake.close().catch(() => undefined);
    if (home) await rm(home, { recursive: true, force: true }).catch(() => undefined);
    throw err;
  }
}
