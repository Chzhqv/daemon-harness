/**
 * Keeping the computer awake while members work: `[power] keep_awake = true`. A board can work for
 * hours with nobody at the keyboard, and a laptop that suspends on idle stops every run in the middle.
 *
 * The inhibitor is one child process, `systemd-inhibit … cat`, whose standard input is a pipe the
 * daemon holds open. `cat` ends when that pipe closes, and the inhibitor with it. So it is released
 * the moment the daemon is gone, however it died, `kill -9` included: the kernel closes the pipe.
 * That is the point of the design: nothing has to be found and stopped at the next start, and a dead
 * daemon never keeps a computer awake.
 *
 * It is an effect on the machine, like a desktop notification, not a fact of a board: nothing of it
 * is in the log, and the daemon only checks, on a timer, the facts the boards already have.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { loadConfig } from "../config.js";
import type { StatePaths } from "../paths.js";

/** How long no work must be under way before the inhibitor is released, so the gap between two runs does not drop it. */
export const LINGER_MS = 60_000;
/** How often the daemon checks whether work is under way. */
export const CHECK_MS = 2_000;
/** How long the child gets to end once its pipe is closed, before its process group is killed. */
export const KILL_AFTER_MS = 3_000;
export const INHIBIT_PROGRAM = "systemd-inhibit";
/** Blocks sleep and idle for as long as `cat` runs. */
export const INHIBIT_ARGS: readonly string[] = ["--what=sleep:idle", "--who=Daemon Harness", "--why=agents are working", "--mode=block", "cat"];
/**
 * A member on hold until its usage limit resets counts as work when it runs again by itself within
 * this time, so that the computer is awake to start it: a usage window is five hours. A longer hold
 * (a weekly limit) does not keep the computer awake, and that member runs when it is next awake.
 */
export const HOLD_AWAKE_MS = 6 * 60 * 60_000;
/** How much of what the program wrote to its standard error a log line quotes. */
const ERROR_CHARS = 300;

/**
 * `off`: the setting is off. `idle`: it is on and nothing is held, as no work is under way.
 * `holding`: the inhibitor is held. `unavailable`: it is on, but the inhibitor could not be taken
 * or ended by itself, and it is not tried again until the setting changes.
 */
export type KeepAwakeState = "off" | "idle" | "holding" | "unavailable";

export interface KeepAwakeOptions {
  /** `[power] keep_awake`, read at each check, so a change needs no restart. */
  enabled: () => boolean;
  /** Whether work is under way or soon ahead: what `workAhead` says of the boards. */
  busy: () => boolean;
  log: (message: string) => void;
  /** For tests: the program, instead of `systemd-inhibit` on the PATH. */
  program?: string;
  /** For tests: how long no work must be under way before the release, instead of `LINGER_MS`. */
  lingerMs?: number;
  /** For tests: how long a child whose pipe is closed gets before its group is killed, instead of `KILL_AFTER_MS`. */
  killAfterMs?: number;
  /** For tests: how often `start` checks, instead of `CHECK_MS`. */
  checkMs?: number;
  /** For tests: the monotonic clock the linger is measured on. */
  now?: () => number;
}

export interface KeepAwake {
  /** Checks now, and then every `checkMs`, on a timer that does not keep the process alive. */
  start(): void;
  /** Takes or releases the inhibitor, by the setting and the work as they are now. */
  check(): void;
  state(): KeepAwakeState;
  /** Stops checking and releases the inhibitor. Resolves once its process has ended; nothing is taken afterwards. */
  stop(): Promise<void>;
}

/** One `systemd-inhibit` process. */
interface Inhibitor {
  readonly child: ChildProcess;
  /** Set once `cat` has answered: the lock is held. */
  taken: boolean;
  /** Set once the daemon has closed its pipe: its end is then the release, not a failure. */
  released: boolean;
  ended: boolean;
  killTimer?: NodeJS.Timeout;
  /** Resolves when the process has ended. */
  readonly gone: Promise<void>;
}

/**
 * What the computer is kept awake for: a member of any board is in a run, a job of any board is
 * running, or a member on hold runs again by itself within `HOLD_AWAKE_MS`.
 */
export function workAhead(boards: { readonly busy: boolean; resumesWithin(ms: number): boolean }): () => boolean {
  return () => boards.busy || boards.resumesWithin(HOLD_AWAKE_MS);
}

/** `[power] keep_awake` from the config, read at each call. While the config cannot be read, the last value stays. */
export function keepAwakeSetting(paths: StatePaths): () => boolean {
  let last = false;
  return () => {
    try {
      last = loadConfig(paths).keepAwake ?? false;
    } catch {
      // a typo in the config neither takes the inhibitor nor drops it
    }
    return last;
  };
}

