/**
 * `daemon daemon status` shows what `[power] keep_awake` does, through the CLI against the daemon's
 * handler. The work is a real hub's (a member in a run, a job), and `systemd-inhibit` is the test's
 * script (test/helpers/fake-inhibit.ts): no real inhibitor is taken.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { fakeInhibit, groupOf, inhibitStarts } from "../../test/helpers/fake-inhibit.js";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { keepAwake, workAhead, type KeepAwake, type KeepAwakeState } from "../daemon/power.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { threadScope } from "../daemon/thread.js";
import { looseBook } from "../jobs/jobs.js";
import { statePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { main } from "./cli.js";

let home: string;
let calls: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;
let logs: string[];
/** `[power] keep_awake`, as the test sets it. */
let on: boolean;
/** Set by a test: the daemon's inhibitor, checked by hand. */
let power: KeepAwake;
/** Ends the model's held answer. */
let letGo: () => void;

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-awake-"); // short: a socket's path is limited to 108 bytes
  calls = join(home, "inhibit-calls");
  const paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }) });
  logs = [];
  on = false;
  letGo = () => {};
  const control: DaemonControl = {
    info: { version: "t", build: "t", pid: 1, started_ms: Date.now() },
    connections: 0,
    stopping: false,
    shutdown: () => {},
    get keepAwake(): KeepAwakeState {
      return power.state();
    },
  };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  server = await listenUnix(paths.socket, (socket) => void serveConnection(socket, handler));
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  await server.close();
  letGo();
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  hub.closeAll();
  await power.stop();
  store.close();
  await fake.close();
  await rm(home, { recursive: true, force: true });
});

/** The inhibitor as the daemon makes it: the work is what the hub says. */
function inhibitor(program: string): KeepAwake {
  return keepAwake({ enabled: () => on, busy: workAhead(hub), log: (m) => logs.push(m), program });
}

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** The `keep_awake` line of `daemon daemon status`. */
async function shown(): Promise<string | undefined> {
  const r = await cli("daemon", "status");
  expect([r.code, r.err]).toEqual([0, ""]);
  return r.out.split("\n").find((l) => l.startsWith("keep_awake"));
}

async function until(cond: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 10_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

it("shows off, idle and holding: held while a member is in a run or a board's job runs, and not for a thread's job", async () => {
  power = inhibitor(fakeInhibit(join(home, "bin"), calls));
  power.check();
  expect(await shown()).toBe("keep_awake: off");
  on = true;
  power.check();
  expect(await shown()).toBe("keep_awake: idle");

  // A job of a thread is not work on a board.
  const threads = hub.jobs.start({ scope: threadScope(1), book: looseBook(), owner: "thread", command: "sleep 300", cwd: home, foreground: false }).job;
  expect(hub.busy).toBe(false);
  await threads.stop("system", "the test goes on");

  // A member in a run: the model's answer stays open.
  const b = hub.create({ cwd: home, lead: false });
  b.addMember({ handle: "w1", permission: "worker" });
  fake.enqueue({ text: "done", hold: new Promise<void>((resolve) => (letGo = resolve)) });
  await cli("post", "b1", "--wake", "w1", "go");
  await until(() => hub.working === 1, "the member's run");
  expect(hub.busy).toBe(true);
  power.check();
  await until(() => power.state() === "holding", "the inhibitor to be held");
  expect(await shown()).toBe("keep_awake: holding");
  const json = await cli("daemon", "status", "--json");
  expect((JSON.parse(json.out) as { keep_awake: string }).keep_awake).toBe("holding");

  // The run ends, and a job of the board runs on in the background: still work. Its owner is no
  // member, so its end wakes nobody.
  const scope = b.jobScope("w2");
  const job = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w2", command: "sleep 300", cwd: home, foreground: false }).job;
  letGo();
  await until(() => hub.working === 0, "the run to end");
  expect(hub.busy).toBe(true);
  await job.stop("human", "the test goes on");
  expect(hub.busy).toBe(false);

  // Nothing is under way any more: turned off, it is released at once.
  on = false;
  power.check();
  expect(await shown()).toBe("keep_awake: off");
  const [only, ...more] = inhibitStarts(calls);
  expect(more).toEqual([]);
  await until(() => groupOf(only!.pid).length === 0, "the inhibitor to be gone");
  await power.stop();
  expect(logs).toEqual(["power: keeping the computer awake while members work", "power: released"]);
});

it("shows unavailable when the setting is on and the program is missing", async () => {
  const program = join(home, "bin", "systemd-inhibit"); // never written
  power = inhibitor(program);
  on = true;
  const b = hub.create({ cwd: home, lead: false });
  const scope = b.jobScope("w1");
  scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w1", command: "sleep 300", cwd: home, foreground: false });
  power.check();
  await until(() => logs.length === 1, "the failure to be logged");
  expect(await shown()).toBe("keep_awake: unavailable");
  expect(logs).toEqual([`power: ${program} is not installed, so the computer is not kept awake`]);
});
