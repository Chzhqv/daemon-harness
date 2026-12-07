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
 *
 * A request that cannot be served is answered `{message}` with 400 (not JSON), 401 (no token, or
 * one whose run has ended), 403 (a board tool this member is not offered), 404, 405, 413 or 500.
 * A tool that ran and failed is a 200 with `is_error: true`.
 */
import { chmodSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { BoardError, type BoardRuntime } from "../board/board.js";
import { boardTool, boardToolSchemas } from "../board/member.js";
import type { BoardId } from "../proto/board.js";
import { MAX_FRAME } from "../rpc/framing.js";
import type { MemberGrant, MemberTokens } from "./tokens.js";

export const MEMBER_TOKEN_HEADER = "x-daemon-member-token";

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

export async function openMemberApi(o: MemberApiOptions): Promise<MemberApi> {
  const grantOf = (req: IncomingMessage): MemberGrant | null => {
    const h = req.headers[MEMBER_TOKEN_HEADER];
    return typeof h === "string" && h.trim() !== "" ? o.tokens.lookup(h.trim()) : null;
  };

  const serve = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = new URL(req.url ?? "/", "http://x").pathname;
    if (path === "/health") return send(res, 200, { ok: true });
    const tool = /^\/v1\/tools\/([a-z_]+)$/.exec(path)?.[1];
    if (path !== "/v1/me" && tool === undefined) return send(res, 404, { message: "not found: GET /v1/me or POST /v1/tools/<name>" });
    if (req.method !== (tool === undefined ? "GET" : "POST")) return send(res, 405, { message: tool === undefined ? "use GET" : "use POST" });

    const grant = grantOf(req);
    if (grant === null) return send(res, 401, { message: "a member token is needed, and it is good only while its run lasts" });
    let board: BoardRuntime;
    try {
      board = o.board(grant.board);
    } catch {
      return send(res, 401, { message: "this token's board is gone" });
    }
    const offered = boardToolSchemas(board, grant.handle).map((t) => t.name);
    if (tool === undefined) {
      const m = board.fold.members.get(grant.handle);
      return send(res, 200, { board: grant.board, handle: grant.handle, permission: m?.permission ?? null, tools: offered });
    }
    // Refused before the body is read: a tool this member's role is not offered.
    if (!offered.includes(tool)) return send(res, 403, { message: `${tool} is not one of your board tools (${offered.join(", ")})` });

    const body = await readBody(req);
    if (body === null) return send(res, 413, { message: "the request is too large" });
    let args: unknown;
    try {
      args = body.trim() === "" ? {} : JSON.parse(body);
    } catch {
      return send(res, 400, { message: "the body must be the tool's arguments as one JSON object" });
    }
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      return send(res, 400, { message: "the body must be the tool's arguments as one JSON object" });
    }

    // The call stops when the run ends (the token is revoked) or when the caller goes away.
    const gone = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) gone.abort();
    });
    try {
      const out = await boardTool(board, grant.handle, tool, args, AbortSignal.any([grant.signal, gone.signal]));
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
