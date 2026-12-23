/**
 * The CLI commands (SPEC section 11). Each returns its exit code and prints only through `Output`.
 * Exit codes: 0 fine, 1 refused or failed, 2 usage or the daemon cannot be reached.
 */
import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { StatePaths } from "../paths.js";
import { formatThreadId, type ThreadId } from "../proto/ids.js";
import { RpcError } from "../rpc/error.js";
import type { RpcClient } from "../rpc/client.js";
import { buildString } from "../version.js";
import { isService, startService } from "./service.js";
import { NO_DAEMON_MESSAGE, NoDaemon, connectDaemon, type Session } from "./connect.js";

export interface Output {
  out(line: string): void;
  err(line: string): void;
}

/** How long `daemon stop` waits for the connection to close. */
const STOP_WAIT_MS = 15_000;
/** After the connection has closed, how long to wait for the process itself to be gone. */
const PROCESS_GONE_WAIT_MS = 2_000;
/** How long `daemon restart` waits for the daemon it started to answer, and how often it tries. */
const START_WAIT_MS = 15_000;
const START_RETRY_MS = 100;
/** How long `daemon upgrade` waits for the members in a run by default (`--wait`), in seconds. */
export const UPGRADE_WAIT_S = 1_800;
/** How often `daemon upgrade` reads the daemon's status while it waits for the members. */
const UPGRADE_POLL_MS = 2_000;
/** How often `daemon upgrade` looks for the daemon that replaced the old one. */
const UPGRADE_LOOK_MS = 100;
/** How long no daemon must answer, in a row, before `daemon upgrade` starts one itself. */
const UPGRADE_GONE_GRACE_MS = 1_500;
/** When that daemon exits first: how many of the log's last lines are shown, from how much of its end. */
const LOG_LINES = 8;
const LOG_TAIL_BYTES = 64 * 1024;
/** This CLI's own entry point: `daemon restart` starts the daemon with it. */
/** The script a daemon is started from. */
export const CLI_MAIN = fileURLToPath(new URL("./main.js", import.meta.url));

export function describeError(err: unknown): string {
  if (err instanceof RpcError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connects, runs `body` with the session, and closes the client afterwards so the event loop can end.
 * `noDaemonExit` is the exit code when no daemon answers (1 for `daemon status`, 2 for the rest).
 */
export async function withDaemon(
  paths: StatePaths,
  output: Output,
  noDaemonExit: number,
  body: (session: Session) => Promise<number>,
): Promise<number> {
  let session: Session;
  try {
    session = await connectDaemon(paths);
  } catch (err) {
    if (err instanceof NoDaemon) {
      output.err(NO_DAEMON_MESSAGE);
      return noDaemonExit;
    }
    output.err(`daemon: cannot reach the daemon: ${describeError(err)}`);
    return 2;
  }
  try {
    return await body(session);
  } catch (err) {
    output.err(describeError(err));
    return 1;
  } finally {
    session.client.close();
  }
}

/** Resolves with true once the client's connection has closed, false if `ms` pass first. */
function waitClosed(client: RpcClient, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), Math.max(0, ms));
    client.onClose(() => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

/** A process that has exited and is not yet reaped (a zombie) holds nothing: it counts as gone. */
function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return true; // ESRCH: gone (or not ours to signal, which is as good here)
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "latin1");
    return stat.slice(stat.lastIndexOf(")") + 2, stat.lastIndexOf(")") + 3) === "Z";
  } catch {
    return false;
  }
}

/** Polls until the process no longer exists, or `ms` pass on the monotonic clock. Resolves true once it is gone. */
async function waitProcessGone(pid: number, ms: number): Promise<boolean> {
  if (!(pid > 0)) return true;
  const deadline = performance.now() + ms;
  for (;;) {
    if (processGone(pid)) return true;
    if (performance.now() >= deadline) return false;
    await delay(20);
  }
}

export interface DaemonStatusOptions {
  paths: StatePaths;
  json: boolean;
}

/**
 * `daemon daemon status`: the daemon.status fields plus the pid from initialize. The `build:` line
 * says so when the daemon runs another build than this CLI's.
 */
export async function daemonStatus(opts: DaemonStatusOptions, output: Output): Promise<number> {
  return withDaemon(opts.paths, output, 1, async ({ client, daemon }) => {
    const status = await client.call("daemon.status", {});
    const fields = { ...status, pid: daemon.pid };
    if (opts.json) {
      output.out(JSON.stringify(fields));
    } else {
      const ours = buildString();
      for (const [key, value] of Object.entries(fields)) {
        const differs = key === "build" && value !== ours ? ` · differs from this CLI (${ours}); run \`daemon daemon upgrade\`` : "";
        output.out(`${key}: ${String(value)}${differs}`);
      }
    }
    return 0;
  });
}

