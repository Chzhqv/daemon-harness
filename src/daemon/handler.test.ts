import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { loadConfig, resolveModel } from "../config.js";
import { eventsFile, statePaths, type StatePaths } from "../paths.js";
import { RpcClient } from "../rpc/client.js";
import { serveConnection, type Connection, type RequestContext } from "../rpc/server.js";
import { connectUnix, listenUnix, type UnixServer } from "../rpc/unix.js";
import { createThreadDir } from "../store/thread-dir.js";
import { DaemonHandler, type DaemonControl } from "./handler.js";
import { ThreadRegistry } from "./registry.js";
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

class SpyHandler extends DaemonHandler {
  readonly closedConnections: Connection[] = [];
  readonly creators: Connection[] = [];
  readonly seen: Connection[] = [];
  override async call(context: RequestContext, method: string, params: unknown): Promise<unknown> {
    if (!this.seen.includes(context.connection)) this.seen.push(context.connection);
    if (method === "thread.create") this.creators.push(context.connection);
    return super.call(context, method, params);
  }
  override closed(connection: Connection): void {
    super.closed(connection);
    this.closedConnections.push(connection);
  }
}

interface StubControl extends DaemonControl {
  stopping: boolean;
  connections: number;
  shutdowns: Array<string | null>;
  onShutdown: () => void;
}

class TestClient {
  readonly rpc: RpcClient;
  readonly notes: Array<{ method: string; params: Frame }> = [];

  constructor(socket: import("node:net").Socket) {
    this.rpc = new RpcClient(socket, (method, params) => {
      this.notes.push({ method, params: params as Frame });
    });
  }

  static async connect(path: string): Promise<TestClient> {
    return new TestClient(await connectUnix(path));
  }

  async init(): Promise<Frame> {
    return (await this.rpc.callRaw("initialize", { protocol: 1, client: { name: "t", version: "0" } })) as Frame;
  }

  call(method: string, params?: unknown): Promise<Frame> {
    return this.rpc.callRaw(method, params) as Promise<Frame>;
  }

  get events(): Frame[] {
    return this.notes.filter((n) => n.method === "thread.event").map((n) => n.params);
  }
  get snapshots(): Frame[] {
    return this.notes.filter((n) => n.method === "thread.snapshot").map((n) => n.params);
  }
  forSub(id: number): Frame[] {
    return this.notes.filter((n) => n.params["subscription"] === id && n.method === "thread.event").map((n) => n.params);
  }
}

let home: string;
let paths: StatePaths;
let work: string;
let gate: string;
let sockPath: string;
let fake: FakeModel;
let registry: ThreadRegistry;
let control: StubControl;
let handler: SpyHandler;
let server: UnixServer;
let clients: TestClient[];
let children: ChildProcess[];

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-h-");
  paths = statePaths(home);
  work = join(home, "work");
  gate = join(home, "G");
  sockPath = join(home, "s");
  await mkdir(work, { recursive: true });
  await mkdir(gate, { recursive: true });
  await mkdir(join(home, ".daemon"), { recursive: true });
  fake = await startFakeModel();
  await writeFile(paths.configFile, `default_model = "fake/fake-model"\n[providers.fake]\nurl = "${fake.url}"\n`);
  registry = new ThreadRegistry({ paths, logMessage: () => undefined });
  control = {
    info: { version: "9.9.9", build: "test-build", pid: 4242, started_ms: Date.now() - 5000 },
    connections: 3,
    stopping: false,
    shutdowns: [],
    onShutdown: () => undefined,
    shutdown(reason: string | null): void {
      this.shutdowns.push(reason);
      this.onShutdown();
    },
  };
  handler = new SpyHandler({ registry, control });
  server = await listenUnix(sockPath, (socket) => {
    serveConnection(socket, handler);
  });
  clients = [];
  children = [];
});

