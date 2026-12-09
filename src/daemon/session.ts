/**
 * The human's own Claude Code session on a board. The session plugin (`daemon setup claude`)
 * attaches each session it runs in: to the board it names, else to the newest board of the
 * session's project that is not archived, else to a new board there. On that board the session
 * is a client member (`BoardRuntime.ensureClient`): it posts, reads and starts members with the
 * human's rights, and posts that name it in `wake` reach it as new prompts.
 */
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { z } from "zod";
import { BoardError, type BoardRuntime } from "../board/board.js";
import type { BoardHub } from "../board/hub.js";
import { clientBriefing, clientToolSchemas } from "../board/member.js";
import { MAIN_THREAD, parseBoardId, type BoardId, type BoardInfo } from "../proto/board.js";

/** The handle a session asks for when its plugin has none stored. */
export const SESSION_HANDLE = "claude";

const Ref = z.union([z.string().min(1), z.number().int().positive()]);

export const AttachRequestSchema = z.object({
  /** The session's folder: an absolute path. */
  cwd: z.string().min(1),
  /** The board to attach to (`b3` or 3). Default: the project's newest, or a new one. */
  board: Ref.optional(),
  /** A thread of that board to make the session's active thread. Default #main. */
  thread: Ref.optional(),
  /** The handle the session had last time. Default `claude`. */
  handle: z.string().min(1).optional(),
  /** Start a new board in `cwd` (with `title`), not the project's newest. */
  new_board: z.boolean().optional(),
  title: z.string().optional(),
  /** Claude Code's session id: written to the daemon's log, nothing else. */
  session_id: z.string().optional(),
});
export type AttachRequest = z.infer<typeof AttachRequestSchema>;

export interface AttachReply {
  board: BoardId;
  handle: string;
  thread: { id: number; slug: string; title: string | null };
  head_seq: number;
  /** The session's board tools, as JSON schemas: the plugin offers exactly these. */
  tools: { name: string; description: string; parameters: Record<string, unknown> }[];
  /** What the session's system prompt is given: who it is on the board and how the board works for it. */
  briefing: string;
}

/**
 * The project a folder belongs to: the nearest folder at or above it that holds `.git`, a linked
 * worktree's being its main checkout's; the folder itself when there is none. Two sessions of one
 * project, in its root and in a folder below it, find the same board.
 */
export function projectRootOf(cwd: string): string {
  let dir = cwd;
  for (;;) {
    const dotgit = join(dir, ".git");
    if (existsSync(dotgit)) return mainCheckout(dotgit) ?? dir;
    const up = dirname(dir);
    if (up === dir) return cwd;
    dir = up;
  }
}

/** The root of the repository whose `.git` is `dotgit`; for a linked worktree's `.git` file, its main checkout. */
function mainCheckout(dotgit: string): string | null {
  try {
    if (statSync(dotgit).isDirectory()) return dirname(dotgit);
    const line = readFileSync(dotgit, "utf8").trim();
    if (!line.startsWith("gitdir: ")) return null;
    const raw = line.slice("gitdir: ".length).trim();
    const gitdir = isAbsolute(raw) ? raw : resolve(dirname(dotgit), raw);
    let common: string;
    try {
      const text = readFileSync(join(gitdir, "commondir"), "utf8").trim();
      common = text === "" ? dirname(dirname(gitdir)) : realOr(isAbsolute(text) ? text : resolve(gitdir, text));
    } catch {
      common = dirname(dirname(gitdir)); // <main>/.git/worktrees/<name>
    }
    return dirname(common);
  } catch {
    return null;
  }
}

function realOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/** The folder of a request, checked: absolute, existing, a directory, symbolic links resolved. */
function sessionFolder(cwd: string): string {
  if (!isAbsolute(cwd)) throw new BoardError("EINVALID", `cwd must be an absolute path: ${cwd}`);
  let real: string;
  try {
    real = realpathSync(cwd);
  } catch {
    throw new BoardError("EINVALID", `cwd is not an existing directory: ${cwd}`);
  }
  if (!statSync(real).isDirectory()) throw new BoardError("EINVALID", `cwd is not an existing directory: ${cwd}`);
  return real;
}

/** The board a request names; the project's newest board that is not archived; or a new board. */
function boardFor(hub: BoardHub, req: AttachRequest, folder: string): BoardRuntime {
  if (req.board !== undefined) {
    const id = typeof req.board === "number" ? req.board : parseBoardId(req.board);
    if (id === null) throw new BoardError("EINVALID", `${JSON.stringify(req.board)} is not a board id: a board id looks like b3`);
    return hub.get(id);
  }
  if (req.new_board !== true) {
    const project = projectRootOf(folder);
    const newest = hub
      .list()
      .filter((b) => !b.archived && projectRootOf(realOr(b.project_root || b.cwd)) === project)
      .sort((a: BoardInfo, b: BoardInfo) => b.updated_ms - a.updated_ms || b.id - a.id)[0];
    if (newest !== undefined) return hub.get(newest.id);
  }
  return hub.create({ cwd: folder, ...(req.title !== undefined ? { title: req.title } : {}), lead: false });
}

/** Attaches a session: picks its board and thread and makes sure it is a client there. */
export function attachSession(hub: BoardHub, req: AttachRequest): AttachReply {
  const folder = sessionFolder(req.cwd);
  const board = boardFor(hub, req, folder);
  // The thread first: a thread that does not exist adds no member.
  const thread = board.resolveThread(req.thread ?? MAIN_THREAD);
  const handle = board.ensureClient(req.handle ?? SESSION_HANDLE);
  return {
    board: board.id,
    handle,
    thread: { id: thread.id, slug: thread.slug, title: thread.title },
    head_seq: board.fold.head,
    tools: clientToolSchemas(board, handle),
    briefing: clientBriefing(board.fold, handle, thread),
  };
}
