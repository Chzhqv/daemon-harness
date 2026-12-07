import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { code } from "../proto/rpc.js";
import { RpcError } from "./error.js";
import { MAX_FRAME } from "./framing.js";
import {
  serveConnection,
  type Connection,
  type RequestContext,
  type RpcHandler,
  type ServeOptions,
} from "./server.js";
import { listenUnix, type UnixServer } from "./unix.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Msg = Record<string, any>;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(condition: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!condition()) {
    if (Date.now() > deadline) {
      throw new Error("waitFor timed out");
    }
    await sleep(5);
  }
}

class Latch {
  open = false;
  readonly #waiters: Array<() => void> = [];
  wait(): Promise<void> {
    return this.open ? Promise.resolve() : new Promise((resolve) => this.#waiters.push(resolve));
  }
  release(): void {
    this.open = true;
    for (const waiter of this.#waiters.splice(0)) {
      waiter();
    }
  }
}

/** A raw client: writes frames, reads JSON lines. */
class Peer {
  readonly socket: Socket;
  #text = "";
  readonly #lines: string[] = [];
  #ended = false;
  #wake: (() => void) | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (data: string) => {
      this.#text += data;
      for (let i = this.#text.indexOf("\n"); i >= 0; i = this.#text.indexOf("\n")) {
        this.#lines.push(this.#text.slice(0, i));
        this.#text = this.#text.slice(i + 1);
      }
      this.#wake?.();
    });
    const done = (): void => {
      this.#ended = true;
      this.#wake?.();
    };
    socket.on("end", done);
    socket.on("close", done);
    socket.on("error", done);
  }

  send(...frames: string[]): void {
    this.socket.write(frames.map((f) => `${f}\n`).join(""));
  }

  /** The next JSON line, or null at end of stream. */
  async next(): Promise<Msg | null> {
    const deadline = Date.now() + 5000;
    for (;;) {
      const line = this.#lines.shift();
      if (line !== undefined) {
        return JSON.parse(line) as Msg;
      }
      if (this.#ended) {
        return null;
      }
      if (Date.now() > deadline) {
        throw new Error("Peer.next timed out");
      }
      await new Promise<void>((resolve) => {
        this.#wake = resolve;
        setTimeout(resolve, 50);
      });
    }
  }

  async all(): Promise<Msg[]> {
    const out: Msg[] = [];
    for (let m = await this.next(); m !== null; m = await this.next()) {
      out.push(m);
    }
    return out;
  }
}

const request = (id: unknown, method: string, params?: unknown): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, ...(params === undefined ? {} : { params }) });

class TestHandler implements RpcHandler {
  closedCount = 0;
  readonly closedConnections: Connection[] = [];
  readonly seenIds: number[] = [];
  hookRan = 0;
  running = 0;
  maxRunning = 0;
  heldStarted = 0;
  heldFinished = 0;
  floodQueued = 0;
  held: Connection | null = null;
  readonly gate = new Latch();

  async call(ctx: RequestContext, method: string, params: unknown): Promise<unknown> {
    this.seenIds.push(ctx.connection.id);
    switch (method) {
      case "echo":
        return params;
      case "slow": {
        const ms = typeof params === "number" ? params : 0;
        await sleep(ms);
        return ms;
      }
      case "fail":
        throw new RpcError(-32001, "thread not found", { thread: "t1" });
      case "notify":
        ctx.connection.notify("tick", { n: 1 });
        ctx.connection.notify("tick", { n: 2 });
        return null;
      case "hang":
        return new Promise(() => {});
      case "boom":
        throw new Error("boom");
      case "big":
        return "x".repeat(MAX_FRAME);
      case "bigint":
        return 1n;
      case "bignote":
        ctx.connection.notify("n", "x".repeat(MAX_FRAME));
        ctx.connection.notify("small", 1);
        return "done";
      case "after":
        ctx.afterReply(() => ctx.connection.notify("tick", { from: "hook" }));
        return "reply";
      case "hook_then_boom":
        ctx.afterReply(() => this.hookRan++);
        throw new Error("boom");
      case "hook_then_fail":
        ctx.afterReply(() => this.hookRan++);
        throw new RpcError(-32001, "no");
      case "probe_closed":
        await sleep(100);
        return this.closedCount;
      case "gate": {
        this.running++;
        this.maxRunning = Math.max(this.maxRunning, this.running);
        await this.gate.wait();
        this.running--;
        return params;
      }
      case "held":
        this.heldStarted++;
        this.held = ctx.connection;
        ctx.afterReply(() => this.hookRan++);
        await this.gate.wait();
        this.heldFinished++;
        return "late";
      case "flood":
        for (let i = 0; i < 200; i++) {
          ctx.connection.notify("flood", "x".repeat(64 * 1024));
        }
        this.floodQueued = ctx.connection.writableLength;
        return null;
      case "storm":
        for (let i = 0; i < 100; i++) {
          for (let j = 0; j < 500; j++) {
            ctx.connection.notify("storm", { i, j });
          }
          await new Promise((resolve) => setImmediate(resolve));
        }
        return "stormed";
      default:
        throw new RpcError(code.METHOD_NOT_FOUND, "no such method");
    }
  }