afterEach(async () => {
  await writeFile(join(gate, "go"), "").catch(() => undefined);
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  }
  for (const c of clients) c.rpc.close();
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

async function client(init = true): Promise<TestClient> {
  const c = await TestClient.connect(sockPath);
  clients.push(c);
  if (init) await c.init();
  return c;
}

async function idle(id: number): Promise<void> {
  await until(() => registry.get(id).status.state === "idle");
}

function startRun(runtime: ThreadRuntime, text: string): void {
  const model = resolveModel(loadConfig(paths));
  if (model === null) throw new Error("no model");
  runtime.start(text, model);
}

function expectRpc(promise: Promise<unknown>, code: number, message?: string | RegExp): Promise<void> {
  return expect(promise).rejects.toMatchObject({
    code,
    ...(typeof message === "string" ? { message } : message !== undefined ? { message: expect.stringMatching(message) } : {}),
  });
}

describe("handshake", () => {
  it("rejects anything but initialize first, with -32003", async () => {
    const c = await client(false);
    await expectRpc(c.call("thread.get", { thread: 1 }), -32003, "call initialize first");
    await expectRpc(c.call("daemon.status"), -32003, "call initialize first");
    await expectRpc(c.call("no.such.method"), -32003, "call initialize first");
    await expectRpc(c.call("thread.subscribe", { thread: 1 }), -32003);
    expect(registry.loaded).toBe(0);
  });

  it("rejects a different protocol with -32003 and stays uninitialized", async () => {
    const c = await client(false);
    await expectRpc(c.call("initialize", { protocol: 2, client: { name: "t", version: "0" } }), -32003, "protocol 2 not supported");
    await expectRpc(c.call("daemon.status"), -32003, "call initialize first");
  });

  it("answers initialize with the daemon info, and may be repeated", async () => {
    const c = await client(false);
    const first = await c.init();
    expect(first).toEqual({ protocol: 1, daemon: control.info });
    expect(await c.init()).toEqual(first);
    expect((await c.call("daemon.status"))["build"]).toBe("test-build");
  });

  it("is per connection", async () => {
    const a = await client(true);
    const b = await client(false);
    await a.call("daemon.status");
    await expectRpc(b.call("daemon.status"), -32003);
  });

  it("-32602 for initialize with bad params, -32601 for an unknown method", async () => {
    const c = await client(false);
    await expectRpc(c.call("initialize", { protocol: "one" }), -32602, /invalid params for initialize/);
    await expectRpc(c.call("initialize"), -32602);
    await c.init();
    await expectRpc(c.call("nope"), -32601);
    await expectRpc(c.call("thread.delete", { thread: 1 }), -32601);
    await expectRpc(c.call("toString"), -32601);
  });
});

describe("methods", () => {
  it("daemon.status reports control and registry numbers", async () => {
    const c = await client();
    fake.enqueue({ text: "ok", hold: new Promise<void>(() => undefined) });
    await c.call("thread.create", { cwd: work, text: "go" });
    await c.call("thread.create", { cwd: work });
    const status = await c.call("daemon.status", {});
    expect(status).toMatchObject({ started_ms: control.info.started_ms, build: "test-build", running: 1, threads_loaded: 2, connections: 3, keep_awake: "off" });
    expect(status["uptime_ms"]).toBeGreaterThanOrEqual(5000);
    expect(await c.call("daemon.status")).toMatchObject({ running: 1 }); // params may be absent
  });

  it("thread.create without text makes an idle thread; with text starts a run without waiting for it", async () => {
    const c = await client();
    const bare = await c.call("thread.create", { cwd: work });
    expect(bare["disposition"]).toBeNull();
    expect(bare["thread"]).toMatchObject({ id: 1, cwd: work, model: "fake/fake-model", status: { state: "idle" }, head_seq: 0 });

    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "hello", hold });
    const started = await c.call("thread.create", { cwd: work, model: "fake/fake-model", text: "hi" });
    expect(started["disposition"]).toBe("started");
    expect(started["thread"]).toMatchObject({ id: 2, status: { state: "running", run: 1 }, head_seq: 3 });
    expect(registry.get(2).status.state).toBe("running"); // the reply did not wait for the run
    release();
    await idle(2);
  });

  it("thread.create maps its errors", async () => {
    const c = await client();
    await expectRpc(c.call("thread.create", { cwd: work, model: "nope/none" }), -32007);
    await expectRpc(c.call("thread.create", { cwd: work, model: "no-slash" }), -32007);
    await expectRpc(c.call("thread.create", { cwd: "relative/dir" }), -32602, /absolute/);
    await expectRpc(c.call("thread.create", { cwd: join(work, "missing") }), -32602, /existing directory/);
    await expectRpc(c.call("thread.create", {}), -32602, /invalid params for thread.create/);
    await expectRpc(c.call("thread.create", { cwd: 5 }), -32602);
    expect(registry.loaded).toBe(0);
  });

  it("thread.create is -32005 while stopping, and reads keep working", async () => {
    const c = await client();
    const made = await c.call("thread.create", { cwd: work });
    control.stopping = true;
    await expectRpc(c.call("thread.create", { cwd: work }), -32005);
    await expectRpc(c.call("thread.create", { cwd: work, text: "x" }), -32005);
    expect(registry.loaded).toBe(1);
    const id = made["thread"]["id"] as number;
    expect((await c.call("thread.get", { thread: id }))["thread"]["id"]).toBe(id);
    expect(await c.call("thread.events", { thread: id })).toMatchObject({ events: [], head_seq: 0 });
    expect(await c.call("thread.subscribe", { thread: id })).toMatchObject({ head_seq: 0 });
    expect(await c.call("daemon.status")).toMatchObject({ threads_loaded: 1 });
  });

  it("thread.get returns the info and snapshot, -32001 for an unknown thread, -32603 for a corrupt one", async () => {
    const c = await client();
    fake.enqueue({ text: "done" });
    const made = await c.call("thread.create", { cwd: work, text: "go" });
    const id = made["thread"]["id"] as number;
    await idle(id);
    const got = await c.call("thread.get", { thread: id });
    expect(got["thread"]).toMatchObject({ id, status: { state: "idle" } });
    expect(got["snapshot"]).toMatchObject({ head_seq: got["thread"]["head_seq"], status: { state: "idle" }, partial_text: "" });
    await expectRpc(c.call("thread.get", { thread: 999 }), -32001, /not found/);

    const meta = createThreadDir(paths, { cwd: work, project_root: work, model: "fake/fake-model", created_ms: 1 });
    await writeFile(eventsFile(paths, meta.id), "this is not json\n{\"thread\":1,\"seq\":2,\"at_ms\":1,\"event\":{\"type\":\"status\",\"status\":{\"state\":\"idle\"}}}\n");
    await expectRpc(c.call("thread.get", { thread: meta.id }), -32603, /cannot be loaded/);
    await expectRpc(c.call("thread.events", { thread: meta.id }), -32603);
    await expectRpc(c.call("thread.subscribe", { thread: meta.id }), -32603);
  });

  it("thread.events pages the log and reports head_seq", async () => {
    const c = await client();
    fake.enqueue({ text: "done" });
    const id = (await c.call("thread.create", { cwd: work, text: "go" }))["thread"]["id"] as number;
    await idle(id);
    const log = registry.get(id).log;
    const all = await c.call("thread.events", { thread: id });
    expect(all["events"]).toEqual(log.read(0, 500));
    expect(all["head_seq"]).toBe(log.head);
    const page = await c.call("thread.events", { thread: id, after_seq: 2, limit: 2 });
    expect(page["events"].map((e: Frame) => e["seq"])).toEqual([3, 4]);
    const before = await c.call("thread.events", { thread: id, after_seq: 1, before_seq: 4 });
    expect(before["events"].map((e: Frame) => e["seq"])).toEqual([2, 3]);
    expect((await c.call("thread.events", { thread: id, limit: 0 }))["events"]).toEqual([]);
    expect((await c.call("thread.events", { thread: id, after_seq: log.head }))["events"]).toEqual([]);
    await expectRpc(c.call("thread.events", { thread: id, limit: 501 }), -32602);
    await expectRpc(c.call("thread.events", { thread: 77 }), -32001);
  });

  it("returns -32602 with the Zod issue text for bad params", async () => {
    const c = await client();
    await expectRpc(c.call("thread.get", { thread: "x" }), -32602, /invalid params for thread.get.*thread/s);
    await expectRpc(c.call("thread.get"), -32602);
    await expectRpc(c.call("thread.get", 5), -32602);
    await expectRpc(c.call("thread.subscribe", { thread: 1, after_seq: -1 }), -32602);
    await expectRpc(c.call("thread.subscribe", {}), -32602);
    await expectRpc(c.call("thread.unsubscribe", { subscription: "a" }), -32602);
    await expectRpc(c.call("thread.events", { thread: 1, after_seq: 1.5 }), -32602);
    await expectRpc(c.call("daemon.shutdown", { force: "yes" }), -32602);
    expect(control.shutdowns).toEqual([]);
  });

  it("daemon.shutdown replies {} and runs control.shutdown after the reply", async () => {
    // Directly: the hook is registered, not run, until the reply is out.
    const hooks: Array<() => void> = [];
    const stubConn = { id: 1, isClosed: false, writableLength: 0, notify() {}, onceDrain() {}, destroy() {} } as unknown as Connection;
    const context: RequestContext = { connection: stubConn, afterReply: (fn) => hooks.push(fn) };
    const direct = new DaemonHandler({ registry, control });
    await direct.call(context, "initialize", { protocol: 1, client: { name: "t", version: "0" } });
    expect(await direct.call(context, "daemon.shutdown", { reason: "bye" })).toEqual({});
    expect(control.shutdowns).toEqual([]);
    expect(hooks).toHaveLength(1);
    hooks[0]!();
    expect(control.shutdowns).toEqual(["bye"]);
    direct.closed(stubConn);
  });

  it("daemon.shutdown over a socket: the reply arrives even when shutdown then closes every connection", async () => {
    const c = await client();
    control.onShutdown = () => {
      // What a real shutdown does to its clients.
      for (const conn of handler.seen) conn.destroy();
    };
    expect(await c.call("daemon.shutdown", { reason: "test" })).toEqual({});
    expect(control.shutdowns).toEqual(["test"]);
    await until(() => c.rpc.isClosed);
  });

  it("daemon.shutdown passes a null reason when none is given", async () => {
    const c = await client();
    await c.call("daemon.shutdown");
    await until(() => control.shutdowns.length === 1);
    expect(control.shutdowns).toEqual([null]);
    await c.call("daemon.shutdown", { force: true, reason: null });
    await until(() => control.shutdowns.length === 2);
    expect(control.shutdowns).toEqual([null, null]);
  });
});

