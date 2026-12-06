/**
 * The CLI commands (SPEC section 11). Each returns its exit code and prints only through `Output`.
 * Exit codes: 0 fine, 1 refused or failed, 2 usage or the daemon cannot be reached.
 */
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

/** Polls until the process no longer exists (or `ms` pass). Used only to make "stopped" mean gone. */
async function waitProcessGone(pid: number, ms: number): Promise<void> {
  if (!(pid > 0)) return;
  const deadline = Date.now() + ms;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return; // ESRCH: gone (or not ours to signal, which is as good here)
    }
    if (Date.now() >= deadline) return;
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
