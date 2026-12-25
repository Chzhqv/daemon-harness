/**
 * Telling the human when a board needs them. The daemon sends it, so it comes with no client open.
 *
 * On the desktop: `notify-send`, which every Linux desktop with a notification service has. Nothing
 * is sent where there is no session bus (`DBUS_SESSION_BUS_ADDRESS`), such as over SSH or in a
 * container, or with `[notify] desktop = false`.
 *
 * Anywhere else: `[notify] command`, a shell command of the human's own that is run with each notice,
 * so it can go to a phone, a chat or a log (`commandNotifier`).
 *
 * A notification that fails is logged and never tried again: the post it is about is on the board
 * whatever becomes of it.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { formatBoardId } from "../proto/board.js";
import type { Notice } from "../board/board.js";

const SEND_TIMEOUT_MS = 5_000;
const BODY_CHARS = 240;

/** What a notice looks like: a title line, and the text it is about, on one line and cut short. */
export function noticeText(n: Notice): { summary: string; body: string } {
  const name = n.title === null || n.title === "" ? formatBoardId(n.board) : `${n.title} (${formatBoardId(n.board)})`;
  const what = { post: `@${n.from} wrote to you`, hold: `@${n.from} is on hold`, done: "finished: no agent is working" }[n.kind];
  const flat = n.text.replace(/\s+/g, " ").trim();
  return { summary: `${name}: ${what}`, body: flat.length > BODY_CHARS ? `${flat.slice(0, BODY_CHARS - 1)}…` : flat };
}

export interface DesktopNotifierOptions {
  /** `[notify] desktop`, read at each notice, so a change needs no restart. */
  enabled: () => boolean;
  log: (message: string) => void;
  /** For tests. */
  env?: NodeJS.ProcessEnv;
}

/** Returns what the boards call with each notice. It never throws and never waits. */
export function desktopNotifier(o: DesktopNotifierOptions): (notice: Notice) => void {
  const env = o.env ?? process.env;
  let missing = false;
  return (notice) => {
    if (missing || !env["DBUS_SESSION_BUS_ADDRESS"] || !o.enabled()) return;
    const { summary, body } = noticeText(notice);
    // Many desktops read the body as markup.
    const plain = body.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
    execFile("notify-send", ["--app-name=Daemon Harness", "--", summary, plain], { env, timeout: SEND_TIMEOUT_MS }, (err) => {
      if (err === null) return;
      missing = (err as NodeJS.ErrnoException).code === "ENOENT";
      o.log(missing ? "notify: notify-send is not installed, so there are no desktop notifications" : `notify: notify-send failed: ${err.message.trim()}`);
    });
  };
}

const COMMAND_TIMEOUT_MS = 30_000;
const COMMAND_QUEUE = 100;
/** Linux takes no single environment value over 128 KiB (`MAX_ARG_STRLEN`): with one, the command does not start. */
export const ENV_VALUE_BYTES = 100_000;

export interface CommandNotifierOptions {
  /** `[notify] command`, read at each notice, so a change needs no restart. Undefined: none. */
  command: () => string | undefined;
  log: (message: string) => void;
  /** For tests. */
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
}

export interface CommandNotifier {
  /** What the boards call with each notice. It never throws and never waits. */
  send: (notice: Notice) => void;
  /** Stops the command that runs and forgets the notices that wait. For the daemon's stop. */
  stop: () => void;
}

/** What the command is given: as `DAEMON_NOTICE_*` in its environment, and whole as one JSON line on its input. */
export function noticeFields(n: Notice): { kind: Notice["kind"]; board: string; title: string; from: string; summary: string; body: string; text: string } {
  return { kind: n.kind, board: formatBoardId(n.board), title: n.title ?? "", from: n.from, ...noticeText(n), text: n.text };
}

/** A value as an environment can hold it: no NUL character, and its first `ENV_VALUE_BYTES` bytes when it is longer. */
function envValue(value: string): string {
  const clean = value.replaceAll("\0", "");
  if (Buffer.byteLength(clean) <= ENV_VALUE_BYTES) return clean;
  // A character cut in the middle decodes as U+FFFD: it goes.
  return Buffer.from(clean).subarray(0, ENV_VALUE_BYTES).toString("utf8").replace(/\uFFFD$/, "");
}

