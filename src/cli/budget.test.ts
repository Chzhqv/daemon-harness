/** `daemon board budget`, and what `board wait`, `board list` and `board watch` say of a board held at its budget, through the CLI against the daemon's handler. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { main } from "./cli.js";

let home: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;

beforeEach(async () => {
  home = await mkdtemp("/tmp/daemon-budget-"); // short: a socket's path is limited to 108 bytes
  const paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }) });
  const control: DaemonControl = { info: { version: "t", build: "t", pid: 1, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  server = await listenUnix(paths.socket, (socket) => void serveConnection(socket, handler));
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});

afterEach(async () => {
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  await server.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(home, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

it("shows, sets and removes a budget, and says when a board is held at it", async () => {
  const b = hub.create({ cwd: home, lead: false });
  b.addMember({ handle: "w1", permission: "worker" });
  expect(await cli("board", "budget", "b1")).toEqual({ code: 0, out: "b1 has no budget", err: "" });
  expect(await cli("board", "budget", "b1", "0.50")).toEqual({ code: 0, out: "b1 budget $0.5000, spent $0.0000", err: "" });

  fake.enqueue({ text: "done", usage: { prompt_tokens: 1, completion_tokens: 1, cost: 0.75 } }, { text: "done" });
  await cli("post", "b1", "--wake", "w1", "go");
  expect((await cli("board", "wait", "b1")).code).toBe(0); // spent, but nothing is held back
  await cli("post", "b1", "--wake", "w1", "again");
  expect(await cli("board", "wait", "b1")).toEqual({ code: 1, out: "", err: "b1: held at its budget, with work waiting for 1 member(s); see daemon board budget b1" });
  expect((await cli("board", "budget", "b1")).out).toBe("b1 budget $0.5000, spent $0.7500: reached, so no new run starts");
  expect((await cli("board", "list")).out).toMatch(/^b1 {2}held at its budget/);

  expect((await cli("board", "budget", "b1", "none")).out).toBe("b1 has no budget");
  expect((await cli("board", "wait", "b1")).code).toBe(0);
  expect(store.traceEnvelopes(b.id, "w1").filter((t) => t.event.type === "run_settled")).toHaveLength(2);
  const log = (await cli("board", "watch", "b1", "--no-follow")).out;
  expect(log).toMatch(/@human set the board's budget to \$0\.5000[\s\S]*budget reached: \$0\.7500 of \$0\.5000; no new run starts[\s\S]*@human removed the board's budget/);
});

it.each(["0", "-5", "ten", "1e3", "0.0000001"])("refuses %s as a budget", async (text) => {
  const r = await cli("board", "budget", "b1", "--", text);
  expect(r.code).toBe(2);
  expect(r.err).toMatch(/not a budget/);
});