export interface DaemonStopOptions {
  paths: StatePaths;
  force: boolean;
}

/** `daemon daemon stop`: refuses while runs are active unless forced; returns once the daemon is gone. */
export async function daemonStop(opts: DaemonStopOptions, output: Output): Promise<number> {
  return withDaemon(opts.paths, output, 2, async ({ client, daemon }) => {
    const status = await client.call("daemon.status", {});
    if (status.running > 0 && !opts.force) {
      output.err(
        `${status.running} run(s) active; stop them anyway with: daemon daemon stop --force`,
      );
      return 1;
    }
    try {
      await client.call("daemon.shutdown", { force: opts.force });
    } catch (err) {
      // The daemon drops the connection as it goes: that is the success we are waiting for.
      if (!client.isClosed) throw err;
    }
    const closed = await waitClosed(client, STOP_WAIT_MS);
    if (!closed) {
      output.err(`daemon did not stop within ${STOP_WAIT_MS / 1000} s`);
      return 1;
    }
    await waitProcessGone(daemon.pid, PROCESS_GONE_WAIT_MS);
    output.out("daemon stopped");
    return 0;
  });
}

export interface DaemonRestartOptions {
  paths: StatePaths;
  force: boolean;
  /** The program that runs this CLI, and the arguments before `daemon run`. Default: this Node and this CLI. */
  command?: { program: string; args: string[] };
}

/**
 * `daemon daemon restart`: stops the daemon at once, waits until its process is gone, and starts a
 * new one in the background: a session of its own, its output appended to daemon.log. It returns
 * once the new one answers, or with the last lines of the log when it exits first. A daemon that is
 * the systemd service (`daemon setup service`) is started again as the service.
 *
 * It waits for nobody: while a thread's run (`daemon new`) is active, or a member is in a run, it is
 * refused unless forced. `daemon daemon upgrade` is the one that waits for the members. The daemon
 * leaves the note of what it cut, and the new one tells each member it names.
 */
export async function daemonRestart(opts: DaemonRestartOptions, output: Output): Promise<number> {
  let service = false;
  const stopped = await withDaemon(opts.paths, output, 2, async ({ client, daemon }) => {
    const status = await client.call("daemon.status", {});
    const threads = Math.max(0, status.running - status.members_working);
    if (threads > 0 && !opts.force) {
      output.err(`${threads} run(s) active; a restart interrupts them. Use --force to restart anyway (daemon daemon restart --force), or wait for them`);
      return 1;
    }
    if (status.members_working > 0 && !opts.force) {
      output.err(`${status.members_working} member(s) working; a restart interrupts them. Use --force to restart anyway, or \`daemon daemon upgrade\` to wait for them`);
      return 1;
    }
    service = isService(opts.paths, daemon.pid);
    try {
      await client.call("daemon.shutdown", { force: true, reason: "restart" });
    } catch (err) {
      // The daemon drops the connection as it goes: that is the success we are waiting for.
      if (!client.isClosed) throw err;
    }
    if (!(await waitClosed(client, STOP_WAIT_MS)) || !(await waitProcessGone(daemon.pid, STOP_WAIT_MS))) {
      output.err("the old daemon is still shutting down; run daemon daemon restart again in a moment");
      return 1;
    }
    return 0;
  });
  return stopped !== 0 ? stopped : startDaemon({ ...opts, service }, output, "restarted");
}

export interface DaemonUpgradeOptions {
  paths: StatePaths;
  /** Cut the members' runs instead of waiting for them, and do not refuse for a thread's run. */
  now: boolean;
  /** How long to wait for the members, in seconds. */
  waitS: number;
  /** Upgrade even when the daemon runs this CLI's build. */
  always: boolean;
  /** As `DaemonRestartOptions.command`, for the daemon this starts when none comes back by itself. */
  command?: { program: string; args: string[] };
}

