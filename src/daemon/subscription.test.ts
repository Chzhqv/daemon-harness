import { createConnection, type Socket } from "node:net";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { loadConfig, resolveModel } from "../config.js";
import { eventsFile, statePaths, type StatePaths } from "../paths.js";
import type { Event } from "../proto/events.js";
import { RpcError } from "../rpc/error.js";
import { serveConnection, type Connection, type RequestContext, type RpcHandler } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { createThreadDir } from "../store/thread-dir.js";
import { ThreadRegistry } from "./registry.js";
import { PUMP_HIGH_WATER_BYTES, Subscription } from "./subscription.js";
import type { ThreadRuntime } from "./thread.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Frame = Record<string, any>;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = 15000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await sleep(5);
  }
}

// ---------------------------------------------------------------- a handler that only subscribes

class SubHandler implements RpcHandler {
  readonly registry: ThreadRegistry;
  readonly subs: Subscription[] = [];
  readonly byConnection = new Map<Connection, Subscription[]>();
  readonly connections: Connection[] = [];
  nextId = 1;
  closedCount = 0;

  constructor(registry: ThreadRegistry) {
    this.registry = registry;
  }

  async call(context: RequestContext, method: string, params: unknown): Promise<unknown> {
    if (method !== "sub") throw new RpcError(-32601, "method not found");
    const p = params as { thread: number; after_seq?: number; high?: number };
    const runtime = this.registry.get(p.thread);
    const sub = new Subscription({
      id: this.nextId++,
      connection: context.connection,
      thread: runtime,
      afterSeq: p.after_seq ?? 0,
      ...(p.high !== undefined ? { highWaterBytes: p.high } : {}),
    });
    this.subs.push(sub);
    const list = this.byConnection.get(context.connection) ?? [];
    list.push(sub);
    this.byConnection.set(context.connection, list);
    if (!this.connections.includes(context.connection)) this.connections.push(context.connection);
    context.afterReply(() => sub.start());
    return { subscription: sub.id, head_seq: runtime.log.head };
  }

  closed(connection: Connection): void {
    this.closedCount++;
    for (const sub of this.byConnection.get(connection) ?? []) sub.stop();
    this.byConnection.delete(connection);
  }
}

// ---------------------------------------------------------------- a raw JSON-lines client

class Raw {
  readonly frames: Frame[] = [];
  readonly sock: Socket;
  #buf = "";
  #nextId = 1;

  constructor(sock: Socket) {
    this.sock = sock;
    sock.setEncoding("utf8");
    sock.on("error", () => undefined);
    sock.on("data", (chunk: string) => {
      this.#buf += chunk;
      for (;;) {
        const nl = this.#buf.indexOf("\n");
        if (nl < 0) break;
        const line = this.#buf.slice(0, nl);
        this.#buf = this.#buf.slice(nl + 1);
        if (line.length > 0) this.frames.push(JSON.parse(line) as Frame);
      }
    });
  }

  static connect(path: string): Promise<Raw> {
    return new Promise((resolve, reject) => {
      const sock = createConnection({ path });
      sock.once("error", reject);
      sock.once("connect", () => {
        sock.removeListener("error", reject);
        resolve(new Raw(sock));
      });
    });
  }

  send(method: string, params: unknown): number {
    const id = this.#nextId++;
    this.sock.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
    return id;
  }

  async sub(thread: number, afterSeq = 0, high?: number): Promise<number> {
    const id = this.send("sub", { thread, after_seq: afterSeq, ...(high !== undefined ? { high } : {}) });
    await until(() => this.frames.some((f) => f["id"] === id));
    const reply = this.frames.find((f) => f["id"] === id)!;
    if (reply["error"] !== undefined) throw new Error(JSON.stringify(reply["error"]));
    return reply["result"]["subscription"] as number;
  }

