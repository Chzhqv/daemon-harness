/**
 * The long-lived daemon process (SPEC section 8): lock, startup, serving, shutdown.
 *
 * Nothing a client, a closed pipe or a bug in one request does may take the process down. After the
 * lock is taken the daemon writes only to daemon.log.
 */
import { appendFileSync, chmodSync, mkdirSync, rmSync } from "node:fs";
import type { Socket } from "node:net";
import { statePaths, assertSocketPathFits } from "../paths.js";
import { notify } from "../proto/rpc.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { serveConnection, type Connection } from "../rpc/server.js";
import { buildString, VERSION } from "../version.js";
import { join } from "node:path";
import { loadConfig } from "../config.js";
import { openHttpDoor, type HttpDoor } from "./http.js";
import { openMemberApi, type MemberApi } from "./member-api.js";
import { MemberTokens, OWNER_TOKEN_FILE, ownerToken } from "./tokens.js";
import { DaemonHandler, type DaemonControl } from "./handler.js";
import { commandNotifier, desktopNotifier, keepLast, type CommandNotifier } from "./notify.js";
import { attachSession } from "./session.js";
import { acquireDaemonLock, type DaemonLock } from "./lock.js";
import { sweepOrphans, type SweptJob } from "./orphans.js";
import { ThreadRegistry } from "./registry.js";
import { BoardHub, RESTART_DRAIN_MS, takeRestartNote, writeRestartNote } from "../board/hub.js";
import type { Notice, RestartCut } from "../board/board.js";
import { formatBoardId } from "../proto/board.js";
import { formatThreadId } from "../proto/ids.js";
import { GONE_WAIT_MS } from "../agent/tools/processes.js";
import { Jobs, STOP_GRACE_MS } from "../jobs/jobs.js";
import { BoardStore } from "../board/store.js";
import { pinQuickjs, pruneBuilds } from "./pin.js";
import { keepAwake, keepAwakeSetting, workAhead, type KeepAwake, type KeepAwakeState } from "./power.js";

export interface RunDaemonOptions {
  /** Default: os.homedir(). */
  home?: string;
  /**
   * For tests: the folder the `js` tool's QuickJS is copied from at the start, laid out as a
   * node_modules folder. Default: this package's own node_modules.
   */
  quickjsSource?: string;
}

/**
 * How long runs and jobs get to stop before shutdown carries on regardless. Every run and every
 * job is stopped side by side, and the slowest of them is a command that ignores SIGTERM: the
 * grace before SIGKILL, then the wait for what was killed to be gone. The cap covers both, and a
 * second on top for the runs to settle and the ends to be written. What is still running when
 * it is over is stopped at the next start.
 */
export const INTERRUPT_CAP_MS = STOP_GRACE_MS + GONE_WAIT_MS + 1000;
/**
 * What `runDaemon` resolves with after an upgrade's shutdown: the daemon has stopped, its lock is
 * given back, and the process must start it again in place (`execInPlace`). 75 is EX_TEMPFAIL, so a
 * script that only exits with it says the stop was not the end.
 */
export const REEXEC = 75;
/** How long ended connections get to close before they are destroyed. */
const END_CONNECTIONS_MS = 500;

const noop = (): void => {};

function describe(err: unknown): string {
  if (err instanceof Error) return err.stack ?? err.message;
  try {
    return String(err);
  } catch {
    return "(unprintable)";
  }
}

/**
 * What a restart cuts, for the log: `b1 @w1 run 3 jobs j4, j5; b1 @w2 jobs j6`, then each thread's run
 * (`daemon new`) by the id that command printed (`thread t1's run`), or that it cuts nothing.
 */
function describeCut(cut: readonly RestartCut[], threads: readonly number[]): string {
  if (cut.length === 0 && threads.length === 0) return "it cuts nothing";
  const one = (c: RestartCut): string =>
    `${formatBoardId(c.board)} @${c.handle}${c.run !== null ? ` run ${c.run}` : ""}${c.jobs.length > 0 ? ` jobs ${c.jobs.map((j) => `j${j}`).join(", ")}` : ""}`;
  return `it cuts ${[...cut.map(one), ...threads.map((t) => `thread ${formatThreadId(t)}'s run`)].join("; ")}`;
}

