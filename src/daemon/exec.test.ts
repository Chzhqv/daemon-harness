/**
 * The exec in place (T6, T7, T8): after an upgrade's shutdown, `daemon daemon run` starts the daemon
 * again in the same process. Every daemon here is the built CLI's `daemon daemon run`, in a scratch
 * home, with only PATH and HOME in its environment (test/helpers/harness.ts).
 */
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, readlinkSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RpcClient } from "../rpc/client.js";
import { connectUnix } from "../rpc/unix.js";
import { createEnv, gateExists, readGatePid, slowCommand, type TestEnv } from "../../test/helpers/harness.js";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** How long a test waits for a daemon to answer again after it was told to upgrade. */
const ANSWER_MS = 20_000;

const envs: TestEnv[] = [];
afterEach(async () => {
  for (const env of envs.splice(0)) await env.teardown();
});
async function newEnv(config = ""): Promise<TestEnv> {
  const env = await createEnv();
  envs.push(env);
  if (config !== "") appendFileSync(join(env.home, ".daemon", "config.toml"), config);
  return env;
}

interface Info {
  pid: number;
  started_ms: number;
  build: string;
}

const socketOf = (env: TestEnv): string => join(env.stateDir, "daemon.sock");
const memberSocketOf = (env: TestEnv): string => join(env.stateDir, "member.sock");

/** The daemon's own lines in daemon.log, in order. */
function logged(env: TestEnv): string[] {
  const file = join(env.stateDir, "daemon.log");
  if (!existsSync(file)) return [];
  return readFileSync(file, "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => (JSON.parse(l) as { msg: string }).msg);
}

/** Calls `method` on the control socket in a connection of its own; null when no daemon answers. */
async function call(env: TestEnv, method: string, params: unknown): Promise<{ daemon: Info; result: unknown } | null> {
  let client: RpcClient;
  try {
    client = new RpcClient(await connectUnix(socketOf(env)));
  } catch {
    return null;
  }
  try {
    const init = (await client.call("initialize", { protocol: 1, client: { name: "exec-test", version: "0" } })) as { daemon: Info };
    const result = method === "initialize" ? init : await (client.call as (m: string, p: unknown) => Promise<unknown>)(method, params);
    return { daemon: init.daemon, result };
  } catch {
    return null;
  } finally {
    client.close();
  }
}

/** Waits until a daemon answers on the control socket that started after `since`; null when none does in time. */
async function answerAfter(env: TestEnv, since: number): Promise<Info | null> {
  const deadline = Date.now() + ANSWER_MS;
  while (Date.now() < deadline) {
    const got = await call(env, "initialize", {});
    if (got !== null && got.daemon.started_ms > since) return got.daemon;
    await sleep(50);
  }
  return null;
}

/** What GET /v1/me answers on the member socket, without a token: its status, or null when nothing listens. */
function memberStatus(env: TestEnv): Promise<number | null> {
  return new Promise((resolve) => {
    const req = request({ socketPath: memberSocketOf(env), path: "/v1/me", method: "GET" }, (res) => {
      res.resume();
      resolve(res.statusCode ?? null);
    });
    req.on("error", () => resolve(null));
    req.end();
  });
}

/** `initialize` through the network door at `url`, with the owner token; null when it does not answer. */
async function doorInfo(env: TestEnv, url: string): Promise<Info | null> {
  const token = readFileSync(join(env.stateDir, "token"), "utf8").trim();
  try {
    const res = await fetch(new URL("/rpc", url), {
      method: "POST",
      headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocol: 1, client: { name: "exec-test", version: "0" } } }),
    });
    const body = (await res.json()) as { result?: { daemon: Info } };
    return body.result?.daemon ?? null;
  } catch {
    return null;
  }
}

/** The door's address each start of the daemon logged, in order. */
const doors = (env: TestEnv): string[] => logged(env).flatMap((m) => /^http door open on (\S+) /.exec(m)?.[1] ?? []);