  get events(): Frame[] {
    return this.frames.filter((f) => f["method"] === "thread.event").map((f) => f["params"] as Frame);
  }
  get deltas(): Frame[] {
    return this.frames.filter((f) => f["method"] === "thread.delta").map((f) => f["params"] as Frame);
  }
  get snapshots(): Frame[] {
    return this.frames.filter((f) => f["method"] === "thread.snapshot").map((f) => f["params"] as Frame);
  }
}

// ---------------------------------------------------------------- the rig

let home: string;
let paths: StatePaths;
let work: string;
let sockPath: string;
let fake: FakeModel;
let registry: ThreadRegistry;
let handler: SubHandler;
let server: UnixServer;
let raws: Raw[];

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-h-");
  paths = statePaths(home);
  work = join(home, "work");
  sockPath = join(home, "s");
  await mkdir(work, { recursive: true });
  await mkdir(join(home, ".daemon"), { recursive: true });
  fake = await startFakeModel();
  await writeFile(paths.configFile, `default_model = "fake/fake-model"\n[providers.fake]\nurl = "${fake.url}"\n`);
  registry = new ThreadRegistry({ paths, logMessage: () => undefined });
  handler = new SubHandler(registry);
  server = await listenUnix(sockPath, (socket) => {
    serveConnection(socket, handler);
  });
  raws = [];
});

afterEach(async () => {
  for (const raw of raws) raw.sock.destroy();
  try {
    await registry.interruptAll();
    registry.closeAll();
  } catch {
    // ignore
  }
  await server.close();
  await fake.close();
  await rm(home, { recursive: true, force: true });
});

async function connect(): Promise<Raw> {
  const raw = await Raw.connect(sockPath);
  raws.push(raw);
  return raw;
}

function startRun(runtime: ThreadRuntime, text: string): void {
  const model = resolveModel(loadConfig(paths));
  if (model === null) throw new Error("no model");
  runtime.start(text, model);
}

async function idle(runtime: ThreadRuntime): Promise<void> {
  await until(() => runtime.status.state === "idle");
}

/** Waits until the client has everything the thread has, then a moment longer to catch strays. */
async function caughtUp(raw: Raw, runtime: ThreadRuntime, afterSeq = 0): Promise<void> {
  await until(() => {
    const events = raw.events;
    const last = events.length > 0 ? (events[events.length - 1]!["seq"] as number) : afterSeq;
    return raw.snapshots.length >= 1 && last === runtime.log.head;
  });
  await sleep(60);
}

function toolThenText(finalText: string): void {
  fake.enqueue(
    { toolCalls: [{ id: "c1", name: "shell", arguments: { command: "echo hi" } }] },
    { text: finalText },
  );
}

