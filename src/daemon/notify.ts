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
const STDERR_CHARS = 500;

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

/**
 * Runs the human's command with each notice, one at a time and in order, so two notices never
 * overtake each other. The notice is data: it reaches the command in its environment and on its
 * input, never in the command line the shell reads, so a post cannot run anything.
 *
 * A command that fails or runs over 30 s (it is then stopped with everything it started) is logged.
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

  const next = (): void => {
    if (running !== null || stopped) return;
    const notice = waiting.shift();
    if (notice === undefined) return;
    const command = o.command();
    if (command === undefined) {
      waiting.length = 0; // turned off while notices waited
      return;
    }
    const fields = noticeFields(notice);
    const env: NodeJS.ProcessEnv = { ...(o.env ?? process.env) };
    for (const [key, value] of Object.entries(fields)) env[`DAEMON_NOTICE_${key.toUpperCase()}`] = value;

    const child = spawn("/bin/sh", ["-c", command], { env, detached: true, stdio: ["pipe", "ignore", "pipe"] });
    running = child;
    let stderr = "";
    let timedOut = false;
    let ended = false;
    const timer = setTimeout(() => {
      timedOut = true;
      kill(child);
    }, timeoutMs);
    const end = (problem: string | null): void => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      running = null;
      if (problem !== null && !stopped) o.log(`notify: the command ${problem}`);
      next();
    };
    child.stderr?.setEncoding("utf8").on("data", (chunk: string) => {
      if (stderr.length < STDERR_CHARS) stderr = (stderr + chunk).slice(0, STDERR_CHARS);
    });
    child.on("error", (err) => end(`could not be started: ${err.message}`));
    child.on("close", (code, signal) => {
      const said = stderr.trim() === "" ? "" : `: ${stderr.trim()}`;
      if (timedOut) end(`did not end within ${timeoutMs} ms and was stopped`);
      else if (code === 0) end(null);
      else end(`${code !== null ? `exited ${code}` : `was killed (${signal ?? "?"})`}${said}`);
    });
    // A command that reads nothing closes its input early: that is no failure.
    child.stdin?.on("error", () => {});
    child.stdin?.end(`${JSON.stringify(fields)}\n`);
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
        o.log(`notify: the command could not be run: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    stop: () => {
      stopped = true;
      waiting.length = 0;
      if (running !== null) kill(running);
    },
  };
}