  closed(connection: Connection): void {
    this.closedCount++;
    this.closedConnections.push(connection);
  }
}

interface Rig {
  dir: string;
  path: string;
  server: UnixServer;
  handler: TestHandler;
  connections: Connection[];
  peer(): Promise<Peer>;
  silent(): Promise<Socket>;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

async function start(options: ServeOptions = {}, handler = new TestHandler()): Promise<Rig> {
  const dir = await mkdtemp("/tmp/daemon-rpc-");
  const path = join(dir, "s.sock");
  const served: Socket[] = [];
  const connections: Connection[] = [];
  const server = await listenUnix(path, (socket) => {
    served.push(socket);
    connections.push(serveConnection(socket, handler, options));
  });
  const clients: Socket[] = [];
  const open = (): Promise<Socket> =>
    new Promise((resolve, reject) => {
      const socket = connect(path);
      clients.push(socket);
      socket.on("error", () => {});
      socket.once("error", reject);
      socket.once("connect", () => resolve(socket));
    });
  cleanups.push(async () => {
    for (const socket of [...clients, ...served]) {
      socket.destroy();
    }
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    dir,
    path,
    server,
    handler,
    connections,
    peer: async () => new Peer(await open()),
    silent: open,
  };
}

/** Sends frames, half-closes, and returns every reply until the server closes. */
async function exchange(rig: Rig, ...frames: string[]): Promise<Msg[]> {
  const peer = await rig.peer();
  peer.send(...frames);
  peer.socket.end();
  return peer.all();
}

/** Fails the test if anything escapes to the process: an uncaught exception or unhandled rejection. */
function watchEscapes(): { errors: unknown[] } {
  const errors: unknown[] = [];
  const record = (e: unknown): void => {
    errors.push(e);
  };
  process.on("uncaughtException", record);
  process.on("unhandledRejection", record);
  cleanups.push(() => {
    process.off("uncaughtException", record);
    process.off("unhandledRejection", record);
  });
  return { errors };
}

describe("serveConnection", () => {
  it("answers a request and echoes the result", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "echo", { a: [1, 2] }), request(2, "echo"));
    expect(replies[0]).toEqual({ jsonrpc: "2.0", id: 1, result: { a: [1, 2] } });
    // Absent params reach the handler as null.
    expect(replies[1]).toEqual({ jsonrpc: "2.0", id: 2, result: null });
  });