/**
 * `daemon daemon upgrade`: has the daemon start again in place, from what its files hold now, with
 * the same pid. Unless `--now`, it first waits here, in the CLI, for the members in a run to settle,
 * reading the daemon's status every `UPGRADE_POLL_MS` for up to `--wait` seconds, and it is refused
 * while a thread's run is active: before the wait, and in the last status the wait read. The gap
 * between that read and the shutdown stays, as for a member that starts in it. A thread's run that
 * starts and ends within the wait is not seen. The daemon itself does not wait: the CLI asks for a forced upgrade,
 * which cuts what still runs then and leaves the note of it. Then it waits for the old daemon to
 * close, and for a daemon whose pid, start or build differs; when none answers for
 * `UPGRADE_GONE_GRACE_MS` in a row, it starts one itself, as `daemon daemon restart` does.
 */
export async function daemonUpgrade(opts: DaemonUpgradeOptions, output: Output): Promise<number> {
  const ours = buildString();
  let old: Session["daemon"] | null = null;
  const asked = await withDaemon(opts.paths, output, 2, async ({ client, daemon }) => {
    if (!opts.always && daemon.build === ours) {
      output.out(`daemon already runs this build (${ours})`);
      return 0;
    }
    if (!opts.now) {
      /** A thread's run (`daemon new`) has no member to be told after the upgrade: while one is active, it is refused. */
      const threadRunsRefuse = (s: { running: number; members_working: number }): boolean => {
        const threads = Math.max(0, s.running - s.members_working);
        if (threads > 0) output.err(`${threads} run(s) active; an upgrade interrupts them. Use --now to upgrade anyway (daemon daemon upgrade --now), or wait for them`);
        return threads > 0;
      };
      let status = await client.call("daemon.status", {});
      if (threadRunsRefuse(status)) return 1;
      if (status.members_working > 0) {
        output.out(`${status.members_working} member(s) working; upgrading once they settle (--now interrupts them)`);
        const deadline = performance.now() + opts.waitS * 1000;
        while (status.members_working > 0) {
          const left = deadline - performance.now();
          if (left <= 0) {
            output.err(`${status.members_working} member(s) still working after ${opts.waitS}s; run \`daemon daemon upgrade --now\` to interrupt them`);
            return 1;
          }
          await delay(Math.min(UPGRADE_POLL_MS, left));
          status = await client.call("daemon.status", {});
        }
        // A thread's run that started during the wait, read in the status that ended it, refuses too.
        if (threadRunsRefuse(status)) return 1;
      }
    }
    output.out(`upgrading daemon ${daemon.build || "unknown"} -> ${ours || "unknown"}`);
    try {
      await client.call("daemon.shutdown", { force: true, reason: "upgrade" });
    } catch (err) {
      // The daemon drops the connection as it goes: that is the success we are waiting for.
      if (!client.isClosed) throw err;
    }
    if (!(await waitClosed(client, STOP_WAIT_MS))) {
      output.err("the old daemon is still shutting down; run `daemon daemon upgrade` again in a moment");
      return 1;
    }
    old = daemon;
    return 0;
  });
  if (asked !== 0 || old === null) return asked;
  return awaitReplacement(opts, output, old);
}

/**
 * After the old daemon closed: looks every `UPGRADE_LOOK_MS`, up to `STOP_WAIT_MS`, for a daemon whose
 * pid, start or build differs from `old`'s. When none answers for `UPGRADE_GONE_GRACE_MS` in a row (no
 * socket, or a refused connection; any other failure starts the count again), it starts one itself.
 */
async function awaitReplacement(opts: DaemonUpgradeOptions, output: Output, old: Session["daemon"]): Promise<number> {
  const deadline = performance.now() + STOP_WAIT_MS;
  let goneSince: number | null = null;
  for (;;) {
    try {
      const { client, daemon } = await connectDaemon(opts.paths);
      client.close();
      goneSince = null;
      if (daemon.pid !== old.pid || daemon.started_ms !== old.started_ms || daemon.build !== old.build) {
        output.out(`daemon upgraded (pid ${daemon.pid}, build ${daemon.build || "unknown"})`);
        return 0;
      }
    } catch (err) {
      if (!(err instanceof NoDaemon)) goneSince = null;
      else {
        goneSince ??= performance.now();
        if (performance.now() - goneSince >= UPGRADE_GONE_GRACE_MS) return startDaemon(opts, output, "started");
      }
    }
    if (performance.now() >= deadline) {
      output.err("the old daemon is still shutting down; run `daemon daemon upgrade` again in a moment");
      return 1;
    }
    await delay(UPGRADE_LOOK_MS);
  }
}

/**
 * Starts `daemon run` in a session of its own, its output appended to the log, and waits until it
 * answers, up to `START_WAIT_MS` on the monotonic clock; then prints `daemon <done> (pid N)`.
 */