/** What the daemon drives: `start` once it serves, `stop` when it shuts down. */
export function keepAwake(o: KeepAwakeOptions): KeepAwake {
  const program = o.program ?? INHIBIT_PROGRAM;
  const lingerMs = o.lingerMs ?? LINGER_MS;
  const killAfterMs = o.killAfterMs ?? KILL_AFTER_MS;
  const now = o.now ?? ((): number => performance.now());
  /** The setting as the last check read it. */
  let on = false;
  /** The inhibitor, from its start until it is released or has ended. */
  let current: Inhibitor | null = null;
  /** Every child that has not ended, the released ones included. */
  const running = new Set<Inhibitor>();
  /** Set when the program is missing or ended by itself: it is not started again until the setting changes. */
  let failed = false;
  /** When work was first seen to be over, while the inhibitor is held. */
  let idleSince: number | null = null;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;

  const take = (): void => {
    let child: ChildProcess;
    try {
      // Its own process group, like every child of the daemon: the group is what a kill ends.
      child = spawn(program, [...INHIBIT_ARGS], { detached: true, stdio: ["pipe", "pipe", "pipe"] });
    } catch (err) {
      failed = true;
      o.log(`power: ${program} could not be started: ${err instanceof Error ? err.message : String(err)}, so the computer is not kept awake`);
      return;
    }
    let markGone: () => void = () => {};
    const mine: Inhibitor = { child, taken: false, released: false, ended: false, gone: new Promise<void>((resolve) => (markGone = resolve)) };
    current = mine;
    running.add(mine);

    let said = "";
    child.stdin?.on("error", () => {}); // the process is gone already
    child.stdout?.on("error", () => {});
    child.stderr?.on("error", () => {});
    child.stderr?.on("data", (chunk: Buffer) => {
      if (said.length < ERROR_CHARS) said += chunk.toString("utf8");
    });
    // `cat` copies the line below back. It runs only once systemd-inhibit has taken the lock, so
    // its answer says that the lock is held; a program that fails exits without one.
    child.stdout?.on("data", () => {
      if (mine.taken || mine.released) return;
      mine.taken = true;
      o.log("power: keeping the computer awake while members work");
    });

    const end = (how: string): void => {
      if (mine.ended) return;
      mine.ended = true;
      clearTimeout(mine.killTimer);
      running.delete(mine);
      if (current === mine) current = null;
      if (mine.released) {
        if (mine.taken) o.log("power: released");
      } else {
        // The program is missing, or there is no logind to ask (a container). The next try would
        // end the same way, so there is none until the setting changes or the daemon restarts.
        failed = true;
        const flat = said.replace(/\s+/g, " ").trim().slice(0, ERROR_CHARS);
        o.log(`power: ${program} ${how}, so the computer is not kept awake${flat === "" ? "" : `: ${flat}`}`);
      }
      markGone();
    };
    // Node reports a failed spawn as an event.
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (child.pid === undefined) end(err.code === "ENOENT" ? "is not installed" : `could not be started: ${err.message}`);
    });
    child.once("close", (code, signal) => end(signal !== null ? `was ended by ${signal}` : `exited with code ${code}`));
    // `close`, not `exit`: it comes once the pipes are closed too, with all the program wrote. A
    // program that is killed while it holds the lock leaves `cat` behind, which holds those pipes,
    // but not for long: Node closes the child's standard input when the child exits, so `cat` reads
    // the end of its input and ends, and `close` follows (`power.test.ts` kills the program alone).
    if (child.pid !== undefined) child.stdin?.write("\n");
  };

  const release = (): void => {
    const mine = current;
    idleSince = null;
    if (mine === null) return;
    current = null;
    mine.released = true;
    // Closing the pipe is the release: `cat` reads the end of its input and ends, and systemd-inhibit with it.
    mine.child.stdin?.end();
    const pid = mine.child.pid;
    if (pid === undefined || mine.ended) return;
    mine.killTimer = setTimeout(() => {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        // gone
      }
    }, killAfterMs);
  };

  const check = (): void => {
    if (stopped) return;
    on = o.enabled();
    if (!on) {
      // Turned off: released at once. A failure is forgotten, so turning it on tries once more.
      failed = false;
      release();
      return;
    }
    if (o.busy()) {
      idleSince = null;
      if (current === null && !failed) take();
      return;
    }
    if (current === null) return;
    idleSince ??= now();
    if (now() - idleSince >= lingerMs) release();
  };

  return {
    start(): void {
      if (stopped || timer !== undefined) return;
      check();
      timer = setInterval(check, o.checkMs ?? CHECK_MS);
      timer.unref();
    },
    check,
    state(): KeepAwakeState {
      if (current?.taken === true) return "holding";
      if (!on) return "off";
      return failed ? "unavailable" : "idle";
    },
    async stop(): Promise<void> {
      stopped = true;
      clearInterval(timer);
      timer = undefined;
      release();
      await Promise.all([...running].map((r) => r.gone));
    },
  };
}
