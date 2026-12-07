/**
 * The daemon's network door: the same JSON-RPC methods as the Unix socket, over HTTP and WebSocket,
 * for the desktop app and for agents that run outside the daemon. Off unless the config has
 * `[server] http = "127.0.0.1:7700"`.
 *
 * - `POST /rpc`: one JSON-RPC request in the body, its response in the reply. No `initialize` needed.
 *   Subscriptions make no sense here (the call ends with the reply).
 * - `GET /ws`: a WebSocket. One JSON-RPC message per text frame, exactly as on the socket: call
 *   `initialize` first; subscriptions push `board.event` / `trace.event` notifications.
 * - `GET /health`: `{"ok":true}`, without a token.
 *
 * Every other request needs a token: `Authorization: Bearer <token>`, or `?token=<token>` on `/ws`
 * (browsers cannot set headers on a WebSocket). The owner token (`<stateDir>/token`) can do anything;
 * a member token can only call `member.tool` (see tokens.ts).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";
import { code, notify, PROTOCOL } from "../proto/rpc.js";
import { RpcError } from "../rpc/error.js";
import { MAX_FRAME } from "../rpc/framing.js";
import type { Connection, MemberPrincipal, RequestContext, RpcHandler } from "../rpc/server.js";
import { sameToken, type MemberTokens } from "./tokens.js";

export interface HttpDoor {
  /** e.g. http://127.0.0.1:7700 */
  readonly url: string;
  /** Open WebSocket connections. */
  readonly connections: number;
  /** Tells WebSocket clients the daemon is going, then closes everything. */
  close(reason: string | null): Promise<void>;
}

export interface HttpDoorOptions {
  /** "host:port"; port 0 picks a free one. */
  address: string;
  handler: RpcHandler;
  ownerToken: string;
  memberTokens: MemberTokens;
  log: (message: string) => void;
}

type Caller = { kind: "owner" } | { kind: "member"; principal: MemberPrincipal };