/** The one invariant set every subscription must satisfy. */
function verify(raw: Raw, runtime: ThreadRuntime, subscription: number, afterSeq: number): void {
  const log = runtime.log;
  const expected = log.read(afterSeq);
  const events = raw.events;
  expect(events.map((e) => e["seq"])).toEqual(expected.map((e) => e["seq"]));
  expect(events.map(({ subscription: s, ...rest }) => ({ ...rest, s }))).toEqual(
    expected.map((e) => ({ ...e, s: subscription })),
  );

  // Contiguous, no gap, no duplicate.
  events.forEach((e, i) => expect(e["seq"]).toBe(afterSeq + i + 1));

  expect(raw.snapshots).toHaveLength(1);
  const snap = raw.snapshots[0]!;
  expect(snap["subscription"]).toBe(subscription);
  expect(snap["thread"]).toBe(runtime.id);
  const snapIndex = raw.frames.findIndex((f) => f["method"] === "thread.snapshot");
  const snapHead = snap["snapshot"]["head_seq"] as number;

  // Every backlog event is before the snapshot, every later one after it.
  raw.frames.forEach((f, i) => {
    if (f["method"] !== "thread.event") return;
    const seq = f["params"]["seq"] as number;
    if (seq <= snapHead) expect(i).toBeLessThan(snapIndex);
    else expect(i).toBeGreaterThan(snapIndex);
  });

  // The snapshot agrees with the stream.
  const before = events.filter((e) => (e["seq"] as number) <= snapHead);
  expect(snapHead).toBe(before.length > 0 ? before[before.length - 1]!["seq"] : afterSeq);
  const statusEvents = log
    .read(0)
    .filter((e) => (e["seq"] as number) <= snapHead && (e["event"] as Frame)["type"] === "status");
  const lastStatus = statusEvents.length > 0 ? (statusEvents[statusEvents.length - 1]!["event"] as Frame)["status"] : null;
  if (lastStatus !== null) expect(snap["snapshot"]["status"]).toEqual(lastStatus);

  // Deltas: only after the snapshot, each carrying the seq of the last event sent before it.
  let lastSeq = -1;
  let seenSnapshot = false;
  for (const f of raw.frames) {
    if (f["method"] === "thread.snapshot") {
      seenSnapshot = true;
      lastSeq = snapHead;
    } else if (f["method"] === "thread.event") {
      lastSeq = f["params"]["seq"] as number;
    } else if (f["method"] === "thread.delta") {
      expect(seenSnapshot).toBe(true);
      expect(f["params"]["after_seq"]).toBe(lastSeq);
      expect(f["params"]["subscription"]).toBe(subscription);
      expect(f["params"]["thread"]).toBe(runtime.id);
    }
  }
}

const finalText = (runtime: ThreadRuntime): string => {
  const messages = runtime.log
    .read(0)
    .map((e) => e["event"] as Frame)
    .filter((e) => e["type"] === "assistant_message");
  const last = messages[messages.length - 1]!;
  return (last["content"] as Frame[]).map((c) => c["text"] ?? "").join("");
};

// ---------------------------------------------------------------- tests