describe("subscriptions", () => {
  it("thread.subscribe streams the log after the result, thread.unsubscribe stops it", async () => {
    const c = await client();
    fake.enqueue({ text: "one" }, { text: "two" });
    const id = (await c.call("thread.create", { cwd: work, text: "go" }))["thread"]["id"] as number;
    await idle(id);
    const sub = await c.call("thread.subscribe", { thread: id, after_seq: 0 });
    expect(sub["head_seq"]).toBe(registry.get(id).log.head);
    await until(() => c.snapshots.length === 1);
    expect(c.events).toHaveLength(sub["head_seq"]);
    expect(c.events.every((e) => e["subscription"] === sub["subscription"])).toBe(true);
    expect(c.snapshots[0]!["snapshot"]["head_seq"]).toBe(sub["head_seq"]);

    expect(await c.call("thread.unsubscribe", { subscription: sub["subscription"] })).toEqual({});
    const before = c.notes.length;
    registry.get(id).log.append({ type: "status", status: { state: "idle" } });
    await sleep(40);
    expect(c.notes).toHaveLength(before);
  });

  it("an unknown subscription id is a plain {} result", async () => {
    const c = await client();
    expect(await c.call("thread.unsubscribe", { subscription: 123456 })).toEqual({});
  });

  it("subscribe to an unknown thread fails and creates no subscription", async () => {
    const c = await client();
    const id = (await c.call("thread.create", { cwd: work }))["thread"]["id"] as number;
    const first = await c.call("thread.subscribe", { thread: id });
    await expectRpc(c.call("thread.subscribe", { thread: 424242 }), -32001);
    await expectRpc(c.call("thread.subscribe", { thread: 424242, after_seq: 3 }), -32001);
    const second = await c.call("thread.subscribe", { thread: id });
    // The failed calls did not take an id.
    expect(second["subscription"]).toBe((first["subscription"] as number) + 1);
    await sleep(30);
    expect(c.notes.filter((n) => n.params["thread"] === 424242)).toHaveLength(0);
    expect(c.snapshots.map((s) => s["subscription"]).sort()).toEqual([first["subscription"], second["subscription"]].sort());
  });

  it("unsubscribing another connection's subscription does nothing", async () => {
    const a = await client();
    const b = await client();
    fake.enqueue({ text: "hi" });
    const id = (await a.call("thread.create", { cwd: work }))["thread"]["id"] as number;
    const subA = (await a.call("thread.subscribe", { thread: id }))["subscription"] as number;
    await until(() => a.snapshots.length === 1);
    expect(await b.call("thread.unsubscribe", { subscription: subA })).toEqual({});
    const rt = registry.get(id);
    rt.log.append({ type: "status", status: { state: "idle" } });
    await until(() => a.events.length === 1);
    expect(a.events[0]!["subscription"]).toBe(subA);
  });

  it("several connections and several subscriptions on one thread do not displace each other", async () => {
    const a = await client();
    const b = await client();
    const id = (await a.call("thread.create", { cwd: work }))["thread"]["id"] as number;
    const a1 = (await a.call("thread.subscribe", { thread: id }))["subscription"] as number;
    const a2 = (await a.call("thread.subscribe", { thread: id }))["subscription"] as number;
    const b1 = (await b.call("thread.subscribe", { thread: id }))["subscription"] as number;
    expect(new Set([a1, a2, b1]).size).toBe(3);

    toolThenText();
    const rt = registry.get(id);
    startRun(rt, "go");
    await idle(id);
    await until(() => a.forSub(a1).length === rt.log.head && a.forSub(a2).length === rt.log.head && b.forSub(b1).length === rt.log.head);
    await sleep(50);
    const log = rt.log.read(0);
    for (const [who, sub] of [[a, a1], [a, a2], [b, b1]] as const) {
      const got = who.forSub(sub);
      expect(got.map(({ subscription: _s, ...rest }) => rest)).toEqual(log);
    }

    // Stopping one leaves the others.
    await a.call("thread.unsubscribe", { subscription: a1 });
    rt.log.append({ type: "status", status: { state: "idle" } });
    await until(() => a.forSub(a2).length === log.length + 1 && b.forSub(b1).length === log.length + 1);
    expect(a.forSub(a1)).toHaveLength(log.length);
  });
});