type Id = string | number | null;
interface Reply {
  jsonrpc: "2.0";
  id: Id;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** Connection ids for the network door start here, apart from the socket's. */
let nextConnectionId = 1_000_000_000;

export function parseAddress(address: string): { host: string; port: number } {
  if (address.includes("/")) throw new Error(`server.http must be "host:port", not ${JSON.stringify(address)}`);
  let url: URL;
  try {
    url = new URL(`http://${address}`);
  } catch {
    throw new Error(`server.http must be "host:port", not ${JSON.stringify(address)}`);
  }
  if (url.port === "" && !/:0$/.test(address)) throw new Error(`server.http needs a port: ${JSON.stringify(address)}`);
  if (url.pathname !== "/" || url.username !== "" || url.search !== "") {
    throw new Error(`server.http must be "host:port", not ${JSON.stringify(address)}`);
  }
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  return { host, port: url.port === "" ? 0 : Number(url.port) };
}

export function isLoopback(host: string): boolean {
  return host === "localhost" || host === "::1" || /^127\./.test(host);
}

function errorReply(id: Id, err: unknown): Reply {
  if (err instanceof RpcError) {
    return { jsonrpc: "2.0", id, error: { code: err.code, message: err.message, ...(err.data !== undefined ? { data: err.data } : {}) } };
  }
  return { jsonrpc: "2.0", id, error: { code: code.INTERNAL, message: "internal error" } };
}

/** Checks one JSON-RPC request; a string is the error message for an invalid one. */
function readRequest(raw: unknown): { id: Id | undefined; method: string; params: unknown } | string {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return "a request must be one JSON object";
  const r = raw as Record<string, unknown>;
  if (r["jsonrpc"] !== "2.0") return 'jsonrpc must be "2.0"';
  if (typeof r["method"] !== "string") return "method must be a string";
  const id = r["id"];
  if (id !== undefined && id !== null && typeof id !== "string" && typeof id !== "number") return "id must be a string, a number or null";
  const params = r["params"];
  if (params !== undefined && (typeof params !== "object" || params === null)) return "params must be an object or an array";
  return { id: id as Id | undefined, method: r["method"], params: params ?? null };
}

/** Runs one request. The reply is null for a notification. `hooks` run once the reply is sent. */
async function answer(
  handler: RpcHandler,
  connection: Connection,
  caller: Caller,
  raw: unknown,
): Promise<{ reply: Reply | null; hooks: (() => void)[] }> {
  const hooks: (() => void)[] = [];
  const req = readRequest(raw);
  if (typeof req === "string") return { reply: { jsonrpc: "2.0", id: null, error: { code: code.INVALID_REQUEST, message: req } }, hooks };
  const context: RequestContext = {
    connection,
    afterReply: (fn) => hooks.push(fn),
    ...(caller.kind === "member" ? { principal: caller.principal } : {}),
  };
  let reply: Reply;
  try {
    reply = { jsonrpc: "2.0", id: req.id ?? null, result: await handler.call(context, req.method, req.params) };
  } catch (err) {
    reply = errorReply(req.id ?? null, err);
    if (!(err instanceof RpcError)) hooks.length = 0;
  }
  return { reply: req.id === undefined ? null : reply, hooks };
}

function runHooks(hooks: readonly (() => void)[]): void {
  for (const fn of hooks) {
    try {
      fn();
    } catch {
      // a hook's failure is its own
    }
  }
}

function setCors(res: ServerResponse): void {
  // Tokens, not cookies, guard every call, so any origin (the desktop app's included) may ask.
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Headers", "Authorization, Content-Type");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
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

/** A connection that lives for one HTTP request: nothing can be pushed to it. */
function oneShotConnection(): Connection & { end(): void } {
  let closed = false;
  return {
    id: nextConnectionId++,
    notify: () => {},
    writableLength: 0,
    onceDrain: (fn) => setImmediate(fn),
    get isClosed() {
      return closed;
    },
    destroy: () => {
      closed = true;
    },
    end: () => {
      closed = true;
    },
  };
}

function wsConnection(ws: WebSocket): Connection {
  const id = nextConnectionId++;
  const isClosed = (): boolean => ws.readyState !== ws.OPEN;
  return {
    id,
    notify(method, params) {
      if (isClosed()) return;
      try {
        const text = JSON.stringify({ jsonrpc: "2.0", method, params });
        if (text.length > MAX_FRAME) return;
        ws.send(text);
      } catch {
        // dropped, as on the socket
      }
    },
    get writableLength() {
      return ws.bufferedAmount;
    },
    onceDrain(fn) {
      const check = (): void => {
        if (isClosed() || ws.bufferedAmount === 0) fn();
        else setTimeout(check, 20);
      };
      setTimeout(check, 0);
    },
    get isClosed() {
      return isClosed();
    },
    destroy() {
      ws.terminate();
    },
  };
}

export async function openHttpDoor(o: HttpDoorOptions): Promise<HttpDoor> {
  const { host, port } = parseAddress(o.address);

  const callerOf = (token: string | null): Caller | null => {
    if (token === null || token === "") return null;
    if (sameToken(token, o.ownerToken)) return { kind: "owner" };
    const grant = o.memberTokens.lookup(token);
    return grant === null ? null : { kind: "member", principal: { board: grant.board, handle: grant.handle, signal: grant.signal } };
  };
  const bearer = (req: IncomingMessage): string | null => {
    const h = req.headers.authorization;
    return typeof h === "string" && h.startsWith("Bearer ") ? h.slice(7).trim() : null;
  };

  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME });
  const sockets = new Set<WebSocket>();

