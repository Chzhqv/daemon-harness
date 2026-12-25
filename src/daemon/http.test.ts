/**
 * Phase G: the network door. HTTP and WebSocket serve the same methods as the socket, behind tokens:
 * the owner token can do anything, a member token only `member.tool`, as its member, while its run lasts.
 */
import { mkdir, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { DaemonHandler, type DaemonControl } from "./handler.js";
import { isLoopback, openHttpDoor, parseAddress, type HttpDoor } from "./http.js";
import { ThreadRegistry } from "./registry.js";
import { MemberTokens, ownerToken } from "./tokens.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let door: HttpDoor;
let owner: string;
let tokens: MemberTokens;
let work: string;

async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function rpc(token: string | null, method: string, params: unknown = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${door.url}/rpc`, {
    method: "POST",
    headers: { "Content-Type": "application/json", ...(token !== null ? { Authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-http-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
  const control: DaemonControl = {
    info: { version: "t", build: "t", pid: 1, started_ms: Date.now() },
    connections: 0,
    stopping: false,
    shutdown: () => {},
  };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  owner = ownerToken(paths.stateDir);
  tokens = new MemberTokens();
  door = await openHttpDoor({ address: "127.0.0.1:0", handler, ownerToken: owner, memberTokens: tokens, log: () => {} });
  hub.memberAccess = { url: door.url, mint: (b, h) => tokens.mint(b, h) };
});

afterEach(async () => {
  await door.close("test over");
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("tokens and addresses", () => {
  it("makes the owner token once, private to the user", async () => {
    expect(owner).toMatch(/^dho_[\w-]{43}$/);
    expect(ownerToken(paths.stateDir)).toBe(owner);
    expect((await stat(join(paths.stateDir, "token"))).mode & 0o777).toBe(0o600);
    expect((await readFile(join(paths.stateDir, "token"), "utf8")).trim()).toBe(owner);
  });

  it("a member token works until it is revoked", () => {
    const g = tokens.mint(1, "w1");
    expect(tokens.lookup(g.token)).toMatchObject({ board: 1, handle: "w1" });
    const signal = tokens.lookup(g.token)!.signal;
    g.revoke();
    expect(tokens.lookup(g.token)).toBeNull();
    expect(signal.aborted).toBe(true);
  });

  it("parses host:port", () => {
    expect(parseAddress("127.0.0.1:7700")).toEqual({ host: "127.0.0.1", port: 7700 });
    expect(parseAddress("[::1]:7700")).toEqual({ host: "::1", port: 7700 });
    expect(parseAddress("localhost:0")).toEqual({ host: "localhost", port: 0 });
    expect(() => parseAddress("127.0.0.1")).toThrow(/needs a port/);
    expect(() => parseAddress("http://x:1/a")).toThrow(/host:port/);
    expect(isLoopback("127.0.0.1")).toBe(true);
    expect(isLoopback("0.0.0.0")).toBe(false);
  });
});

describe("POST /rpc", () => {
  it("needs a token, and answers health without one", async () => {
    expect((await rpc(null, "board.list")).status).toBe(401);
    expect((await rpc("dho_wrong", "board.list")).status).toBe(401);
    const health = await fetch(`${door.url}/health`);
    expect(await health.json()).toEqual({ ok: true });
    const pre = await fetch(`${door.url}/rpc`, { method: "OPTIONS" });
    expect(pre.status).toBe(204);
    expect(pre.headers.get("access-control-allow-headers")).toMatch(/Authorization/);
  });

  it("runs the socket's methods with the owner token", async () => {
    const created = await rpc(owner, "board.create", { cwd: work, lead: false });
    expect(created.status).toBe(200);
    expect(created.body.result.defaults).toEqual({ lead: null, worker: null }); // no lead: nothing to pay for yet
    const id = created.body.result.board.id as number;
    await rpc(owner, "board.post", { board: id, body: "hello over http", wake: [] });
    const list = await rpc(owner, "board.list");
    expect(list.body.result.boards.map((b: { id: number }) => b.id)).toContain(id);
    const bad = await rpc(owner, "board.get", { board: 999 });
    expect(bad.body.error.code).toBe(-32002);
    const unknown = await rpc(owner, "no.such");
    expect(unknown.body.error.code).toBe(-32601);
  });

  it("answers a body that is not JSON, or not a request, with a JSON-RPC error", async () => {
    const res = await fetch(`${door.url}/rpc`, { method: "POST", headers: { Authorization: `Bearer ${owner}` }, body: "{nope" });
    expect(((await res.json()) as { error: { code: number } }).error.code).toBe(-32700);
    const res2 = await fetch(`${door.url}/rpc`, { method: "POST", headers: { Authorization: `Bearer ${owner}` }, body: "[1,2]" });
    expect(((await res2.json()) as { error: { code: number } }).error.code).toBe(-32600);
  });
});

describe("member tokens", () => {
  it("allow only member.tool, acting as the member", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker" });
    const g = tokens.mint(b.id, "w1");
    const refused = await rpc(g.token, "board.list");
    expect(refused.body.error.message).toMatch(/EPERM: a member token can only call member.tool/);
    // The search reads every board, so it is the owner's alone.
    expect((await rpc(g.token, "board.search", { text: "hi" })).body.error.message).toBe("EPERM: a member token can only call member.tool, not board.search");
    expect((await rpc(owner, "board.search", { text: "hi" })).body.result).toEqual({ results: [], total: 0 });
    expect((await rpc(g.token, "board.recap", { since_ms: 0 })).body.error.message).toBe("EPERM: a member token can only call member.tool, not board.recap");
    const posted = await rpc(g.token, "member.tool", { name: "board_post", args: { thread: "general", body: "hi from outside", wake: [] } });
    expect(posted.body.result).toMatchObject({ is_error: false, text: expect.stringMatching(/^posted #\d+/) });
    expect(b.posts({}).at(-1)).toMatchObject({ author: "w1", body: "hi from outside" });
    // The board's own rules still hold: a worker cannot retire what it did not start.
    b.addMember({ handle: "w2", permission: "worker" });
    const retire = await rpc(g.token, "member.tool", { name: "member_retire", args: { handle: "w2" } });
    expect(retire.body.result).toMatchObject({ is_error: true, text: expect.stringMatching(/^EPERM/) });
    const native = await rpc(g.token, "member.tool", { name: "shell", args: { command: "id" } });
    expect(native.body.error.message).toMatch(/shell is not a board tool/);
    g.revoke();
    expect((await rpc(g.token, "member.tool", { name: "board_read" })).status).toBe(401);
    // The owner token cannot pretend to be a member.
    expect((await rpc(owner, "member.tool", { name: "board_read" })).body.error.message).toMatch(/needs a member token/);
  });

  it("a run's shell gets DAEMON_URL and a token that works during the run and dies with it", async () => {
    fake.enqueueFor(
      "You are @lead",
      {
        toolCalls: [
          {
            id: "c1",
            name: "shell",
            arguments: {
              command:
                'echo "$DAEMON_TOKEN" > token.txt; curl -s -H "Authorization: Bearer $DAEMON_TOKEN" -H "Content-Type: application/json" ' +
                '-d \'{"jsonrpc":"2.0","id":1,"method":"member.tool","params":{"name":"board_post","args":{"thread":"main","body":"posted with curl as $DAEMON_MEMBER","wake":[]}}}\' "$DAEMON_URL/rpc"',
            },
          },
        ],
      },
      { text: "done" },
    );
    const b = hub.create({ cwd: work, text: "go" });
    await until(() => fake.requests.length === 2 && b.working === 0, "the run to end");
    expect(b.posts({}).some((p) => p.author === "lead" && p.body === "posted with curl as $DAEMON_MEMBER")).toBe(true);
    const used = (await readFile(join(work, "token.txt"), "utf8")).trim();
    expect(used).toMatch(/^dhm_/);
    expect(tokens.size).toBe(0);
    expect((await rpc(used, "member.tool", { name: "board_read" })).status).toBe(401);
  });
});

describe("WebSocket /ws", () => {
  function open(query: string): Promise<{ ws: WebSocket; messages: any[]; call: (method: string, params?: unknown) => Promise<any> }> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(`${door.url.replace("http", "ws")}/ws${query}`);
      const messages: any[] = [];
      let next = 1;
      const waiting = new Map<number, (m: any) => void>();
      ws.onmessage = (e) => {
        const m = JSON.parse(String(e.data));
        if (m.id !== undefined && waiting.has(m.id)) {
          waiting.get(m.id)!(m);
          waiting.delete(m.id);
        } else messages.push(m);
      };
      ws.onerror = () => reject(new Error("websocket refused"));
      ws.onopen = () =>
        resolve({
          ws,
          messages,
          call: (method, params = {}) =>
            new Promise((done) => {
              const id = next++;
              waiting.set(id, done);
              ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
            }),
        });
    });
  }

  it("refuses a missing token", async () => {
    await expect(open("")).rejects.toThrow(/refused/);
    await expect(open("?token=dho_wrong")).rejects.toThrow(/refused/);
  });

  it("works like the socket: initialize first, then live board events", async () => {
    const c = await open(`?token=${owner}`);
    expect((await c.call("board.list")).error.code).toBe(-32003);
    expect((await c.call("initialize", { protocol: 1, client: { name: "test", version: "1" } })).result.protocol).toBe(1);
    const b = hub.create({ cwd: work, lead: false });
    const sub = await c.call("board.subscribe", { board: b.id });
    expect(sub.result.subscription).toBeGreaterThan(0);
    b.post({ author: "human", thread: "main", body: "live!", wake: [] });
    await until(() => c.messages.some((m) => m.method === "board.event" && JSON.stringify(m.params).includes("live!")), "the pushed event");
    c.ws.close();
  });

  it("tells clients when the daemon goes", async () => {
    const c = await open(`?token=${owner}`);
    await door.close("bye");
    await until(() => c.messages.some((m) => m.method === "daemon.shutting_down"), "the notice");
    expect(c.messages.find((m) => m.method === "daemon.shutting_down").params).toEqual({ reason: "bye" });
  });
});