/** Each listening Unix socket's inode and the name it is bound to (`@name` for an abstract one). */
function boundSockets(): Map<string, string> {
  const out = new Map<string, string>();
  for (const line of readFileSync("/proc/net/unix", "utf8").split("\n").slice(1)) {
    const f = line.trim().split(/\s+/);
    if (f.length >= 8) out.set(f[6]!, f[7]!);
  }
  return out;
}

/** The process's descriptors, each as its kind: a path, `socket:<bound name>`, or `pipe:`, `socket:`, `anon_inode:[...]`. */
function descriptors(pid: number): string[] {
  const bound = boundSockets();
  const dir = `/proc/${pid}/fd`;
  const out: string[] = [];
  for (const fd of readdirSync(dir)) {
    let target: string;
    try {
      target = readlinkSync(join(dir, fd));
    } catch {
      continue; // closed meanwhile
    }
    const socket = /^socket:\[(\d+)\]$/.exec(target);
    if (socket !== null) out.push(`socket:${bound.get(socket[1]!) ?? ""}`);
    else out.push(target.replace(/^(pipe|anon_inode):\[\d+\]$/, "$1:"));
  }
  return out.sort();
}

/** The descriptors once two reads 200 ms apart agree. */
async function quietDescriptors(pid: number): Promise<string[]> {
  let last = descriptors(pid);
  for (let i = 0; i < 50; i++) {
    await sleep(200);
    const now = descriptors(pid);
    if (JSON.stringify(now) === JSON.stringify(last)) return now;
    last = now;
  }
  return last;
}

/** Each child of `pid`: its pid, start time (clock ticks since boot) and state. */
function children(pid: number): Array<{ pid: number; start: string; state: string }> {
  const out: Array<{ pid: number; start: string; state: string }> = [];
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue;
    let stat: string;
    try {
      stat = readFileSync(`/proc/${name}/stat`, "latin1");
    } catch {
      continue;
    }
    const f = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // After the name: state (3), ppid (4), ... starttime (22).
    if (Number(f[1]) === pid) out.push({ pid: Number(name), start: f[19]!, state: f[0]! });
  }
  return out;
}

const lockName = (env: TestEnv): string => `@daemon-harness-${createHash("sha256").update(env.stateDir).digest("hex").slice(0, 16)}`;

/** True when `pid` holds the listening socket bound to `name`. */
function holds(pid: number, name: string): boolean {
  return descriptors(pid).includes(`socket:${name}`);
}

