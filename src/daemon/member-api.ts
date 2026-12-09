/**
 * The member API: what a member's own process calls while its run lasts. HTTP and JSON on a Unix
 * socket (`<stateDir>/member.sock`, mode 0600, in a state folder that is 0700), always on: it needs
 * no network door and no port.
 *
 * Every call but `/health` carries the run's member token in `X-Daemon-Member-Token`. The token
 * says which board and which member, so no path names them, and a call can act only as that member.
 *
 * - `GET  /health`            `{"ok":true}`
 * - `GET  /v1/me`             `{board, handle, permission, tools: [names]}`: who the token is
 * - `POST /v1/tools/<name>`   the body is the tool's arguments (a JSON object); the reply is
 *                             `{text, is_error}`, the same text the member would see in a run
 * - `POST /v1/shell`          a Claude Code member's Bash call: the body is Bash's own arguments
 *                             (`command`, `timeout`, `run_in_background`); the command runs as a
 *                             job of the daemon and the reply is `{text, is_error}`
 *
 * The human's own Claude Code session (the session plugin of `daemon setup claude`) calls the
 * same socket with the owner token (`<stateDir>/token`) in `Authorization: Bearer <token>`. A
 * member token is refused there, and the owner token everywhere else:
 *
 * - `POST /v1/session/attach`  `{cwd, board?, thread?, handle?, new_board?, title?, session_id?}`:
 *                              puts the session on a board as a client (session.ts); the reply is
 *                              `{board, handle, thread: {id, slug, title}, head_seq, tools,
 *                              briefing}`: the session's tools and the briefing its prompt gets
 * - `GET  /v1/boards/<id>/events?handle=<client>&since=<seq>&wait_ms=<ms>`  the long poll: answered
 *                              at once when the board has events after `since`, else at the first
 *                              one or after `wait_ms` (at most 25 s). The reply is `{events,
 *                              head_seq, has_more, wakes_for_handle, jobs_ended_for_handle}`: at
 *                              most 500 events, the posts among them that wake that client, the
 *                              ends of jobs owed to it with the text a member is given, and the
 *                              seq to ask from next
 * - `POST /v1/boards/<id>/tools/<name>?handle=<client>`  a board tool of the session's, as that
 *                              client of that board; the body and the reply as for a member.
 *                              `thread` comes here for new, rename and archive; the plugin
 *                              answers its join, board_new and board_switch by attaching
 *
 * A request that cannot be served is answered `{message}` with 400 (not JSON), 401 (no token, or
 * one whose run has ended), 403 (a board tool this member is not offered, a handle that is no
 * client of the board), 404, 405, 413 or 500. A tool that ran and failed is a 200 with
 * `is_error: true`.
 *
 * A caller that goes away before it is answered (its connection closes: a hook's request that
 * gave up, a Claude Code that died) leaves no command behind unseen: the command it was waiting
 * for goes on as a job in the background, and its end is sent to the member.
 */
import { chmodSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BoardError, type BoardRuntime } from "../board/board.js";
import { boardTool, boardToolSchemas, clientToolSchemas, HOOKED_TOOLS } from "../board/member.js";
import { formatBoardId, parseBoardId, type BoardId } from "../proto/board.js";
import { MAX_FRAME } from "../rpc/framing.js";
import { AttachRequestSchema, type AttachReply, type AttachRequest } from "./session.js";
import { sameToken, type MemberGrant, type MemberTokens } from "./tokens.js";

export const MEMBER_TOKEN_HEADER = "x-daemon-member-token";

/** How long the session's long poll waits for an event at most. */
export const SESSION_POLL_WAIT_MS = 25_000;
/** How many events one answer of the long poll holds at most. */
export const SESSION_POLL_EVENTS = 500;

export interface MemberApi {
  /** The socket's path. */
  readonly socket: string;
  close(): Promise<void>;
}

export interface MemberApiOptions {
  socket: string;
  /** The board of a token; throws when it is gone. */
  board: (id: BoardId) => BoardRuntime;
  tokens: MemberTokens;
  /** What the human's own session calls with. Unset: the session's routes answer 401. */
  ownerToken?: string;
  /** Attaches the human's own session to a board (session.ts). Throws a BoardError when it cannot. */
  attach?: (req: AttachRequest) => AttachReply;
  log: (message: string) => void;
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}

function readBody(req: IncomingMessage): Promise<string | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let over = false;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_FRAME) over = true;
      else chunks.push(chunk);
    });
    req.on("end", () => resolve(over ? null : Buffer.concat(chunks).toString("utf8")));
    req.on("error", () => resolve(null));
  });
}

/** The body of a request as one JSON object; a string when it cannot be (the message to answer 400 or 413 with). */
async function readArgs(req: IncomingMessage): Promise<Record<string, unknown> | { refused: 400 | 413; message: string }> {
  const body = await readBody(req);
  if (body === null) return { refused: 413, message: "the request is too large" };
  let args: unknown;
  try {
    args = body.trim() === "" ? {} : JSON.parse(body);
  } catch {
    return { refused: 400, message: "the body must be the tool's arguments as one JSON object" };
  }
  if (typeof args !== "object" || args === null || Array.isArray(args)) {
    return { refused: 400, message: "the body must be the tool's arguments as one JSON object" };
  }
  return args as Record<string, unknown>;
}