/** The environment the command runs in: `base`, and the notice as `DAEMON_NOTICE_*`. */
export function noticeEnv(n: Notice, base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const [key, value] of Object.entries(noticeFields(n))) env[`DAEMON_NOTICE_${key.toUpperCase()}`] = envValue(value);
  return env;
}

/**
 * A setting read at each use, with the last value read kept while the read throws (a config with a
 * typo, or read in the middle of an editor's save). `first`: what it is until a read succeeds.
 */
export function keepLast<T>(read: () => T, first: T): () => T {
  let last = first;
  return () => {
    try {
      last = read();
    } catch {
      // the last one stays
    }
    return last;
  };
}

/** The command's input: the notice whole, as one line of JSON. */
export const noticeInput = (n: Notice): string => `${JSON.stringify(noticeFields(n))}\n`;

/**
 * Runs the human's command with each notice, one at a time and in order, so two notices never
 * overtake each other. The notice is data: it reaches the command in its environment and on its
 * input, never in the command line the shell reads, so a post cannot run anything.
 *
 * Nothing the command prints is read. It may print what its own command line holds (a token, the
 * name of a private topic), and the daemon's log is no place for that; so a failure is logged as
 * how the command ended, and `daemon notify test` runs it where the human sees what it says.
 *
 * A command that fails or runs over 30 s (it is then stopped with its process group) is logged.
 * With more than 100 notices waiting, a new one is dropped and that is logged.
 */
export function commandNotifier(o: CommandNotifierOptions): CommandNotifier {
  const timeoutMs = o.timeoutMs ?? COMMAND_TIMEOUT_MS;
  const waiting: Notice[] = [];
  let running: ChildProcess | null = null;
  let stopped = false;

  const kill = (child: ChildProcess): void => {
    if (child.pid === undefined) return;
    try {
      process.kill(-child.pid, "SIGKILL"); // its own process group: the shell and what it started
    } catch {
      // already gone
    }
  };

  const start = (command: string, notice: Notice): void => {
    const child = spawn("/bin/sh", ["-c", command], { env: noticeEnv(notice, o.env), detached: true, stdio: ["pipe", "ignore", "ignore"] });
    running = child;
    let ended = false;
    const timer = setTimeout(() => {
      kill(child);
      end(`did not end within ${timeoutMs} ms and was stopped`);
    }, timeoutMs);
    const end = (problem: string | null): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      child.stdin?.destroy();
      if (running === child) running = null;
      if (problem !== null && !stopped) o.log(`notify: the command ${problem}; \`daemon notify test\` runs it where you see what it says`);
      next();
    };
    child.on("error", (err) => end(`could not be started: ${err.message}`));
    // `exit`, not `close`: `close` waits for the command's pipes, and a process the command leaves
    // behind (an ssh master connection, a server it starts) can hold one open for hours. The next
    // notice does not wait for that.
    child.on("exit", (code, signal) => end(code === 0 ? null : code !== null ? `exited ${code}` : `was killed (${signal ?? "?"})`));
    // A command that reads nothing closes its input early: that is no failure.
    child.stdin?.on("error", () => {});
    child.stdin?.end(noticeInput(notice));
  };

  const next = (): void => {
    while (running === null && !stopped) {
      const notice = waiting.shift();
      if (notice === undefined) return;
      const command = o.command();
      if (command === undefined) {
        waiting.length = 0; // turned off while notices waited
        return;
      }
      try {
        start(command, notice);
      } catch (err) {
        // The start itself was refused (an environment too large as a whole): the next notice may fit.
        o.log(`notify: the command could not be started: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  };

  return {
    send: (notice) => {
      try {
        if (stopped || o.command() === undefined) return;
        if (waiting.length >= COMMAND_QUEUE) {
          o.log(`notify: ${COMMAND_QUEUE} notices wait for the command, so one more is dropped`);
          return;
        }
        waiting.push(notice);
        next();
      } catch (err) {
        o.log(`notify: a notice could not be handed to the command: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    stop: () => {
      stopped = true;
      waiting.length = 0;
      if (running !== null) kill(running);
    },
  };
}