describe("Subscription ordering and completeness", () => {
  it("from 0 before a run", async () => {
    const runtime = registry.create({ cwd: work });
    const raw = await connect();
    const id = await raw.sub(runtime.id, 0);
    await until(() => raw.snapshots.length === 1);
    expect(raw.events).toHaveLength(0);
    toolThenText("all done");
    startRun(runtime, "go");
    await idle(runtime);
    await caughtUp(raw, runtime);
    expect(runtime.log.head).toBeGreaterThan(5);
    verify(raw, runtime, id, 0);
    expect(raw.snapshots[0]!["snapshot"]["head_seq"]).toBe(0);
  });

  it("from 0 during a run (held)", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "held reply text", hold });
    const runtime = registry.create({ cwd: work, text: "go" });
    await fake.waitForRequests(1);
    const raw = await connect();
    const id = await raw.sub(runtime.id, 0);
    await until(() => raw.snapshots.length === 1);
    expect(raw.events.map((e) => e["seq"])).toEqual([1, 2, 3]);
    expect(raw.snapshots[0]!["snapshot"]["status"]).toMatchObject({ state: "running", run: 1 });
    release();
    await idle(runtime);
    await caughtUp(raw, runtime);
    verify(raw, runtime, id, 0);
    expect(finalText(runtime)).toBe("held reply text");
  });

  it("from 0 after a run", async () => {
    toolThenText("finished");
    const runtime = registry.create({ cwd: work, text: "go" });
    await idle(runtime);
    const raw = await connect();
    const id = await raw.sub(runtime.id, 0);
    await caughtUp(raw, runtime);
    verify(raw, runtime, id, 0);
    expect(raw.snapshots[0]!["snapshot"]["status"]).toEqual({ state: "idle" });
    expect(raw.snapshots[0]!["snapshot"]["head_seq"]).toBe(runtime.log.head);
  });

  it("from a mid seq sends only later events", async () => {
    toolThenText("finished");
    const runtime = registry.create({ cwd: work, text: "go" });
    await idle(runtime);
    const raw = await connect();
    const id = await raw.sub(runtime.id, 4);
    await caughtUp(raw, runtime, 4);
    expect(raw.events[0]!["seq"]).toBe(5);
    verify(raw, runtime, id, 4);
  });

  it("from a seq at head sends no events, then a snapshot", async () => {
    toolThenText("finished");
    const runtime = registry.create({ cwd: work, text: "go" });
    await idle(runtime);
    const head = runtime.log.head;
    const raw = await connect();
    const id = await raw.sub(runtime.id, head);
    await until(() => raw.snapshots.length === 1);
    await sleep(60);
    expect(raw.events).toHaveLength(0);
    verify(raw, runtime, id, head);
    expect(raw.snapshots[0]!["snapshot"]["head_seq"]).toBe(head);
  });

  it("writes the subscribe result before any event", async () => {
    toolThenText("finished");
    const runtime = registry.create({ cwd: work, text: "go" });
    await idle(runtime);
    const raw = await connect();
    await raw.sub(runtime.id, 0);
    await caughtUp(raw, runtime);
    const first = raw.frames[0]!;
    expect(first["id"]).toBe(1);
    expect(first["result"]["head_seq"]).toBe(runtime.log.head);
    expect(raw.frames.filter((f) => f["id"] !== undefined)).toHaveLength(1);
    expect(raw.frames[raw.frames.length - 1]!["method"]).toBe("thread.snapshot");
  });

  it("joining mid-stream: the snapshot's partial text plus later deltas is the final text", async () => {
    const text = "word ".repeat(400);
    fake.enqueue({ text });
    const runtime = registry.create({ cwd: work, text: "go" });
    await until(() => runtime.snapshot().partial_text.length > 20);
    const raw = await connect();
    const id = await raw.sub(runtime.id, 0);
    await idle(runtime);
    await caughtUp(raw, runtime);
    verify(raw, runtime, id, 0);
    const snap = raw.snapshots[0]!["snapshot"];
    expect(snap["partial_text"].length).toBeGreaterThan(0);
    expect(snap["partial_text"].length).toBeLessThan(text.length);
    const later = raw.deltas.filter((d) => d["delta"]["kind"] === "text").map((d) => d["delta"]["delta"] as string);
    expect(later.length).toBeGreaterThan(0);
    expect(snap["partial_text"] + later.join("")).toBe(text);
    expect(finalText(runtime)).toBe(text);
    // The settled thread has no partials left.
    expect(runtime.snapshot().partial_text).toBe("");
  });

  it("sends an unknown event type and unknown fields intact, live and from replay", async () => {
    const meta = createThreadDir(paths, { cwd: work, project_root: work, model: "fake/fake-model", created_ms: 1 });
    const line = (o: object): string => `${JSON.stringify(o)}\n`;
    await writeFile(
      eventsFile(paths, meta.id),
      line({ thread: meta.id, seq: 1, at_ms: 5, event: { type: "status", status: { state: "idle" }, extra: 1 }, env_extra: { a: [1, 2] } }) +
        line({ thread: meta.id, seq: 2, at_ms: 6, event: { type: "from_the_future", payload: { deep: [true, null, "x"] } }, zzz: "kept" }),
    );
    const runtime = registry.get(meta.id);
    const raw = await connect();
    const id = await raw.sub(meta.id, 0);
    await until(() => raw.snapshots.length === 1);
    runtime.log.append({ type: "another_future", n: 7, nested: { k: "v" } } as unknown as Event);
    await caughtUp(raw, runtime);
    verify(raw, runtime, id, 0);
    expect(raw.events[0]).toMatchObject({ env_extra: { a: [1, 2] }, event: { extra: 1 } });
    expect(raw.events[1]).toMatchObject({ zzz: "kept", event: { type: "from_the_future", payload: { deep: [true, null, "x"] } } });
    expect(raw.events[2]).toMatchObject({ seq: 3, event: { type: "another_future", n: 7, nested: { k: "v" } } });
  });
});