function toolThenText(): void {
  fake.enqueue(
    { toolCalls: [{ id: "c1", name: "shell", arguments: { command: "echo hi" } }] },
    { text: "all done" },
  );
}

describe("closing connections", () => {
  it("closing a client drops its subscriptions and leaves the run alone", async () => {
    const c = await client();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "carried on", hold });
    const id = (await c.call("thread.create", { cwd: work, text: "go" }))["thread"]["id"] as number;
    await c.call("thread.subscribe", { thread: id });
    await until(() => c.snapshots.length === 1);
    c.rpc.close();
    await until(() => handler.closedConnections.length === 1);
    expect(registry.get(id).status.state).toBe("running");
    release();
    await idle(id);
    expect(registry.get(id).log.read(0).some((e) => (e["event"] as Frame)["reason"] === "done")).toBe(true);
  });

  it("a client that connects, says nothing and vanishes leaves nothing behind", async () => {
    const sock = createConnection({ path: sockPath });
    sock.on("error", () => undefined);
    await new Promise<void>((resolve) => sock.once("connect", () => resolve()));
    sock.destroy();
    await until(() => handler.closedConnections.length === 1);

    // A client that half-writes a request and vanishes.
    const half = createConnection({ path: sockPath });
    half.on("error", () => undefined);
    await new Promise<void>((resolve) => half.once("connect", () => resolve()));
    half.write('{"jsonrpc":"2.0","id":1,"method":"initia');
    half.destroy();
    await until(() => handler.closedConnections.length === 2);

    const c = await client();
    expect(await c.call("daemon.status")).toMatchObject({ threads_loaded: 0 });
    expect(registry.loaded).toBe(0);
  });

  it("a subscribed client that vanishes without reading does not disturb a run or other clients", async () => {
    const stay = await client();
    const id = (await stay.call("thread.create", { cwd: work }))["thread"]["id"] as number;
    const gone = createConnection({ path: sockPath });
    gone.on("error", () => undefined);
    await new Promise<void>((resolve) => gone.once("connect", () => resolve()));
    gone.pause();
    gone.write(
      `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocol: 1, client: { name: "g", version: "0" } } })}\n` +
        `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "thread.subscribe", params: { thread: id } })}\n`,
    );
    await stay.call("thread.subscribe", { thread: id });
    await until(() => stay.snapshots.length === 1);
    gone.destroy();
    toolThenText();
    startRun(registry.get(id), "go");
    await idle(id);
    await until(() => handler.closedConnections.length === 1);
    const log = registry.get(id).log;
    await until(() => stay.events.length === log.head);
    expect(stay.events.map((e) => e["seq"])).toEqual(Array.from({ length: log.head }, (_, i) => i + 1));
  });
});