  const server = createServer((req, res) => {
    void (async () => {
      setCors(res);
      const path = new URL(req.url ?? "/", "http://x").pathname;
      if (req.method === "OPTIONS") {
        res.writeHead(204).end();
        return;
      }
      if (path === "/health" && req.method === "GET") {
        sendJson(res, 200, { ok: true });
        return;
      }
      if (path !== "/rpc") {
        sendJson(res, 404, { error: "not found: use POST /rpc or GET /ws" });
        return;
      }
      if (req.method !== "POST") {
        sendJson(res, 405, { error: "use POST" });
        return;
      }
      const caller = callerOf(bearer(req));
      if (caller === null) {
        res.setHeader("WWW-Authenticate", "Bearer");
        sendJson(res, 401, { error: "a token is needed: Authorization: Bearer <token>" });
        return;
      }
      const body = await readBody(req);
      if (body === null) {
        sendJson(res, 413, { error: "the request is too large" });
        return;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(body);
      } catch {
        sendJson(res, 200, { jsonrpc: "2.0", id: null, error: { code: code.PARSE, message: "the body is not JSON" } });
        return;
      }
      const connection = oneShotConnection();
      try {
        // Each HTTP call is its own short connection, so it is initialized for the caller.
        const ctx: RequestContext = {
          connection,
          afterReply: () => {},
          ...(caller.kind === "member" ? { principal: caller.principal } : {}),
        };
        await o.handler.call(ctx, "initialize", { protocol: PROTOCOL, client: { name: "http", version: "1" } });
        const { reply, hooks } = await answer(o.handler, connection, caller, raw);
        if (reply === null) res.writeHead(204).end();
        else sendJson(res, 200, reply);
        runHooks(hooks);
      } finally {
        connection.end();
        o.handler.closed(connection);
      }
    })().catch((err: unknown) => {
      o.log(`http: ${err instanceof Error ? err.message : String(err)}`);
      if (!res.headersSent) sendJson(res, 500, { error: "internal error" });
      else res.destroy();
    });
  });

  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => {});
    const url = new URL(req.url ?? "/", "http://x");
    if (url.pathname !== "/ws") {
      socket.end("HTTP/1.1 404 Not Found\r\n\r\n");
      return;
    }
    const caller = callerOf(bearer(req) ?? url.searchParams.get("token"));
    if (caller === null) {
      socket.end("HTTP/1.1 401 Unauthorized\r\nWWW-Authenticate: Bearer\r\n\r\n");
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      sockets.add(ws);
      const connection = wsConnection(ws);
      let gone = false;
      const close = (): void => {
        if (gone) return;
        gone = true;
        sockets.delete(ws);
        o.handler.closed(connection);
      };
      ws.on("error", () => {});
      ws.on("close", close);
      ws.on("message", (data, isBinary) => {
        if (isBinary) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: code.INVALID_REQUEST, message: "send text frames" } }));
          return;
        }
        let raw: unknown;
        try {
          raw = JSON.parse(String(data));
        } catch {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: code.PARSE, message: "the frame is not JSON" } }));
          return;
        }
        void answer(o.handler, connection, caller, raw).then(({ reply, hooks }) => {
          if (connection.isClosed) return;
          if (reply !== null) ws.send(JSON.stringify(reply));
          runHooks(hooks);
        });
      });
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
  server.on("error", (err) => o.log(`http: ${err.message}`));
  const bound = server.address() as AddressInfo;
  const shownHost = bound.family === "IPv6" ? `[${bound.address}]` : bound.address;
  const url = `http://${shownHost}:${bound.port}`;
  if (!isLoopback(bound.address)) o.log(`http: listening on ${url}, reachable from other machines; keep the token secret`);

  return {
    url,
    get connections() {
      return sockets.size;
    },
    async close(reason) {
      for (const ws of sockets) {
        try {
          ws.send(JSON.stringify({ jsonrpc: "2.0", method: notify.SHUTTING_DOWN, params: { reason } }));
          ws.close(1001, "daemon shutting down");
        } catch {
          ws.terminate();
        }
      }
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
        setTimeout(() => {
          for (const ws of sockets) ws.terminate();
          resolve();
        }, 1000).unref();
      });
      wss.close();
    },
  };
}