describe("Subscription under a slow reader", () => {
  /** A run of many large tool results. */
  function bigRun(turns: number): void {
    for (let i = 0; i < turns; i++) {
      fake.enqueue({
        toolCalls: [
          { id: `c${i}`, name: "shell", arguments: { command: "head -c 60000 /dev/zero | tr '\\0' x" } },
        ],
      });
    }
    fake.enqueue({ text: "the end" });
  }

  it("a client that reads nothing cannot hold up the run; nothing is lost once it reads", async () => {
    const raw = await connect();
    raw.sock.pause(); // reads nothing at all
    const runtime = registry.create({ cwd: work });
    raw.send("sub", { thread: runtime.id, after_seq: 0, high: 2048 });
    await until(() => handler.subs.length === 1 && handler.connections.length === 1);
    const id = handler.subs[0]!.id;
    await sleep(30);

    bigRun(50);
    const started = Date.now();
    startRun(runtime, "go");
    const conn = handler.connections[0]!;
    let maxQueued = 0;
    const watcher = setInterval(() => {
      maxQueued = Math.max(maxQueued, conn.writableLength);
    }, 2);
    await idle(runtime);
    clearInterval(watcher);
    const elapsed = Date.now() - started;
    expect(runtime.log.head).toBeGreaterThan(100);
    expect(elapsed).toBeLessThan(15000);
    expect(raw.frames).toHaveLength(0); // it truly read nothing
    expect(conn.isClosed).toBe(false);

    // The pump stayed paused instead of dumping the whole log into the socket.
    const totalBytes = runtime.log.read(0).reduce((n, e) => n + JSON.stringify(e).length, 0);
    expect(totalBytes).toBeGreaterThan(1_500_000);
    expect(maxQueued).toBeLessThan(totalBytes / 2);

    raw.sock.resume();
    await caughtUp(raw, runtime);
    verify(raw, runtime, id, 0);
    // Every durable event, none twice, even though the deltas of the whole run were dropped or sent.
    expect(new Set(raw.events.map((e) => e["seq"])).size).toBe(runtime.log.head);
  });

  it("a client that reads slowly mid-run still gets a gapless stream", async () => {
    const raw = await connect();
    const runtime = registry.create({ cwd: work });
    const id = await raw.sub(runtime.id, 0, 4096);
    bigRun(25);
    startRun(runtime, "go");
    // Stall mid-run, then go on.
    await until(() => raw.events.length > 20);
    raw.sock.pause();
    await sleep(300);
    raw.sock.resume();
    await idle(runtime);
    await caughtUp(raw, runtime);
    verify(raw, runtime, id, 0);
  });

  it("two subscribers at different speeds are each gapless", async () => {
    const fast = await connect();
    const slow = await connect();
    const runtime = registry.create({ cwd: work });
    const fastId = await fast.sub(runtime.id, 0, 4096);
    slow.sock.pause();
    const slowIdRequest = slow.send("sub", { thread: runtime.id, after_seq: 0, high: 4096 });
    await until(() => handler.subs.length === 2);
    const slowId = handler.subs[1]!.id;
    expect(slowIdRequest).toBe(1);
    expect(slowId).not.toBe(fastId);

    bigRun(30);
    startRun(runtime, "go");
    await idle(runtime);
    await caughtUp(fast, runtime);
    verify(fast, runtime, fastId, 0);
    expect(slow.frames).toHaveLength(0);

    slow.sock.resume();
    await caughtUp(slow, runtime);
    verify(slow, runtime, slowId, 0);
    expect(slow.events.map((e) => e["seq"])).toEqual(fast.events.map((e) => e["seq"]));
  });
});

// ---------------------------------------------------------------- a stub connection for exact control

interface StubConnection extends Connection {
  notes: Array<{ method: string; params: Frame }>;
  drains: Array<() => void>;
  queued: number;
  closedNow: boolean;
}

