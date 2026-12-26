/** `daemon board usage`, through the CLI against the daemon's handler: what real runs on two boards add up to. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { UsageReportSchema } from "../proto/board.js";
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
  home = await mkdtemp("/tmp/daemon-usage-"); // short: a socket's path is limited to 108 bytes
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

it("adds up the runs of every board, an archived one too", async () => {
  expect((await cli("board", "usage")).out).toBe("usage of all time: 0 boards, 0 runs, 0 model calls, $0.0000");

  const b1 = hub.create({ cwd: home, title: "Shop", lead: false });
  b1.addMember({ handle: "w1", permission: "worker" });
  const b2 = hub.create({ cwd: home, lead: false });
  b2.addMember({ handle: "w2", permission: "worker" });
  // On b1, two calls of one run with a tool call between them; on b2, one call.
  fake.enqueue(
    { toolCalls: [{ id: "c1", name: "board_read", arguments: {} }], usage: { prompt_tokens: 100, completion_tokens: 10, cached_tokens: 60, cost: 0.5 } },
    { text: "done", usage: { prompt_tokens: 200, completion_tokens: 20, cached_tokens: 190, cost: 0.25 } },
  );
  await cli("post", "b1", "--wake", "w1", "go");
  expect((await cli("board", "wait", "b1")).code).toBe(0);
  fake.enqueue({ text: "done", usage: { prompt_tokens: 40, completion_tokens: 4, cost: 0.125 } });
  await cli("post", "b2", "--wake", "w2", "go");
  expect((await cli("board", "wait", "b2")).code).toBe(0);
  expect((await cli("board", "archive", "b2")).code).toBe(0);

  const json = await cli("board", "usage", "--json");
  expect(json.code).toBe(0);
  const u = UsageReportSchema.parse(JSON.parse(json.out));
  expect(u.total).toEqual({ runs: 2, calls: 3, input: 90, cache_write: 0, cache_read: 250, output: 34, cost_usd_micros: 875_000 });
  expect(u.by_board.map((r) => [r.board, r.title, r.calls, r.cost_usd_micros])).toEqual([[b1.id, "Shop", 2, 750_000], [b2.id, null, 1, 125_000]]);
  expect(u.by_model.map((r) => [r.model, r.runs])).toEqual([["fake/fake-model", 2]]);
  expect(u.idle.first.calls).toBe(2);
  expect(u.idle.within_5m).toEqual({ calls: 1, input_side: 200, cache_read: 190, cache_write: 0 });
  // The ledger of each board says the same.
  expect(b1.ledger().total.cost_usd_micros + b2.ledger().total.cost_usd_micros).toBe(u.total.cost_usd_micros);

  const text = (await cli("board", "usage")).out.split("\n");
  expect(text[0]).toBe("usage of all time: 2 boards, 2 runs, 3 model calls, $0.8750");
  expect(text.some((l) => /^b1 Shop +1 +2 /.test(l))).toBe(true);

  // A run that the human's own session started (a client of the board) is the human's, like the other two.
  const me = b1.ensureClient("me");
  fake.enqueue({ text: "done", usage: { prompt_tokens: 10, completion_tokens: 1, cost: 0 } });
  b1.post({ author: me, thread: "general", body: "and this", wake: ["w1"] });
  expect((await cli("board", "wait", "b1")).code).toBe(0);
  const again = UsageReportSchema.parse(JSON.parse((await cli("board", "usage", "--json")).out));
  expect(again.by_cause.map((r) => [r.cause, r.runs])).toEqual([["human", 3]]);

  // Today is in it; nothing is older than today.
  expect((await cli("board", "usage", "--days", "1")).out.split("\n")[0]).toMatch(/^usage since \d{4}-\d\d-\d\d: 2 boards, 3 runs, 4 model calls, \$0\.8750$/);
});

it("refuses a wrong command line", async () => {
  expect(await cli("board", "usage", "--days", "0")).toMatchObject({ code: 2, out: "" });
  expect((await cli("board", "usage", "--days", "0")).err).toContain("--days must be 1 or more");
  expect((await cli("board", "usage", "--days", "x")).code).toBe(2);
  expect((await cli("board", "usage", "b1")).code).toBe(2);
});
