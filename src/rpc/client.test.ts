import { mkdtemp, rm } from "node:fs/promises";
import type { Socket } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { code } from "../proto/rpc.js";
import { RpcClient } from "./client.js";
import { RpcError } from "./error.js";
import { MAX_FRAME } from "./framing.js";
import { serveConnection, type Connection, type RequestContext, type RpcHandler } from "./server.js";
import { connectUnix, listenUnix } from "./unix.js";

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

/** The server end of a fake daemon: reads JSON lines, writes frames. */
class Peer {
  readonly socket: Socket;
  #text = "";
  readonly #lines: string[] = [];
  readonly raw: string[] = [];
  #ended = false;
  #wake: (() => void) | null = null;

  constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding("utf8");
    socket.on("data", (data: string) => {
      this.#text += data;
      for (let i = this.#text.indexOf("\n"); i >= 0; i = this.#text.indexOf("\n")) {
        const line = this.#text.slice(0, i);
        this.#lines.push(line);
        this.raw.push(line);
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

  send(frame: unknown): void {
    this.socket.write(`${typeof frame === "string" ? frame : JSON.stringify(frame)}\n`);
  }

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

const STATUS = { uptime_ms: 5, started_ms: 1, build: "t", running: 0, threads_loaded: 0, connections: 1 };

class TestHandler implements RpcHandler {
  closedCount = 0;
  gated = 0;
  held: Connection | null = null;
  readonly gate = new Latch();

  async call(ctx: RequestContext, method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case "echo":
        return params;
      case "slow":
        await sleep(typeof params === "number" ? params : 0);
        return params;
      case "gate":
        this.gated++;
        await this.gate.wait();
        return params;
      case "fail":
        throw new RpcError(-32001, "thread not found", { thread: "t1" });
      case "notify":
        ctx.connection.notify("tick", { n: 1 });
        ctx.connection.notify("tick", { n: 2 });
        return null;
      case "hang":
        this.held = ctx.connection;
        return new Promise(() => {});
      case "daemon.status":
        return STATUS;
      case "initialize":
        return { protocol: "not a number" };
      default:
        throw new RpcError(code.METHOD_NOT_FOUND, "no such method");
    }
  }

  closed(): void {
    this.closedCount++;
  }
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

interface Rig {
  path: string;
  handler: TestHandler;
  /** A client on a fresh connection to the real server. */
  client(onNotification?: (method: string, params: unknown) => void): Promise<RpcClient>;
  /** The next connection the fake server side accepts, when `fake` was asked for. */
  accepted: Peer[];
}

/** `fake` serves the connections by hand instead of with serveConnection. */
async function start(fake = false): Promise<Rig> {
  const dir = await mkdtemp("/tmp/daemon-rpc-");
  const path = join(dir, "s.sock");
  const handler = new TestHandler();
  const sockets: Socket[] = [];
  const accepted: Peer[] = [];
  const server = await listenUnix(path, (socket) => {
    sockets.push(socket);
    if (fake) {
      accepted.push(new Peer(socket));
    } else {
      serveConnection(socket, handler);
    }
  });
  cleanups.push(async () => {
    for (const socket of sockets) {
      socket.destroy();
    }
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return {
    path,
    handler,
    accepted,
    async client(onNotification) {
      const socket = await connectUnix(path);
      const client = new RpcClient(socket, onNotification);
      cleanups.push(() => {
      socket.destroy();
    });
      return client;
    },
  };
}

describe("RpcClient", () => {
  it("round-trips calls, with absent params as null", async () => {
    const rig = await start();
    const client = await rig.client();
    expect(await client.callRaw("echo", { a: [1, 2] })).toEqual({ a: [1, 2] });
    expect(await client.callRaw("echo", 7)).toBe(7);
    expect(await client.callRaw("echo")).toBeNull();
    expect(await client.call("daemon.status", {})).toMatchObject({ uptime_ms: 5, running: 0 });
  });

  it("rejects with the code, message and data of a server error", async () => {
    const rig = await start();
    const client = await rig.client();
    const e = await client.callRaw("fail").catch((x: unknown) => x);
    expect(e).toBeInstanceOf(RpcError);
    expect(e).toMatchObject({ code: -32001, message: "thread not found", data: { thread: "t1" } });
    const missing = await client.callRaw("nope").catch((x: unknown) => x);
    expect(missing).toMatchObject({ code: code.METHOD_NOT_FOUND });
  });

  it("rejects a bad result with -32603 'bad result for <method>'", async () => {
    const rig = await start();
    const client = await rig.client();
    const e = await client.call("initialize", { protocol: 1, client: { name: "t", version: "1" } }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: -32603, message: "bad result for initialize" });
    // The connection is fine.
    expect(await client.callRaw("echo", 1)).toBe(1);
  });

  it("rejects bad params before sending anything", async () => {
    const rig = await start(true);
    const client = await rig.client();
    // @ts-expect-error thread must be a number
    const e = await client.call("thread.get", { thread: "x" }).catch((x: unknown) => x);
    expect(e).toMatchObject({ code: code.INVALID_PARAMS });
    await sleep(30);
    expect(rig.accepted[0]?.raw ?? []).toEqual([]);
  });

  it("matches replies that arrive out of order", async () => {
    const rig = await start();
    const client = await rig.client();
    // The first call is held until the second has been answered: no clock decides the order.
    const first = client.callRaw("gate", 200);
    await waitFor(() => rig.handler.gated === 1);
    expect(await client.callRaw("echo", 1)).toBe(1);
    rig.handler.gate.release();
    expect(await first).toBe(200);
  });

  it("handles many concurrent calls", async () => {
    const rig = await start();
    const client = await rig.client();
    const results = await Promise.all(Array.from({ length: 100 }, (_, i) => client.callRaw("echo", i)));
    expect(results).toEqual(Array.from({ length: 100 }, (_, i) => i));
  });

  it("hands server notifications to the callback", async () => {
    const rig = await start();
    const seen: Array<[string, unknown]> = [];
    const client = await rig.client((method, params) => seen.push([method, params]));
    await client.callRaw("notify");
    await waitFor(() => seen.length === 2);
    expect(seen).toEqual([
      ["tick", { n: 1 }],
      ["tick", { n: 2 }],
    ]);
  });

  it("survives a notification callback that throws", async () => {
    const rig = await start();
    const client = await rig.client(() => {
      throw new Error("callback bug");
    });
    await client.callRaw("notify");
    expect(await client.callRaw("echo", 1)).toBe(1);
  });

  it("uses increasing numeric ids and leaves absent params out of the frame", async () => {
    const rig = await start(true);
    const client = await rig.client();
    void client.callRaw("a").catch(() => {});
    void client.callRaw("b", null).catch(() => {});
    void client.callRaw("c", { x: 1 }).catch(() => {});
    void client.callRaw("d", false).catch(() => {});
    await waitFor(() => (rig.accepted[0]?.raw.length ?? 0) === 4);
    const frames = (rig.accepted[0]?.raw ?? []).map((l) => JSON.parse(l) as Msg);
    expect(frames).toEqual([
      { jsonrpc: "2.0", id: 1, method: "a" },
      { jsonrpc: "2.0", id: 2, method: "b" },
      { jsonrpc: "2.0", id: 3, method: "c", params: { x: 1 } },
      { jsonrpc: "2.0", id: 4, method: "d", params: false },
    ]);
  });

  it("sends notifications, which the server ignores", async () => {
    const rig = await start(true);
    const fake = await rig.client();
    fake.notify("ping", { n: 1 });
    fake.notify("bare");
    await waitFor(() => (rig.accepted[0]?.raw.length ?? 0) === 2);
    expect((rig.accepted[0]?.raw ?? []).map((l) => JSON.parse(l))).toEqual([
      { jsonrpc: "2.0", method: "ping", params: { n: 1 } },
      { jsonrpc: "2.0", method: "bare" },
    ]);
    const real = await (await start()).client();
    real.notify("echo", 1);
    expect(await real.callRaw("echo", 2)).toBe(2);
  });

  it("ignores a reply with an unknown id and one that is not an object", async () => {
    const rig = await start(true);
    const client = await rig.client();
    const call = client.callRaw("x");
    const peer = await waitForPeer(rig);
    await peer.next();
    peer.send({ jsonrpc: "2.0", id: 99, result: "stray" });
    peer.send("42");
    peer.send("not json");
    peer.send({ jsonrpc: "2.0", id: 1, result: "mine" });
    expect(await call).toBe("mine");
  });

  it("fails pending calls when the connection closes, and later calls and notifies too", async () => {
    const rig = await start(true);
    const client = await rig.client();
    let closedRuns = 0;
    client.onClose(() => closedRuns++);
    const pending = client.callRaw("hang").catch((x: unknown) => x);
    const peer = await waitForPeer(rig);
    expect(JSON.stringify(await peer.next())).toContain('"hang"');
    peer.socket.destroy();
    const e = await pending;
    expect(e).toMatchObject({ code: code.INTERNAL, message: "connection closed" });
    expect(client.isClosed).toBe(true);
    expect(closedRuns).toBe(1);
    await expect(client.callRaw("echo")).rejects.toMatchObject({ message: "connection closed" });
    expect(() => client.notify("x", 1)).toThrow(RpcError);
    // At once when it is already gone.
    let late = 0;
    client.onClose(() => late++);
    expect(late).toBe(1);
    expect(closedRuns).toBe(1);
  });

  it("fails in-flight calls when the server closes the connection", async () => {
    const rig = await start();
    const client = await rig.client();
    const pending = client.callRaw("hang").catch((x: unknown) => x);
    await waitFor(() => rig.handler.held !== null);
    (rig.handler.held as Connection).destroy();
    expect(await pending).toMatchObject({ message: "connection closed" });
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("rejects pending calls on close() and runs onClose once", async () => {
    const rig = await start();
    const client = await rig.client();
    let closedRuns = 0;
    client.onClose(() => closedRuns++);
    const pending = client.callRaw("hang").catch((x: unknown) => x);
    await waitFor(() => rig.handler.held !== null);
    client.close();
    client.close();
    expect(await pending).toMatchObject({ message: "connection closed" });
    expect(client.isClosed).toBe(true);
    expect(closedRuns).toBe(1);
    // An idle connection that the client closes is closed on the server at once.
    const idle = await rig.client();
    await idle.callRaw("echo", 1);
    idle.close();
    await waitFor(() => rig.handler.closedCount === 1);
  });

  it("answers a server request with -32601", async () => {
    const rig = await start(true);
    await rig.client();
    const peer = await waitForPeer(rig);
    peer.send({ jsonrpc: "2.0", id: 5, method: "x" });
    const reply = await peer.next();
    expect(reply?.["id"]).toBe(5);
    expect(reply?.["error"]?.["code"]).toBe(code.METHOD_NOT_FOUND);
  });

  it("fails an oversize call alone and keeps the connection", async () => {
    const rig = await start();
    const client = await rig.client();
    await expect(client.callRaw("echo", "x".repeat(MAX_FRAME))).rejects.toMatchObject({ code: code.INVALID_REQUEST });
    expect(() => client.notify("echo", "x".repeat(MAX_FRAME))).toThrow(RpcError);
    expect(await client.callRaw("echo", 1)).toBe(1);
  });

  it("fails a call whose params cannot be serialized, alone", async () => {
    const rig = await start();
    const client = await rig.client();
    await expect(client.callRaw("echo", 1n)).rejects.toBeInstanceOf(RpcError);
    expect(await client.callRaw("echo", 1)).toBe(1);
  });

  it("makes a server error with id null the error of pending calls", async () => {
    const rig = await start(true);
    const client = await rig.client();
    const pending = client.callRaw("x").catch((e: unknown) => e);
    const peer = await waitForPeer(rig);
    await peer.next();
    peer.send({ jsonrpc: "2.0", id: null, error: { code: code.INVALID_REQUEST, message: "frame too large" } });
    peer.socket.end();
    expect(await pending).toMatchObject({ code: code.INVALID_REQUEST, message: "frame too large" });
    // Later calls see the same reason.
    await expect(client.callRaw("y")).rejects.toMatchObject({ message: "frame too large" });
  });

  it("closes when the server sends invalid UTF-8", async () => {
    const rig = await start(true);
    const client = await rig.client();
    const pending = client.callRaw("x").catch((e: unknown) => e);
    const peer = await waitForPeer(rig);
    await peer.next();
    peer.socket.write(Buffer.from([0xff, 0xfe, 0x0a]));
    expect(await pending).toMatchObject({ message: "connection closed" });
    expect(client.isClosed).toBe(true);
  });

  it("keeps reading replies during a flood of server requests", async () => {
    const rig = await start(true);
    const client = await rig.client();
    const call = client.callRaw("x");
    const peer = await waitForPeer(rig);
    // The fake server never reads again; it floods the client with requests, then answers the call.
    const method = "m".repeat(1000);
    for (let id = 100; id < 5100; id++) {
      peer.socket.write(`${JSON.stringify({ jsonrpc: "2.0", id, method })}\n`);
    }
    peer.send({ jsonrpc: "2.0", id: 1, result: "done" });
    expect(await call).toBe("done");
  });

  it("never lets an unhandled socket error escape", async () => {
    const errors: unknown[] = [];
    const record = (e: unknown): void => {
      errors.push(e);
    };
    process.on("uncaughtException", record);
    cleanups.push(() => {
      process.off("uncaughtException", record);
    });
    const rig = await start(true);
    const client = await rig.client();
    const peer = await waitForPeer(rig);
    peer.socket.destroy();
    await waitFor(() => client.isClosed);
    // Writing to the dead socket (EPIPE / ERR_STREAM_DESTROYED) is an ordinary event.
    for (let i = 0; i < 50; i++) {
      await client.callRaw("x").catch(() => {});
    }
    await sleep(30);
    expect(errors).toEqual([]);
  });
});

async function waitForPeer(rig: Rig): Promise<Peer> {
  await waitFor(() => rig.accepted.length > 0);
  return rig.accepted[0] as Peer;
}