  it("keeps code, message and data of a thrown RpcError", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "fail"), request(2, "nope"));
    expect(replies[0]?.["error"]).toEqual({ code: -32001, message: "thread not found", data: { thread: "t1" } });
    expect(replies[1]?.["error"]?.["code"]).toBe(code.METHOD_NOT_FOUND);
  });

  it("replies may arrive out of order", async () => {
    const rig = await start();
    const peer = await rig.peer();
    // The first request is held until the second has been answered: no clock decides the order.
    peer.send(request(1, "gate", 1));
    await waitFor(() => rig.handler.running === 1);
    peer.send(request(2, "echo", 2));
    expect((await peer.next())?.["id"]).toBe(2);
    rig.handler.gate.release();
    expect((await peer.next())?.["id"]).toBe(1);
  });

  it("sends the notifications a handler makes", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "notify"));
    expect(replies.map((r) => r["method"] ?? r["id"])).toEqual(["tick", "tick", 1]);
    expect(replies[0]?.["params"]).toEqual({ n: 1 });
    expect(replies[1]?.["params"]).toEqual({ n: 2 });
  });

  it("ignores client notifications", async () => {
    const rig = await start();
    const replies = await exchange(
      rig,
      JSON.stringify({ jsonrpc: "2.0", method: "echo", params: 1 }),
      request(9, "echo", 2),
    );
    expect(replies).toEqual([{ jsonrpc: "2.0", id: 9, result: 2 }]);
  });

  it("answers an unparsable frame with -32700 and keeps the connection", async () => {
    const rig = await start();
    const replies = await exchange(rig, "{not json", request(1, "echo", "ok"));
    expect(replies[0]?.["error"]?.["code"]).toBe(code.PARSE);
    expect(replies[0]?.["id"]).toBeNull();
    expect(replies[1]?.["result"]).toBe("ok");
  });

  it("answers a batch with -32600 and closes the connection", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.send('[{"jsonrpc":"2.0","id":1,"method":"echo"}]', request(2, "echo", 1));
    // No half-close from this side: the server closes by itself.
    const replies = await peer.all();
    expect(replies).toHaveLength(1);
    expect(replies[0]?.["error"]?.["code"]).toBe(code.INVALID_REQUEST);
    expect(replies[0]?.["id"]).toBeNull();
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("answers malformed requests with -32600", async () => {
    const rig = await start();
    const replies = await exchange(
      rig,
      "42",
      '{"jsonrpc":"2.0","id":3}',
      '{"jsonrpc":"2.0","id":{"x":1},"method":"echo"}',
    );
    expect(replies).toHaveLength(3);
    expect(replies.map((r) => r["error"]?.["code"])).toEqual([-32600, -32600, -32600]);
    expect(replies.map((r) => r["id"])).toEqual([null, 3, null]);
  });

  it("answers an object without id or method, and ignores replies", async () => {
    const rig = await start();
    const replies = await exchange(
      rig,
      '{"jsonrpc":"2.0"}',
      '{"foo":1}',
      '{"jsonrpc":"2.0","method":5}',
      '{"jsonrpc":"2.0","method":"echo"}',
      '{"jsonrpc":"2.0","id":1,"result":2}',
      '{"jsonrpc":"2.0","id":null,"error":{"code":1,"message":"m"}}',
      request(4, "echo", 1),
    );
    expect(replies).toHaveLength(4);
    for (const r of replies.slice(0, 3)) {
      expect(r["error"]?.["code"]).toBe(code.INVALID_REQUEST);
      expect(r["id"]).toBeNull();
    }
    expect(replies[3]?.["result"]).toBe(1);
  });

  it("echoes string and null ids", async () => {
    const rig = await start();
    const replies = await exchange(rig, request("abc", "echo", true), request(null, "echo", 4));
    expect(replies[0]).toMatchObject({ id: "abc", result: true });
    expect(replies[1]).toMatchObject({ id: null, result: 4 });
  });

  it("turns a handler throw into -32603 and keeps the connection", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "boom"), request(2, "echo", 1));
    expect(replies[0]?.["error"]?.["code"]).toBe(code.INTERNAL);
    expect(replies[1]?.["result"]).toBe(1);
  });

  it("turns a synchronous throw in call() into -32603", async () => {
    const handler: RpcHandler = {
      call: () => {
        throw new Error("sync");
      },
      closed: () => {},
    };
    const rig = await start({}, handler as TestHandler);
    const replies = await exchange(rig, request(1, "x"), request(2, "y"));
    expect(replies.map((r) => r["error"]?.["code"])).toEqual([-32603, -32603]);
  });

  it("turns an unserializable result into an error reply", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "bigint"), request(2, "echo", 1));
    expect(replies[0]?.["error"]).toMatchObject({ code: code.INTERNAL });
    expect(replies[1]?.["result"]).toBe(1);
  });

  it("runs closed once per connection and gives distinct ids", async () => {
    const rig = await start();
    await exchange(rig, request(1, "echo"));
    await exchange(rig, request(1, "echo"));
    await waitFor(() => rig.handler.closedCount === 2);
    await sleep(30);
    expect(rig.handler.closedCount).toBe(2);
    const [a, b] = rig.handler.closedConnections;
    expect(a?.id).not.toBe(b?.id);
    expect(rig.handler.seenIds).toHaveLength(2);
  });

  it("serves a long-lived connection", async () => {
    const rig = await start();
    const peer = await rig.peer();
    for (let i = 0; i < 500; i++) {
      peer.send(request(i, "echo", i));
      expect((await peer.next())?.["result"]).toBe(i);
    }
  });

  it("keeps U+2028 inside a string", async () => {
    const rig = await start();
    const text = "line sep end";
    const replies = await exchange(rig, request(1, "echo", text));
    expect(replies[0]?.["result"]).toBe(text);
  });

  it("counts a final line without LF as a frame", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.socket.write(request(1, "echo", 5));
    peer.socket.end();
    expect((await peer.all())[0]?.["result"]).toBe(5);
  });

  it("answers invalid UTF-8 with -32600 and closes", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.socket.write(Buffer.from([0xff, 0xfe, 0x0a]));
    const replies = await peer.all();
    expect(replies).toHaveLength(1);
    expect(replies[0]?.["error"]?.["code"]).toBe(code.INVALID_REQUEST);
    expect(replies[0]?.["id"]).toBeNull();
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("answers an oversize frame with -32600 and closes", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.socket.write(Buffer.alloc(MAX_FRAME + 2, 0x78));
    const replies = await peer.all();
    expect(replies[0]?.["error"]?.["code"]).toBe(code.INVALID_REQUEST);
    expect(replies[0]?.["id"]).toBeNull();
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("answers framing errors only: a client that vanishes mid-reply gets no crash", async () => {
    const { errors } = watchEscapes();
    const rig = await start();
    const socket = await rig.silent();
    socket.write(request(1, "big") + "\n" + request(2, "echo", 1) + "\n");
    socket.destroy();
    await waitFor(() => rig.handler.closedCount === 1);
    expect(errors).toEqual([]);
  });

  it("turns an oversize response into 'response too large' and keeps the connection", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "big"), request(2, "echo", "ok"));
    expect(replies[0]?.["error"]).toMatchObject({ code: code.INTERNAL, message: "response too large" });
    expect(replies[0]?.["id"]).toBe(1);
    expect(replies[1]?.["result"]).toBe("ok");
  });

  it("answers with id null when the id is too large to echo", async () => {
    const rig = await start();
    const longId = "i".repeat(MAX_FRAME - 60);
    const replies = await exchange(rig, request(longId, "fail"));
    expect(replies[0]?.["id"]).toBeNull();
    expect(replies[0]?.["error"]?.["code"]).toBe(code.INTERNAL);
  });

  it("drops an oversize notification alone", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "bignote"));
    expect(replies.map((r) => r["method"] ?? r["result"])).toEqual(["small", "done"]);
  });

  it("runs afterReply hooks after the reply, never before", async () => {
    const rig = await start();
    const peer = await rig.peer();
    for (let id = 1; id <= 20; id++) {
      peer.send(request(id, "after"));
    }
    let replies = 0;
    let ticks = 0;
    while (replies < 20 || ticks < 20) {
      const frame = await peer.next();
      expect(frame).not.toBeNull();
      if (frame?.["method"] !== undefined) {
        expect(replies, `a notification overtook its reply: ${JSON.stringify(frame)}`).toBeGreaterThan(ticks);
        ticks++;
      } else {
        expect(frame?.["result"]).toBe("reply");
        replies++;
      }
    }
  });

  it("runs afterReply hooks for errors but not for unexpected throws", async () => {
    const rig = await start();
    const replies = await exchange(rig, request(1, "hook_then_boom"), request(2, "hook_then_fail"));
    expect(replies[0]?.["error"]?.["code"]).toBe(code.INTERNAL);
    expect(replies[1]?.["error"]?.["code"]).toBe(-32001);
    expect(rig.handler.hookRan).toBe(1);
  });

  it("runs closed after requests already sent have replied on a half-closed socket", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.send(request(1, "probe_closed"));
    peer.socket.end();
    // Half-closed: the request still runs, and closed has not fired while it does.
    expect((await peer.next())?.["result"]).toBe(0);
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("ends the socket when the half-close grace runs out", async () => {
    const rig = await start({ halfCloseGraceMs: 100 });
    const peer = await rig.peer();
    peer.send(request(1, "hang"));
    peer.socket.end();
    expect(await peer.all()).toEqual([]);
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("bounds in-flight requests per connection", async () => {
    const rig = await start({ maxInflight: 4 });
    const peer = await rig.peer();
    const total = 12;
    for (let id = 0; id < total; id++) {
      peer.send(request(id, "gate", id));
    }
    await waitFor(() => rig.handler.running === 4);
    await sleep(100);
    expect(rig.handler.running).toBe(4);
    rig.handler.gate.release();
    const ids: number[] = [];
    for (let i = 0; i < total; i++) {
      ids.push((await peer.next())?.["result"]);
    }
    expect(ids.sort((a, b) => a - b)).toEqual([...Array(total).keys()]);
    expect(rig.handler.maxRunning).toBe(4);
  });

  it("drops notify after close without throwing, and runs drain waiters", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.send(request(1, "echo"));
    await peer.next();
    peer.socket.destroy();
    await waitFor(() => rig.handler.closedCount === 1);
    const connection = rig.handler.closedConnections[0] as Connection;
    expect(connection.isClosed).toBe(true);
    expect(() => connection.notify("late", { a: 1 })).not.toThrow();
    let drained = 0;
    connection.onceDrain(() => drained++);
    await sleep(10);
    expect(drained).toBe(1);
  });

  it("runs onceDrain when the queue empties", async () => {
    const rig = await start();
    const peer = await rig.peer();
    peer.send(request(1, "echo"));
    await peer.next();
    const connection = rig.connections[0] as Connection;
    connection.notify("a", "x".repeat(1024 * 1024));
    let drained = false;
    connection.onceDrain(() => {
      drained = true;
    });
    expect(drained).toBe(false);
    for (let i = 0; i < 1; i++) {
      await peer.next();
    }
    await waitFor(() => drained);
    expect(connection.writableLength).toBe(0);
  });
});

