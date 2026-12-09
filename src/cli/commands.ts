/**
 * The CLI commands (SPEC section 11). Each returns its exit code and prints only through `Output`.
 * Exit codes: 0 fine, 1 refused or failed, 2 usage or the daemon cannot be reached.
 */
import { spawn } from "node:child_process";
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, readSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { RESTART_DRAIN_MS } from "../board/hub.js";
import type { StatePaths } from "../paths.js";
import { formatThreadId, type ThreadId } from "../proto/ids.js";
import { RpcError } from "../rpc/error.js";
import type { RpcClient } from "../rpc/client.js";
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
/** When that daemon exits first: how many of the log's last lines are shown, from how much of its end. */
const LOG_LINES = 8;
const LOG_TAIL_BYTES = 64 * 1024;
/** This CLI's own entry point: `daemon restart` starts the daemon with it. */
const CLI_MAIN = fileURLToPath(new URL("./main.js", import.meta.url));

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

/** Polls until the process no longer exists, or `ms` pass. Resolves true once it is gone. */
async function waitProcessGone(pid: number, ms: number): Promise<boolean> {
  if (!(pid > 0)) return true;
  const deadline = Date.now() + ms;
  for (;;) {
    if (processGone(pid)) return true;
    if (Date.now() >= deadline) return false;
    await delay(20);
  }
}

export interface DaemonStatusOptions {
  paths: StatePaths;
  json: boolean;
}

/** `daemon daemon status`: the daemon.status fields plus the pid from initialize. */
export async function daemonStatus(opts: DaemonStatusOptions, output: Output): Promise<number> {
  return withDaemon(opts.paths, output, 1, async ({ client, daemon }) => {
    const status = await client.call("daemon.status", {});
    const fields = { ...status, pid: daemon.pid };
    if (opts.json) {
      output.out(JSON.stringify(fields));
    } else {
      for (const [key, value] of Object.entries(fields)) output.out(`${key}: ${String(value)}`);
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
 * `daemon daemon restart`: asks the daemon to restart, waits until its process is gone, and starts a
 * new one in the background: a session of its own, its output appended to daemon.log. It returns
 * once the new one answers, or with the last lines of the log when it exits first.
 *
 * The daemon waits for the members in a run itself, up to `RESTART_DRAIN_MS`, starting no new run,
 * and this waits as long. With `--force` the daemon does not wait. A thread's run (`daemon new`) is
 * not waited for: while one is active the restart is refused unless forced, as `daemon daemon stop`
 * is.
 */
export async function daemonRestart(opts: DaemonRestartOptions, output: Output): Promise<number> {
  const stopped = await withDaemon(opts.paths, output, 2, async ({ client, daemon }) => {
    const status = await client.call("daemon.status", {});
    const threads = Math.max(0, status.running - status.members_working);
    if (threads > 0 && !opts.force) {
      output.err(`${threads} run(s) active; a restart interrupts them. Use --force to restart anyway (daemon daemon restart --force), or wait for them`);
      return 1;
    }
    if (status.members_working > 0 && !opts.force) {
      output.out(`${status.members_working} member(s) working; the daemon restarts once their runs end, within ${RESTART_DRAIN_MS / 60_000}m (--force cuts them now)`);
    }
    try {
      await client.call("daemon.shutdown", { force: opts.force, reason: "restart" });
    } catch (err) {
      // The daemon drops the connection as it goes: that is the success we are waiting for.
      if (!client.isClosed) throw err;
    }
    // As long as the daemon's drain can last, then the wait for it to go.
    const closeWait = (opts.force ? 0 : RESTART_DRAIN_MS) + STOP_WAIT_MS;
    if (!(await waitClosed(client, closeWait)) || !(await waitProcessGone(daemon.pid, STOP_WAIT_MS))) {
      output.err("the old daemon is still shutting down; run daemon daemon restart again in a moment");
      return 1;
    }
    return 0;
  });
  return stopped !== 0 ? stopped : startDaemon(opts, output);
}

/** Starts `daemon run` in a session of its own, its output appended to the log, and waits until it answers. */
async function startDaemon(opts: DaemonRestartOptions, output: Output): Promise<number> {
  const { paths } = opts;
  mkdirSync(paths.stateDir, { recursive: true, mode: 0o700 });
  const log = openSync(paths.log, "a", 0o600);
  let exit: string | null = null;
  try {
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
  } finally {
    closeSync(log);
  }
  const deadline = Date.now() + START_WAIT_MS;
  for (;;) {
    if (exit !== null) {
      output.err(`the daemon ${exit} before it answered; ${logSummary(paths.log)}`);
      return 1;
    }
    try {
      const session = await connectDaemon(paths);
      session.client.close();
      output.out(`daemon restarted (pid ${session.daemon.pid})`);
      return 0;
    } catch {
      // not up yet
    }
    if (Date.now() >= deadline) {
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