describe("the exec in place", { timeout: 90_000 }, () => {
  it("T6. an upgrade's forced shutdown starts the daemon again in the same process: the same pid and a new start on the control socket, the member socket and the network door, and the note is read", async () => {
    const env = await newEnv(`\n[server]\nhttp = "127.0.0.1:0"\n`);
    const daemon = await env.startDaemon();
    const before = (await call(env, "initialize", {}))!.daemon;
    expect(before.pid).toBe(daemon.pid);
    expect(await memberStatus(env)).toBe(401);
    expect(await doorInfo(env, doors(env)[0]!)).toEqual(before);

    expect((await call(env, "daemon.shutdown", { reason: "upgrade", force: true }))?.result).toEqual({});
    const after = await answerAfter(env, before.started_ms);
    expect(after?.pid).toBe(daemon.pid);
    expect(after?.build).toBe(before.build);
    // The process the harness started never exited: it is the same process, running again.
    expect(daemon.exited).toBe(false);
    // The member socket and the door are bound again, by the same process.
    expect(await memberStatus(env)).toBe(401);
    expect(holds(daemon.pid, memberSocketOf(env))).toBe(true);
    expect(holds(daemon.pid, socketOf(env))).toBe(true);
    const door = doors(env);
    expect(door).toHaveLength(2);
    expect(await doorInfo(env, door[1]!)).toEqual(after);

    // In order: the note, the stores closed and the lock given back ("stopped"), the exec, and the
    // new start, which reads the note and removes it.
    const msgs = logged(env);
    const at = (m: string | RegExp): number => msgs.findIndex((x) => (typeof m === "string" ? x === m : m.test(x)));
    const order = [
      at("upgrade: 0 member(s) working; not waiting"),
      at(/^upgrade: the drain took \d+\.\d s; it cuts nothing$/),
      at("shutting down: upgrade"),
      at("stopped"),
      at(`upgrade: starting the daemon again in place, as pid ${daemon.pid}`),
      msgs.lastIndexOf(`daemon starting: pid ${daemon.pid}, build ${before.build}`),
      at(`restart note from ${before.build}: it names 0 member(s); told nobody`),
    ];
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(existsSync(join(env.stateDir, "restart.json"))).toBe(false);
    // Node printed nothing of its own: no warning about execve.
    expect(daemon.stdout).toEqual([]);
    expect(daemon.stderr).toEqual([]);
  });

  it("T7. two upgrades leave the process as it was: the same descriptors, by count and kind, the lock held again, and a second daemon run is told one runs", async () => {
    const env = await newEnv();
    const daemon = await env.startDaemon();
    let info = (await call(env, "initialize", {}))!.daemon;
    const first = await quietDescriptors(daemon.pid);
    expect(holds(daemon.pid, lockName(env))).toBe(true);

    for (let i = 0; i < 2; i++) {
      expect((await call(env, "daemon.shutdown", { reason: "upgrade", force: true }))?.result).toEqual({});
      const next = await answerAfter(env, info.started_ms);
      expect(next?.pid).toBe(daemon.pid);
      info = next!;
    }
    const last = await quietDescriptors(daemon.pid);
    expect(last.length).toBe(first.length);
    expect(last).toEqual(first);
    expect(holds(daemon.pid, lockName(env))).toBe(true);
    expect(logged(env).filter((m) => m.startsWith("daemon starting: "))).toEqual(Array(3).fill(`daemon starting: pid ${daemon.pid}, build ${info.build}`));

    const second = await env.run(["daemon", "run"]);
    expect(second.code).toBe(0);
    expect(second.stdout).toEqual(["daemon already running"]);
    expect(daemon.exited).toBe(false);
  });

  it("T8. an upgrade --now cuts a run whose job ignores SIGTERM: the job is killed and reaped before the exec, so no child of the old image is left after it, and no zombie", async () => {
    const env = await newEnv();
    env.fake.enqueue({ toolCalls: [{ id: "c1", name: "shell", arguments: { command: `trap '' TERM; ${slowCommand(env.gatesDir, "a")}` } }] }, { text: "noted" });
    const daemon = await env.startDaemon();
    const before = (await call(env, "initialize", {}))!.daemon;
    await call(env, "board.create", { cwd: env.workDir, lead: true, text: "run it" });
    const deadline = Date.now() + ANSWER_MS;
    while (!gateExists(env.gatesDir, "started", "a") && Date.now() < deadline) await sleep(20);
    const job = readGatePid(env.gatesDir, "a");
    const old = children(daemon.pid);
    expect(old.map((c) => c.pid)).toContain(job);

    expect((await call(env, "daemon.shutdown", { reason: "upgrade", force: true }))?.result).toEqual({});
    const after = await answerAfter(env, before.started_ms);
    expect(after?.pid).toBe(daemon.pid);
    const now = children(daemon.pid);
    // No child the old image started is left, as a process or as a zombie.
    expect(now.filter((c) => old.some((o) => o.pid === c.pid && o.start === c.start))).toEqual([]);
    expect(now.filter((c) => c.state === "Z")).toEqual([]);
    expect(existsSync(`/proc/${job}`)).toBe(false);
    const msgs = logged(env);
    expect(msgs).toContain("upgrade: 1 member(s) working; --now: not waiting");
    expect(msgs.indexOf("stopped")).toBeLessThan(msgs.indexOf(`upgrade: starting the daemon again in place, as pid ${daemon.pid}`));
  });
});