async function startDaemon(opts: { paths: StatePaths; command?: { program: string; args: string[] }; service?: boolean }, output: Output, done: "restarted" | "started"): Promise<number> {
  const { paths } = opts;
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const log = openSync(paths.log, "a", 0o600);
  let exit: string | null = null;
  try {
    if (opts.service === true) startService();
    else {
      const child = spawn(opts.command?.program ?? process.execPath, [...(opts.command?.args ?? [CLI_MAIN]), "daemon", "run"], {
        detached: true, // setsid: no terminal, no signal from this one
        stdio: ["ignore", log, log],
      });
      // Exit 0 is a daemon that found the lock taken: another one is coming up, and is waited for.
      child.once("exit", (code, signal) => {
        if (code !== 0) exit = signal !== null ? `was killed by ${signal}` : `exited ${String(code)}`;
      });
      child.once("error", (err) => {
        exit = `could not be started: ${err.message}`;
      });
      child.unref();
    }
  } catch (err) {
    if (opts.service !== true) throw err;
    exit = `could not be started: ${describeError(err)}`;
  } finally {
    closeSync(log);
  }
  const deadline = performance.now() + START_WAIT_MS;
  for (;;) {
    if (exit !== null) {
      output.err(`the daemon ${exit} before it answered; ${logSummary(paths.log)}`);
      return 1;
    }
    try {
      const session = await connectDaemon(paths);
      session.client.close();
      output.out(`daemon ${done} (pid ${session.daemon.pid})`);
      return 0;
    } catch {
      // not up yet
    }
    if (performance.now() >= deadline) {
      output.err(`the daemon did not answer within ${START_WAIT_MS / 1000} s; ${logSummary(paths.log)}`);
      return 1;
    }
    await delay(START_RETRY_MS);
  }
}

/** The log's last few non-empty lines, indented, or where to look. */
function logSummary(file: string): string {
  let text = "";
  try {
    const fd = openSync(file, "r");
    try {
      const size = fstatSync(fd).size;
      const start = Math.max(0, size - LOG_TAIL_BYTES);
      const buf = Buffer.alloc(size - start);
      const got = readSync(fd, buf, 0, buf.length, start);
      text = buf.subarray(0, got).toString("utf8");
      // From the middle of the file: start at a whole line.
      if (start > 0) text = text.slice(text.indexOf("\n") + 1);
    } finally {
      closeSync(fd);
    }
  } catch {
    // no log to read
  }
  const lines = text.split("\n").filter((l) => l.trim() !== "");
  if (lines.length === 0) return `see ${file}`;
  return `the end of ${file}:\n${lines
    .slice(-LOG_LINES)
    .map((l) => `  ${l}`)
    .join("\n")}`;
}

export interface NewThreadOptions {
  paths: StatePaths;
  /** Absolute. */
  cwd: string;
  model?: string | undefined;
  prompt: string;
}

/** `daemon new`: starts a thread with its first prompt, prints its id and returns at once. */
export async function newThread(opts: NewThreadOptions, output: Output): Promise<number> {
  return (await createThread(opts, output)).code;
}

/** Like `newThread`, but also gives back the new thread's id (null when it was not created). */
export async function createThread(
  opts: NewThreadOptions,
  output: Output,
): Promise<{ code: number; id: ThreadId | null }> {
  let id: ThreadId | null = null;
  const code = await withDaemon(opts.paths, output, 2, async ({ client }) => {
    const reply = await client.call("thread.create", {
      cwd: opts.cwd,
      text: opts.prompt,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
    });
    output.out(formatThreadId(reply.thread.id));
    id = reply.thread.id;
    return 0;
  });
  return { code, id };
}

export interface ThreadShowOptions {
  paths: StatePaths;
  id: ThreadId;
  json: boolean;
}

/** `daemon thread <id> show`. */
export async function threadShow(opts: ThreadShowOptions, output: Output): Promise<number> {
  return withDaemon(opts.paths, output, 2, async ({ client }) => {
    const { thread, snapshot } = await client.call("thread.get", { thread: opts.id });
    if (opts.json) {
      output.out(JSON.stringify({ thread, snapshot }));
      return 0;
    }
    output.out(`id: ${formatThreadId(thread.id)}`);
    output.out(`status: ${thread.status.state}`);
    output.out(`model: ${thread.model}`);
    output.out(`cwd: ${thread.cwd}`);
    output.out(`head seq: ${thread.head_seq}`);
    output.out(`usage input: ${thread.usage.input}`);
    output.out(`usage output: ${thread.usage.output}`);
    return 0;
  });
}