const CHILD = `
import net from "node:net";
const s = net.createConnection({ path: process.env.SOCK });
s.setEncoding("utf8");
let ready = false;
let buf = "";
s.on("error", () => {});
s.on("data", (d) => {
  buf += d;
  if (!ready && buf.includes('"thread.snapshot"')) {
    ready = true;
    console.log("ready");
  }
});
s.on("connect", () => {
  const frames = [
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocol: 1, client: { name: "child", version: "0" } } },
    { jsonrpc: "2.0", id: 2, method: "thread.create", params: { cwd: process.env.CWD, text: "go" } },
    { jsonrpc: "2.0", id: 3, method: "thread.subscribe", params: { thread: 1, after_seq: 0 } },
  ];
  s.write(frames.map((f) => JSON.stringify(f) + "\\n").join(""));
});
setInterval(() => {}, 1000);
`;

describe("a client killed mid-run", () => {
  it("SIGKILL of a subscribed client lets the run finish, and a new client sees the whole stream", async () => {
    fake.enqueue(
      {
        toolCalls: [
          {
            id: "gated",
            name: "shell",
            arguments: { command: `touch ${gate}/started; until [ -e ${gate}/go ] || [ ! -d ${gate} ]; do sleep 0.02; done` },
          },
        ],
      },
      { text: "the final text" },
    );
    const child = spawn(process.execPath, ["--input-type=module", "-e", CHILD], {
      env: { ...process.env, SOCK: sockPath, CWD: work },
      stdio: ["ignore", "pipe", "inherit"],
    });
    children.push(child);
    let out = "";
    child.stdout!.on("data", (d: Buffer) => {
      out += d.toString();
    });
    await until(() => out.includes("ready"));
    await until(() => existsSync(join(gate, "started")));

    // Alive and subscribed, mid-tool.
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
    expect(registry.get(1).status.state).toBe("running");
    expect(handler.closedConnections).toHaveLength(0);
    expect(handler.creators).toHaveLength(1);

    const exited = new Promise<void>((resolve) => child.once("exit", () => resolve()));
    child.kill("SIGKILL");
    await exited;
    expect(child.signalCode).toBe("SIGKILL");

    await until(() => handler.closedConnections.length === 1);
    expect(handler.closedConnections[0]).toBe(handler.creators[0]);

    // The run did not notice.
    const rt = registry.get(1);
    expect(rt.status.state).toBe("running");
    await writeFile(join(gate, "go"), "");
    await idle(1);
    const log = rt.log.read(0);
    const types = log.map((e) => (e["event"] as Frame)["type"]);
    expect(types).toContain("tool_result");
    expect(log.filter((e) => (e["event"] as Frame)["type"] === "run_settled")).toHaveLength(1);
    expect((log[log.length - 2]!["event"] as Frame)["reason"]).toBe("done");

    // A new client sees all of it, in order, with no gap.
    const c = await client();
    const sub = await c.call("thread.subscribe", { thread: 1, after_seq: 0 });
    await until(() => c.snapshots.length === 1);
    await sleep(50);
    expect(c.events.map(({ subscription: _s, ...rest }) => rest)).toEqual(log);
    expect(c.events.map((e) => e["seq"])).toEqual(Array.from({ length: log.length }, (_, i) => i + 1));
    expect(c.snapshots[0]!["snapshot"]).toMatchObject({ head_seq: log.length, status: { state: "idle" } });
    expect(c.events.every((e) => e["subscription"] === sub["subscription"])).toBe(true);
    expect(rt.log.head).toBe(log.length);
  });
});