function stubConnection(): StubConnection {
  const stub: StubConnection = {
    id: 1,
    notes: [],
    drains: [],
    queued: 0,
    closedNow: false,
    notify(method: string, params: unknown): void {
      stub.notes.push({ method, params: params as Frame });
    },
    get writableLength(): number {
      return stub.queued;
    },
    onceDrain(fn: () => void): void {
      stub.drains.push(fn);
    },
    get isClosed(): boolean {
      return stub.closedNow;
    },
    destroy(): void {
      stub.closedNow = true;
    },
  };
  return stub;
}

function appendStatus(runtime: ThreadRuntime, n: number): void {
  for (let i = 0; i < n; i++) runtime.log.append({ type: "status", status: { state: "idle" } });
}

describe("Subscription with a stub connection", () => {
  it("exports a 1 MiB default high-water mark", () => {
    expect(PUMP_HIGH_WATER_BYTES).toBe(1024 * 1024);
  });

  it("pauses over the high-water mark, resumes on drain, and loses nothing", () => {
    const runtime = registry.create({ cwd: work });
    appendStatus(runtime, 200);
    const conn = stubConnection();
    conn.queued = 10;
    const sub = new Subscription({ id: 7, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 5 });
    sub.start();
    expect(conn.notes).toHaveLength(0);
    expect(conn.drains).toHaveLength(1);

    // Appends while paused only wake the pump; they send nothing and add no waiter.
    appendStatus(runtime, 3);
    expect(conn.notes).toHaveLength(0);
    expect(conn.drains).toHaveLength(1);

    conn.queued = 0;
    conn.drains.shift()!();
    const events = conn.notes.filter((n) => n.method === "thread.event").map((n) => n.params["seq"]);
    expect(events).toEqual(Array.from({ length: 203 }, (_, i) => i + 1));
    expect(conn.notes.filter((n) => n.method === "thread.snapshot")).toHaveLength(1);
    expect(conn.notes[conn.notes.length - 1]!.method).toBe("thread.snapshot");
  });

  it("pauses between batches of 64 and sends one snapshot at the end", () => {
    const runtime = registry.create({ cwd: work });
    appendStatus(runtime, 130);
    const conn = stubConnection();
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 100 });
    // Over the mark after the first batch.
    const notify = conn.notify;
    conn.notify = (m, p): void => {
      notify(m, p);
      conn.queued += 1000;
    };
    sub.start();
    expect(conn.notes).toHaveLength(64);
    conn.queued = 0;
    conn.drains.shift()!();
    expect(conn.notes).toHaveLength(64 + 64);
    conn.queued = 0;
    conn.drains.shift()!();
    expect(conn.notes.map((n) => n.method)).toEqual([...Array(130).fill("thread.event"), "thread.snapshot"]);
  });

  it("a stopped subscription sends nothing further, including after a pending drain", () => {
    const runtime = registry.create({ cwd: work });
    appendStatus(runtime, 10);
    const conn = stubConnection();
    conn.queued = 100;
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 5 });
    sub.start();
    expect(conn.drains).toHaveLength(1);
    sub.stop();
    sub.stop(); // idempotent
    appendStatus(runtime, 5);
    conn.queued = 0;
    conn.drains.shift()!();
    appendStatus(runtime, 5);
    expect(conn.notes).toHaveLength(0);
    sub.start(); // cannot be revived
    expect(conn.notes).toHaveLength(0);
  });

  it("a stopped subscription sends no more events, snapshots or deltas during a run", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "x".repeat(200), hold });
    const runtime = registry.create({ cwd: work, text: "go" });
    await fake.waitForRequests(1);
    const conn = stubConnection();
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0 });
    sub.start();
    expect(conn.notes.map((n) => n.method)).toEqual(["thread.event", "thread.event", "thread.event", "thread.snapshot"]);
    release();
    await until(() => conn.notes.some((n) => n.method === "thread.delta"));
    sub.stop();
    const count = conn.notes.length;
    await idle(runtime);
    await sleep(30);
    expect(conn.notes).toHaveLength(count);
  });

  it("a closed connection makes the pump do nothing and stop itself, also via a pending drain", () => {
    const runtime = registry.create({ cwd: work });
    appendStatus(runtime, 3);
    const conn = stubConnection();
    conn.queued = 100;
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 5 });
    sub.start();
    expect(conn.drains).toHaveLength(1);
    conn.closedNow = true;
    conn.drains.shift()!(); // onceDrain fires on close too
    expect(conn.notes).toHaveLength(0);
    conn.closedNow = false;
    appendStatus(runtime, 3); // it stopped itself, so a "reopened" connection gets nothing
    expect(conn.notes).toHaveLength(0);
    expect(sub.id).toBe(1);
  });

  it("a thread delta never reaches a paused or catching-up subscription", async () => {
    fake.enqueue({ text: "y".repeat(200) });
    const runtime = registry.create({ cwd: work, text: "go" });
    await fake.waitForRequests(1);
    const conn = stubConnection();
    conn.queued = 1000;
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 10 });
    sub.start(); // paused: backlog not sent, no snapshot
    const sizeAtPause = conn.notes.length;
    await idle(runtime);
    expect(conn.notes).toHaveLength(sizeAtPause);
    expect(conn.notes.some((n) => n.method === "thread.delta")).toBe(false);
    sub.stop();
  });

  it("drops deltas while the connection is over the high-water mark; the durable stream is unaffected", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "z".repeat(200), hold });
    const runtime = registry.create({ cwd: work, text: "go" });
    await fake.waitForRequests(1);
    const conn = stubConnection();
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 10 });
    sub.start();
    expect(conn.notes.map((n) => n.method)).toEqual(["thread.event", "thread.event", "thread.event", "thread.snapshot"]);

    conn.queued = 1000;
    release();
    await idle(runtime);
    await sleep(30);
    expect(conn.notes.some((n) => n.method === "thread.delta")).toBe(false);
    // The durable pump paused on the same mark, so the final assistant_message is held back too.
    expect(conn.drains).toHaveLength(1);
    expect(conn.notes.filter((n) => n.method === "thread.event")).toHaveLength(3);
    sub.stop();
  });

  it("sends the next delta once the connection is back under the high-water mark", async () => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "z".repeat(200), hold });
    const runtime = registry.create({ cwd: work, text: "go" });
    await fake.waitForRequests(1);
    const conn = stubConnection();
    const sub = new Subscription({ id: 1, connection: conn, thread: runtime, afterSeq: 0, highWaterBytes: 10 });
    sub.start();

    conn.queued = 1000;
    release();
    await idle(runtime);
    await sleep(30);
    expect(conn.notes.some((n) => n.method === "thread.delta")).toBe(false);

    // Drain: the durable pump resumes and catches up on the events it held back.
    conn.queued = 0;
    conn.drains.shift()!();
    expect(conn.notes.filter((n) => n.method === "thread.event")).toHaveLength(runtime.log.head);

    // A new run now streams deltas, and they reach the connection again.
    let release2!: () => void;
    const hold2 = new Promise<void>((resolve) => {
      release2 = resolve;
    });
    fake.enqueue({ text: "w".repeat(200), hold: hold2 });
    const runDeltas = conn.notes.length;
    startRun(runtime, "again");
    await fake.waitForRequests(2);
    release2();
    await until(() => conn.notes.some((n, i) => i >= runDeltas && n.method === "thread.delta"));
    const delta = conn.notes.find((n) => n.method === "thread.delta")!;
    expect(delta.params["subscription"]).toBe(1);
    expect(delta.params["thread"]).toBe(runtime.id);
    sub.stop();
  });
});