describe("a client that dies or stalls", () => {
  it("SIGKILL of a client with a slow request leaves the server serving others", async () => {
    const { errors } = watchEscapes();
    const rig = await start({ halfCloseGraceMs: 300 });
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const net = require("node:net");
         const s = net.connect(process.env.SOCK);
         s.on("error", () => {});
         s.on("connect", () => {
           s.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "held", params: null }) + "\\n", () => console.log("sent"));
         });
         setInterval(() => {}, 1000);`,
      ],
      { env: { ...process.env, SOCK: rig.path }, stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(() => {
      child.kill("SIGKILL");
    });
    await waitFor(() => rig.handler.heldStarted === 1);
    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
    // The handler is still running; its connection is closed once the half-close grace runs out.
    await waitFor(() => rig.handler.closedCount === 1);
    expect(rig.handler.heldFinished).toBe(0);
    expect((rig.handler.held as Connection).isClosed).toBe(true);
    // Let the late handler finish: its reply is dropped quietly and its hook does not run.
    rig.handler.gate.release();
    await waitFor(() => rig.handler.heldFinished === 1);
    await sleep(50);
    expect(rig.handler.hookRan).toBe(0);
    expect(rig.handler.closedCount).toBe(1);
    // A second client still works.
    const replies = await exchange(rig, request(1, "echo", "alive"));
    expect(replies[0]?.["result"]).toBe("alive");
    expect(errors).toEqual([]);
  });

  it("SIGKILL of an idle client closes the connection at once", async () => {
    const rig = await start();
    const child = spawn(
      process.execPath,
      ["-e", `const s = require("node:net").connect(process.env.SOCK); s.on("connect", () => console.log("up")); setInterval(() => {}, 1000);`],
      { env: { ...process.env, SOCK: rig.path }, stdio: ["ignore", "pipe", "inherit"] },
    );
    cleanups.push(() => {
      child.kill("SIGKILL");
    });
    await waitFor(() => rig.connections.length === 1);
    child.kill("SIGKILL");
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("destroys a connection whose peer stops reading, and leaves others alone", async () => {
    const { errors } = watchEscapes();
    const rig = await start({ stallMs: 200, stallBytes: 64 * 1024 });
    const other = await rig.peer();
    other.send(request(1, "echo", 1));
    expect((await other.next())?.["result"]).toBe(1);
    // The stalled peer sends a request and never reads the flood of notifications.
    const stalled = await rig.silent();
    stalled.write(request(1, "flood") + "\n");
    await waitFor(() => rig.handler.floodQueued > 64 * 1024);
    await waitFor(() => rig.handler.closedCount === 1, 3000);
    expect((rig.handler.closedConnections[0] as Connection).isClosed).toBe(true);
    other.send(request(2, "echo", 2));
    expect((await other.next())?.["result"]).toBe(2);
    expect(rig.handler.closedCount).toBe(1);
    expect(errors).toEqual([]);
  });

  it("survives a notify storm to a peer that has gone", async () => {
    const { errors } = watchEscapes();
    const rig = await start();
    const peer = await rig.peer();
    peer.send(request(1, "storm"));
    // First notification arrives, then the peer vanishes while the storm goes on.
    expect((await peer.next())?.["method"]).toBe("storm");
    peer.socket.destroy();
    await waitFor(() => rig.handler.closedCount === 1);
    // And a storm on a connection that is already gone.
    const connection = rig.handler.closedConnections[0] as Connection;
    expect(() => {
      for (let i = 0; i < 100_000; i++) {
        connection.notify("storm", { i });
      }
    }).not.toThrow();
    await sleep(100);
    const replies = await exchange(rig, request(1, "echo", "alive"));
    expect(replies[0]?.["result"]).toBe("alive");
    expect(errors).toEqual([]);
  });
});

// A child process can run the .ts sources if `.js` specifiers resolve to `.ts` files.
const RESOLVE_HOOK = `registerHooks({
  resolve(specifier, context, next) {
    try { return next(specifier, context); }
    catch (error) {
      if (specifier.startsWith(".") && specifier.endsWith(".js")) return next(specifier.slice(0, -3) + ".ts", context);
      throw error;
    }
  },
});`;

describe("timers", () => {
  it("leaves nothing behind: a child that serves and closes exits on its own", async () => {
    const dir = await mkdtemp("/tmp/daemon-rpc-");
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    const serverUrl = new URL("./server.ts", import.meta.url).href;
    const unixUrl = new URL("./unix.ts", import.meta.url).href;
    const script = `
      import { registerHooks } from "node:module";
      ${RESOLVE_HOOK}
      const { serveConnection } = await import(${JSON.stringify(serverUrl)});
      const { listenUnix, connectUnix } = await import(${JSON.stringify(unixUrl)});
      let conn = null;
      const handler = {
        call: (ctx) => { conn = ctx.connection; return new Promise(() => {}); },
        closed: () => console.log("closed"),
      };
      const server = await listenUnix(process.env.SOCK, (s) => serveConnection(s, handler, { stallBytes: 1024 }));
      const c = await connectUnix(process.env.SOCK);
      c.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "hang" }) + "\\n");
      while (conn === null) await new Promise((r) => setTimeout(r, 5));
      c.end(); // half-close with a request running: arms the 300 s grace timer
      await new Promise((r) => setTimeout(r, 50));
      conn.notify("big", "y".repeat(8 * 1024 * 1024)); // the client does not read: arms the stall timer
      await new Promise((r) => setTimeout(r, 50));
      conn.destroy();
      c.destroy();
      await server.close();
      console.log("done");
    `;
    const started = Date.now();
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: { ...process.env, SOCK: join(dir, "s.sock") },
      stdio: ["ignore", "pipe", "inherit"],
    });
    let out = "";
    child.stdout.on("data", (d: Buffer) => {
      out += d.toString();
    });
    const killer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) =>
      child.once("exit", (c, signal) => resolve({ code: c, signal })),
    );
    clearTimeout(killer);
    expect(exit).toEqual({ code: 0, signal: null });
    expect(out).toContain("closed");
    expect(out).toContain("done");
    expect(Date.now() - started).toBeLessThan(10_000);
  });
});