function writeStdout(text: string): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 1000);
    try {
      process.stdout.write(text, () => {
        clearTimeout(timer);
        resolve();
      });
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

/**
 * Starts the daemon again in this process, after `runDaemon` resolved with `REEXEC`: the same Node
 * (`process.execPath`) with the same exec arguments, script, arguments and environment, so the pid
 * stays and whatever the script's path holds now is loaded. `runDaemon` never does it itself, as
 * tests call it in their own process; `daemon daemon run` does, and a test's daemon script may. Never
 * returns: when the exec fails, it is logged to `daemon.log` and the process exits 1.
 */
export function execInPlace(home?: string): never {
  // execve's arguments start with the program's own name, as a process's argv does.
  const args = [process.execPath, ...process.execArgv, ...process.argv.slice(1)];
  let failure: unknown = new Error("process.execve is not available on this platform");
  try {
    process.execve?.(process.execPath, args, process.env);
  } catch (err) {
    failure = err;
  }
  try {
    appendFileSync(statePaths(home).log, `${JSON.stringify({ at: new Date().toISOString(), msg: `upgrade: the exec in place failed, so the daemon is not running: ${describe(failure)}` })}\n`);
  } catch {
    // the log is the last place a failure can be reported
  }
  process.exit(1);
}

/**
 * Runs the daemon until it has shut down. Resolves with the exit code: 0, 1 when a failure it cannot
 * go on from ended it (`fail`), or `REEXEC` after an upgrade's shutdown, when the process must start
 * the daemon again in place. Rejects only when startup fails, after giving the lock back.
 */
export async function runDaemon(options: RunDaemonOptions = {}): Promise<number> {
  const paths = statePaths(options.home);

  let logging = false;
  const log = (msg: string): void => {
    if (!logging) return;
    try {
      appendFileSync(paths.log, `${JSON.stringify({ at: new Date().toISOString(), msg })}\n`);
    } catch {
      // the log is the last place a failure can be reported
    }
  };

  // ---- process-wide handlers; all removed when this function settles
  const removers: Array<() => void> = [];
  const listen = (emitter: NodeJS.EventEmitter, event: string, fn: (...args: never[]) => void): void => {
    emitter.on(event, fn as (...args: unknown[]) => void);
    removers.push(() => {
      emitter.removeListener(event, fn as (...args: unknown[]) => void);
    });
  };
  const removeHandlers = (): void => {
    for (const remove of removers.splice(0)) {
      try {
        remove();
      } catch {
        // nothing to do
      }
    }
  };

  let stopping = false;
  let listener: UnixServer | null = null;
  let lock: DaemonLock | null = null;
  let registry: ThreadRegistry | null = null;
  let jobs: Jobs | null = null;
  let boardStore: BoardStore | null = null;
  let hub: BoardHub | null = null;
  let noticeCommand: CommandNotifier | null = null;
  let power: KeepAwake | null = null;
  let door: HttpDoor | null = null;
  let memberApi: MemberApi | null = null;
  // One set of run tokens for both ways a member's process reaches the daemon.
  const memberTokens = new MemberTokens();
  const live = new Map<Socket, Connection>();
  let onNoConnections: (() => void) | null = null;

  let markStartupDone: () => void = noop;
  const startupSettled = new Promise<void>((resolve) => {
    markStartupDone = resolve;
  });
  let markStopped: () => void = noop;
  const stopped = new Promise<void>((resolve) => {
    markStopped = resolve;
  });

  const teardown = async (reason: string): Promise<void> => {
    try {
      await startupSettled;
      log(`shutting down: ${reason}`);

      try {
        await listener?.close();
      } catch (err) {
        log(`closing the listener failed: ${describe(err)}`);
      }

      if (memberApi !== null) {
        if (hub !== null) hub.memberSocket = null;
        try {
          await memberApi.close();
        } catch (err) {
          log(`closing the member api failed: ${describe(err)}`);
        }
      }

      if (door !== null) {
        if (hub !== null) hub.memberAccess = null;
        try {
          await door.close(reason);
        } catch (err) {
          log(`closing the http door failed: ${describe(err)}`);
        }
      }

      for (const connection of live.values()) {
        try {
          connection.notify(notify.SHUTTING_DOWN, { reason });
        } catch {
          // Connection.notify never throws; belt and braces
        }
      }

      const activeRegistry = registry;
      if (activeRegistry !== null) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            log(`runs and jobs did not stop within ${INTERRUPT_CAP_MS} ms; carrying on`);
            resolve();
          }, INTERRUPT_CAP_MS);
          Promise.resolve()
            .then(() => Promise.all([activeRegistry.interruptAll(), hub?.interruptAll()]))
            // Whatever is left, and nothing new from here on.
            .then(() => jobs?.close())
            .catch((err: unknown) => log(`interrupting runs failed: ${describe(err)}`))
            .finally(() => {
              clearTimeout(timer);
              resolve();
            });
        });
        try {
          activeRegistry.closeAll();
        } catch (err) {
          log(`closing threads failed: ${describe(err)}`);
        }
        try {
          hub?.closeAll();
          boardStore?.close();
        } catch (err) {
          log(`closing boards failed: ${describe(err)}`);
        }
      }
      // After the boards: nothing makes a notice any more, and no command of one outlives the daemon.
      noticeCommand?.stop();

      // The runs and the jobs are over: the computer may sleep again.
      try {
        await power?.stop();
      } catch (err) {
        log(`releasing the sleep inhibitor failed: ${describe(err)}`);
      }

      if (live.size > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            onNoConnections = null;
            for (const socket of live.keys()) socket.destroy();
            resolve();
          }, END_CONNECTIONS_MS);
          onNoConnections = () => {
            clearTimeout(timer);
            onNoConnections = null;
            resolve();
          };
          for (const socket of live.keys()) {
            try {
              socket.end();
            } catch {
              socket.destroy();
            }
          }
        });
      }

      if (listener !== null) {
        try {
          rmSync(paths.socket, { force: true });
        } catch (err) {
          log(`removing the socket failed: ${describe(err)}`);
        }
      }
      try {
        await lock?.release();
      } catch (err) {
        log(`releasing the lock failed: ${describe(err)}`);
      }
      log("stopped");
    } catch (err) {
      log(`shutdown failed: ${describe(err)}`);
      try {
        await lock?.release();
      } catch {
        // gone with the process anyway
      }
    } finally {
      markStopped();
    }
  };

  /**
   * Before a restart or an upgrade stops the daemon: from now no board starts a run, and it waits up
   * to `maxMs` (0: not at all) until no member is in a run, serving as before meanwhile. A thread's
   * run (`daemon new`) is not waited for: the log counts those as the drain starts and names each
   * one the stop cuts as it ends. Then it writes the note of whose runs and jobs the stop cuts, for
   * the next daemon: every time, even when it names nobody. Never throws.
   */
  const drainForRestart = async (kind: "restart" | "upgrade", maxMs: number, force: boolean): Promise<void> => {
    await startupSettled;
    const started = performance.now();
    const working = hub?.working ?? 0;
    const threadRuns = registry?.running ?? 0;
    const how =
      maxMs > 0 ? `waiting up to ${maxMs / 1000} s for their runs to end, starting no new run`
      : working > 0 && force ? `${kind === "upgrade" ? "--now" : "--force"}: not waiting`
      : "not waiting";
    log(`${kind}: ${working} member(s) working${threadRuns > 0 ? `, ${threadRuns} thread run(s) active` : ""}; ${how}`);
    let cut: RestartCut[] = [];
    try {
      if (hub !== null) cut = await hub.drain(maxMs);
    } catch (err) {
      log(`${kind}: the drain failed: ${describe(err)}`);
    }
    log(`${kind}: the drain took ${((performance.now() - started) / 1000).toFixed(1)} s; ${describeCut(cut, registry?.busyIds ?? [])}`);
    try {
      writeRestartNote(paths.stateDir, { from: buildString(), members: cut });
    } catch (err) {
      log(`${kind}: could not write the note for the next daemon: ${describe(err)}`);
    }
  };

  let shutdownPromise: Promise<void> | null = null;
  /** Set by an upgrade's shutdown: once stopped, the process starts the daemon again in place. */
  let reexec = false;
  /**
   * Stops the daemon, once: a later call, of any kind, waits for the first. A restart or an upgrade
   * (`then`) drains first, up to `drainMs` (0: not at all), writes the note for the next daemon, and
   * stops serving only after that; an upgrade then has the process start the daemon again in place
   * (`REEXEC`). Anything else stops at once.
   */
  const shutdown = (reason: string, then?: { kind: "restart" | "upgrade"; drainMs: number; force: boolean }): Promise<void> => {
    if (shutdownPromise !== null) return shutdownPromise;
    if (then === undefined) {
      stopping = true;
      shutdownPromise = teardown(reason);
    } else {
      reexec = then.kind === "upgrade";
      shutdownPromise = drainForRestart(then.kind, then.drainMs, then.force).then(() => {
        stopping = true;
        return teardown(reason);
      });
    }
    return shutdownPromise;
  };
  // A failure the daemon cannot go on from (a job's fact that could not be written): the same
  // shutdown, and the process exits 1, as when startup fails. The next start's recovery takes over.
  let exitCode = 0;
  const fail = (reason: string): void => {
    exitCode = 1;
    void shutdown(reason);
  };

  // A closed pipe on stdout or stderr must not kill the daemon.
  for (const name of ["stdout", "stderr"] as const) {
    try {
      listen(process[name], "error", noop);
    } catch {
      // no such stream; nothing to guard
    }
  }
  listen(process, "SIGHUP", noop);
  listen(process, "SIGTERM", () => void shutdown("signal"));
  listen(process, "SIGINT", () => void shutdown("signal"));
  listen(process, "uncaughtException", (err: unknown) => log(`uncaught exception: ${describe(err)}`));
  listen(process, "unhandledRejection", (reason: unknown) => log(`unhandled rejection: ${describe(reason)}`));

  try {
    // 1. state directory
    mkdirSync(paths.stateDir, { recursive: true });
    chmodSync(paths.stateDir, 0o700);

    // 2. lock
    lock = await acquireDaemonLock(paths.stateDir);
    if (lock === null) {
      await writeStdout("daemon already running\n");
      markStartupDone();
      removeHandlers();
      return 0;
    }

    // 3. log
    assertSocketPathFits(paths.socket);
    logging = true;
    log(`daemon starting: pid ${process.pid}, build ${buildString()}`);

    // 3b. The js tool's QuickJS, pinned for this build: each js call loads it in a fresh worker, so
    // an install under this daemon must not change it. Without the copy the tool loads it from where
    // it is installed. The copies of other builds go: holding the lock, no daemon of theirs runs.
    let quickjs: string | undefined;
    try {
      const pin = pinQuickjs(paths.stateDir, buildString(), options.quickjsSource);
      quickjs = pin.dir;
      log(`quickjs: ${pin.copied ? "copied to" : "already in"} ${pin.dir}`);
    } catch (err) {
      log(`quickjs: not pinned, so the js tool loads it from where it is installed: ${describe(err)}`);
    }
    try {
      const pruned = pruneBuilds(paths.stateDir, buildString());
      if (pruned.length > 0) log(`removed what other builds pinned: ${pruned.join(", ")}`);
    } catch (err) {
      log(`could not remove what other builds pinned: ${describe(err)}`);
    }

    // 4. orphans
    // One job engine for the daemon: every command of a board member or a thread is one of its jobs.
    const engine = new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, log, fatal: fail });
    jobs = engine;
    const threads = new ThreadRegistry({ paths, logMessage: log, jobs: engine });
    registry = threads;
    // What the sweep finds of each job a dead daemon left; the boards record those jobs' ends.
    const swept: SweptJob[] = [];
    if (!stopping) {
      const ended = await sweepOrphans(paths.processGroupsDir, log, { onJob: (job) => swept.push(job) });
      log(`orphan sweep: ${ended} process group(s) ended`);
    }

    // 5. recovery
    if (!stopping) {
      try {
        const { recovered, failed } = threads.recoverAll();
        log(`recovered ${recovered.length} thread(s), ${failed.length} failed`);
      } catch (err) {
        log(`recovery failed: ${describe(err)}`);
      }
      // Boards: a store that cannot open is a startup error, so it never runs half-loaded.
      boardStore = BoardStore.open(paths.db);
      const notifyHuman = desktopNotifier({
        enabled: () => {
          try {
            return loadConfig(paths).notifyDesktop ?? true;
          } catch {
            return true; // a config that cannot be read turns nothing off
          }
        },
        log,
      });
      // While the config cannot be read (a typo, an editor in the middle of its save), the last
      // command read stays, as the last limits do: a notice is not lost to an edit.
      const byCommand = commandNotifier({ command: keepLast<string | undefined>(() => loadConfig(paths).notifyCommand, undefined), log });
      noticeCommand = byCommand;
      const notifyBoth = (notice: Notice): void => {
        notifyHuman(notice);
        byCommand.send(notice);
      };
      hub = new BoardHub({ store: boardStore, paths, logMessage: log, jobs: engine, notify: notifyBoth, ...(quickjs !== undefined ? { quickjs } : {}) });
      const loaded = hub.loadAll(swept);
      log(`loaded ${loaded.boards} board(s), closed ${loaded.interrupted} interrupted run(s), recorded the end of ${loaded.jobs} job(s)`);
      // `[power] keep_awake`: a sleep inhibitor while work is under way on any board, or soon ahead.
      power = keepAwake({ enabled: keepAwakeSetting(paths), busy: workAhead(hub), log });
    }

    // 6. serve
    if (!stopping) {
      const control: DaemonControl = {
        info: { version: VERSION, build: buildString(), pid: process.pid, started_ms: Date.now() },
        get connections(): number {
          return live.size + (door?.connections ?? 0);
        },
        get stopping(): boolean {
          return stopping;
        },
        get keepAwake(): KeepAwakeState {
          return power?.state() ?? "off";
        },
        // An upgrade drains unless forced, then starts the daemon again in this process; a restart
        // never drains, and the CLI starts the next daemon. Both leave the note. Anything else stops.
        shutdown(reason: string | null, force = false): void {
          if (reason === "upgrade") void shutdown(reason, { kind: "upgrade", drainMs: force ? 0 : RESTART_DRAIN_MS, force });
          else if (reason === "restart") void shutdown(reason, { kind: "restart", drainMs: 0, force });
          else void shutdown(reason ?? "requested");
        },
      };
      const handler = new DaemonHandler({
        registry: threads,
        control,
        ...(hub !== null && boardStore !== null ? { boards: { hub, store: boardStore } } : {}),
      });
      rmSync(paths.socket, { force: true }); // stale: we hold the lock
      listener = await listenUnix(paths.socket, (socket) => {
        if (stopping) {
          socket.destroy();
          return;
        }
        const connection = serveConnection(socket, handler);
        live.set(socket, connection);
        const gone = (): void => {
          if (live.delete(socket) && live.size === 0) onNoConnections?.();
        };
        socket.once("close", gone);
        if (socket.closed) gone();
      });
      log(`listening on ${paths.socket}`);
      // The owner token, made at the first start and kept: the human's own Claude Code session
      // calls the member API with it, and the network door takes it. Without it those are refused.
      let owner: string | undefined;
      try {
        owner = ownerToken(paths.stateDir);
      } catch (err) {
        log(`the owner token in ${join(paths.stateDir, OWNER_TOKEN_FILE)} could not be read or made: ${describe(err)}`);
      }
      // The member API, on its own socket: always on, since it needs no port. A failure is logged.
      if (hub !== null && !stopping) {
        const boards = hub;
        try {
          assertSocketPathFits(paths.memberSocket);
          memberApi = await openMemberApi({
            socket: paths.memberSocket,
            board: (id) => boards.get(id),
            tokens: memberTokens,
            ...(owner !== undefined ? { ownerToken: owner } : {}),
            attach: (req) => attachSession(boards, req),
            log,
          });
          boards.memberSocket = { socket: paths.memberSocket, mint: (board, handle) => memberTokens.mint(board, handle) };
          log(`member api on ${paths.memberSocket}`);
        } catch (err) {
          log(`member api on ${paths.memberSocket} failed: ${describe(err)}`);
        }
      }
      // The network door, when the config asks for one. A bad address is logged; the socket still works.
      let address: string | undefined;
      try {
        address = loadConfig(paths).serverHttp;
      } catch (err) {
        log(`config: ${describe(err)}; no http door`);
      }
      if (address !== undefined && !stopping) {
        try {
          if (owner === undefined) throw new Error("there is no owner token");
          door = await openHttpDoor({ address, handler, ownerToken: owner, memberTokens, log });
          if (hub !== null) {
            const url = door.url;
            hub.memberAccess = { url, mint: (board, handle) => memberTokens.mint(board, handle) };
          }
          log(`http door open on ${door.url} (token in ${join(paths.stateDir, OWNER_TOKEN_FILE)})`);
        } catch (err) {
          log(`http door on ${address} failed: ${describe(err)}`);
        }
      }
      // After a restart, each member whose run or jobs it cut is told so, before any board is
      // scheduled: the post is in the member's first run, with the ends of its jobs and the posts
      // of its cut run. Here and not at the load, since a Claude Code run needs the member socket.
      if (hub !== null && !stopping) {
        const note = takeRestartNote(paths.stateDir, log);
        if (note !== null) {
          const told = hub.tellRestart(note);
          log(`restart note from ${note.from}: it names ${note.members.length} member(s); told ${told.length > 0 ? told.join(", ") : "nobody"}`);
        }
      }
      // Members whose runs a crash or stop cut short are woken again now.
      hub?.startAll();
      power?.start();
    }
  } catch (err) {
    stopping = true;
    log(`startup failed: ${describe(err)}`);
    markStartupDone();
    if (listener !== null) {
      try {
        await listener.close();
      } catch {
        // going down anyway
      }
    }
    try {
      await lock?.release();
    } catch {
      // gone with the process anyway
    }
    removeHandlers();
    throw err;
  }

  markStartupDone();
  try {
    await stopped;
  } finally {
    removeHandlers();
  }
  // An upgrade that stopped cleanly: the stores are closed and the lock is given back ("stopped").
  // A failure the daemon could not go on from wins: it exits 1, and nothing starts it again here.
  if (reexec && exitCode === 0) {
    log(`upgrade: starting the daemon again in place, as pid ${process.pid}`);
    return REEXEC;
  }
  return exitCode;
}
