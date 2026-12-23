/**
 * Telling the human on the desktop when a board needs them: `notify-send`, which every Linux desktop
 * with a notification service has. The daemon sends it, so it comes with no client open.
 *
 * Nothing is sent where there is no session bus (`DBUS_SESSION_BUS_ADDRESS`), such as over SSH or in a
 * container, or with `[notify] desktop = false`. A notification that fails is logged and never tried
 * again: the post it is about is on the board whatever becomes of it.
 */
import { execFile } from "node:child_process";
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