const refused = (a: Record<string, unknown> | { refused: 400 | 413; message: string }): a is { refused: 400 | 413; message: string } =>
  typeof (a as { refused?: unknown }).refused === "number";

/** Fires when the caller goes away before it is answered. */
function goneSignal(res: ServerResponse): AbortSignal {
  const gone = new AbortController();
  res.on("close", () => {
    if (!res.writableFinished) gone.abort();
  });
  return gone.signal;
}

/** The routes of the human's own session: `/v1/session/...` and `/v1/boards/...`. */
const SESSION_PATH = /^\/v1\/(session|boards)(\/|$)/;

export async function openMemberApi(o: MemberApiOptions): Promise<MemberApi> {
  const grantOf = (req: IncomingMessage): MemberGrant | null => {
    const h = req.headers[MEMBER_TOKEN_HEADER];
    return typeof h === "string" && h.trim() !== "" ? o.tokens.lookup(h.trim()) : null;
  };
  /** True when the request carries the owner token. */
  const owner = (req: IncomingMessage): boolean => {
    const h = req.headers.authorization;
    if (o.ownerToken === undefined || typeof h !== "string" || !h.startsWith("Bearer ")) return false;
    return sameToken(h.slice(7).trim(), o.ownerToken);
  };

  /** The board a session's path names, and the client of it its `handle` names; null when it answered already. */
  const clientOf = (res: ServerResponse, url: URL, ref: string): { board: BoardRuntime; handle: string } | null => {
    const id = parseBoardId(decodeURIComponent(ref));
    if (id === null) {
      send(res, 404, { message: `${ref} is not a board id: a board id looks like b3` });
      return null;
    }
    let board: BoardRuntime;
    try {
      board = o.board(id);
    } catch {
      send(res, 404, { message: `board ${formatBoardId(id)} not found` });
      return null;
    }
    const handle = url.searchParams.get("handle") ?? "";
    if (!board.isClient(handle)) {
      send(res, 403, { message: `@${handle} is not a client of ${formatBoardId(id)}: attach the session first` });
      return null;
    }
    return { board, handle };
  };

  /** The session's long poll: what its client is given after `since`, once there is anything after it or the wait is over. */
  const poll = async (res: ServerResponse, url: URL, ref: string): Promise<void> => {
    const at = clientOf(res, url, ref);
    if (at === null) return;
    const { board, handle } = at;
    const since = Number(url.searchParams.get("since") ?? "0");
    const waitMs = Number(url.searchParams.get("wait_ms") ?? "0");
    if (!Number.isSafeInteger(since) || since < 0 || !Number.isFinite(waitMs) || waitMs < 0) {
      return send(res, 400, { message: "since is a seq (0 or more) and wait_ms a number of ms (0 or more)" });
    }
    if (board.fold.head <= since && waitMs > 0) {
      await new Promise<void>((resolve) => {
        const done = (): void => {
          unwatch();
          clearTimeout(timer);
          res.off("close", done);
          resolve();
        };
        // Watched before the head is read again, so an event between the two is not missed. The
        // answer is read in a later turn, once every event of the write that woke it is applied.
        const unwatch = board.watch(done);
        const timer = setTimeout(done, Math.min(waitMs, SESSION_POLL_WAIT_MS));
        res.on("close", done);
        if (board.fold.head > since) done();
      });
    }
    if (res.destroyed || res.writableEnded) return; // the session went away; it asks again from `since`
    const feed = board.clientFeed(handle, since, SESSION_POLL_EVENTS);
    send(res, 200, {
      events: feed.events,
      head_seq: feed.head,
      has_more: feed.more,
      wakes_for_handle: feed.wakes,
      jobs_ended_for_handle: feed.jobEnds,
    });
  };

  /** A call of the human's own session. */
  const serveSession = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const path = url.pathname;
    const attach = path === "/v1/session/attach";
    const tool = /^\/v1\/boards\/([^/]+)\/tools\/([a-z_]+)$/.exec(path);
    const events = /^\/v1\/boards\/([^/]+)\/events$/.exec(path);
    if (!attach && tool === null && events === null) {
      return send(res, 404, { message: "not found: POST /v1/session/attach, GET /v1/boards/<id>/events or POST /v1/boards/<id>/tools/<name>" });
    }
    if (req.method !== (events !== null ? "GET" : "POST")) return send(res, 405, { message: events !== null ? "use GET" : "use POST" });
    if (!owner(req)) return send(res, 401, { message: "the session's routes take the owner token: Authorization: Bearer <the token in the daemon's state folder>" });
    if (events !== null) return poll(res, url, events[1]!);

    if (attach) {
      const args = await readArgs(req);
      if (refused(args)) return send(res, args.refused, { message: args.message });
      const parsed = AttachRequestSchema.safeParse(args);
      if (!parsed.success) return send(res, 400, { message: `a bad attach: ${parsed.error.message}` });
      if (o.attach === undefined) return send(res, 404, { message: "this daemon has no boards" });
      try {
        const reply = o.attach(parsed.data);
        o.log(`session ${parsed.data.session_id ?? "(no id)"}: attached to ${formatBoardId(reply.board)} as @${reply.handle}`);
        return send(res, 200, reply);
      } catch (err) {
        if (err instanceof BoardError) return send(res, err.code === "ENOTFOUND" ? 404 : 400, { message: `${err.code}: ${err.message}` });
        throw err;
      }
    }

    // Refused before the body is read: a handle that is not this board's client, a tool it is not offered.
    const at = clientOf(res, url, tool![1]!);
    if (at === null) return;
    const { board, handle } = at;
    const name = tool![2]!;
    // `thread`'s join, board_new and board_switch are the plugin's own (it attaches the session
    // again); its new, rename and archive come here, as any other board tool of the session's.
    const offered = clientToolSchemas(board, handle).map((t) => t.name);
    if (!offered.includes(name)) return send(res, 403, { message: `${name} is not one of the session's board tools (${offered.join(", ")})` });

    const args = await readArgs(req);
    if (refused(args)) return send(res, args.refused, { message: args.message });
    try {
      const out = await boardTool(board, handle, name, args, goneSignal(res));
      if (out === null) return send(res, 404, { message: `${name} is not a board tool` });
      send(res, 200, { text: out.text, is_error: out.isError });
    } catch (err) {
      if (err instanceof BoardError) return send(res, 200, { text: `${err.code}: ${err.message}`, is_error: true });
      throw err;
    }
  };

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = url.pathname;
    if (path === "/health") return send(res, 200, { ok: true });
    if (SESSION_PATH.test(path)) return serveSession(req, res, url);
    const tool = /^\/v1\/tools\/([a-z_]+)$/.exec(path)?.[1];
    const shell = path === "/v1/shell";
    if (path !== "/v1/me" && tool === undefined && !shell) return send(res, 404, { message: "not found: GET /v1/me, POST /v1/tools/<name> or POST /v1/shell" });
    const post = tool !== undefined || shell;
    if (req.method !== (post ? "POST" : "GET")) return send(res, 405, { message: post ? "use POST" : "use GET" });

    const grant = grantOf(req);
    if (grant === null) return send(res, 401, { message: "a member token is needed, and it is good only while its run lasts" });
    let board: BoardRuntime;
    try {
      board = o.board(grant.board);
    } catch {
      return send(res, 401, { message: "this token's board is gone" });
    }
    const offered = boardToolSchemas(board, grant.handle).map((t) => t.name);
    if (!post) {
      const m = board.fold.members.get(grant.handle);
      return send(res, 200, { board: grant.board, handle: grant.handle, permission: m?.permission ?? null, tools: offered });
    }
    // Refused before the body is read: a tool this member's role is not offered. A hooked tool is
    // every member's: a Claude Code member reaches it through one of Claude Code's own tools.
    if (tool !== undefined && !offered.includes(tool) && !HOOKED_TOOLS.includes(tool)) {
      return send(res, 403, { message: `${tool} is not one of your board tools (${offered.join(", ")})` });
    }

    const args = await readArgs(req);
    if (refused(args)) return send(res, args.refused, { message: args.message });

    // The call stops when the run ends (the token is revoked) or when the caller goes away.
    const gone = goneSignal(res);
    try {
      if (tool === undefined) {
        // A command: the caller going away moves it to the background, the run ending stops it.
        const out = await board.memberBash(grant.handle, args, { gone, revoked: grant.signal });
        return send(res, 200, { text: out.text, is_error: out.isError });
      }
      const out = await boardTool(board, grant.handle, tool, args, AbortSignal.any([grant.signal, gone]));
      if (out === null) return send(res, 404, { message: `${tool} is not a board tool` });
      send(res, 200, { text: out.text, is_error: out.isError });
    } catch (err) {
      // The same text the member would see in a run.
      if (err instanceof BoardError) return send(res, 200, { text: `${err.code}: ${err.message}`, is_error: true });
      throw err;
    }
  };

  const server = createServer((req, res) => {
    serve(req, res).catch((err: unknown) => {
      o.log(`member api: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) send(res, 500, { message: "internal error" });
      else res.destroy();
    });
  });

  rmSync(o.socket, { force: true }); // stale: the daemon holds its lock
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(o.socket, () => {
      server.off("error", reject);
      resolve();
    });
  });
  chmodSync(o.socket, 0o600);
  server.on("error", (err) => o.log(`member api: ${err.message}`));

  return {
    socket: o.socket,
    async close() {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      rmSync(o.socket, { force: true });
    },
  };
}
