/** `daemon recap`, through the CLI against the daemon's handler: two boards with real runs of the fake model, `--board`, `--json`, an empty window, the states that need a run or a hold, and the usage errors. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { RecapSchema, type Recap } from "../proto/board.js";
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
  home = await mkdtemp("/tmp/daemon-recap-"); // short: a socket's path is limited to 108 bytes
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

/** The recap's text with each time replaced, since a time is the local clock's. */
async function recapText(...flags: string[]): Promise<string> {
  const r = await cli("recap", ...flags);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  return r.out.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, "<time>");
}

async function recapJson(...flags: string[]): Promise<Recap> {
  const r = await cli("recap", "--json", ...flags);
  expect(r.err).toBe("");
  expect(r.code).toBe(0);
  return RecapSchema.parse(JSON.parse(r.out));
}

async function quiet(board: string): Promise<void> {
  expect(await cli("board", "wait", board)).toEqual({ code: 0, out: "", err: "" });
}

const FAILED = `[health] @w1 run 2 failed: provider returned HTTP 400: {"error":{"message":"fake model: scripted error 400","type":"scripted_error"}}`;
const DOCS = `b1  waits for you  docs
  posts: 2 by you, 0 by members, 2 by the daemon
  runs: 2 started; ended: 1 done, 1 error
  model: 2 calls, 250 tokens in, 30 out, $0.0050
  jobs: 1 ended, 1 with a non-zero exit code, 0 stopped at their time limit
  members: 1 added, 1 retired
  <time> in #general: ${FAILED}
`;
const API = `b2  finished  api
  posts: 1 by you, 1 by members, 0 by the daemon
  runs: 1 started; ended: 1 done
  model: 2 calls, 700 tokens in, 45 out, $0.0125
  members: 1 added, 0 retired; threads: 1 created
  last post: <time> @lead in #main: The endpoint is in. Tests pass.
`;

it("prints what each board did, the last active first, and calls no model for it", async () => {
  expect(await cli("recap")).toEqual({ code: 0, out: "nothing happened on any board in the last 12 hours", err: "" });
  expect(await cli("recap", "--hours", "1", "--json")).toEqual({ code: 0, out: expect.stringMatching(/^\{"since_ms":\d+,"now_ms":\d+,"boards":\[\],"total":\{"runs":0,"calls":0,"cost_usd_micros":0\}\}$/), err: "" });
  expect(await cli("recap", "--hours", "1")).toEqual({ code: 0, out: "nothing happened on any board in the last 1 hour", err: "" });

  // b1: a worker runs a command that exits 3, its second run fails, and the human retires it.
  const docs = hub.create({ cwd: home, title: "docs", lead: false });
  docs.addMember({ handle: "w1", permission: "worker" });
  fake.enqueueFor(
    "You are @w1",
    { toolCalls: [{ id: "c1", name: "shell", arguments: { command: "exit 3" } }], usage: { prompt_tokens: 100, completion_tokens: 10, cost: 0.002 } },
    { text: "the check fails", usage: { prompt_tokens: 150, completion_tokens: 20, cost: 0.003 } },
    { status: 400 },
  );
  await cli("post", "b1", "--thread", "general", "--wake", "w1", "run the check");
  await quiet("b1");
  await cli("post", "b1", "--thread", "general", "--wake", "w1", "and again");
  await quiet("b1");
  expect((await cli("member", "retire", "b1", "w1")).out).toBe("retired @w1");

  // b2, after it: a lead posts its report in two lines, and the human makes a thread.
  hub.create({ cwd: home, title: "api" });
  fake.enqueueFor(
    "You are @lead",
    { toolCalls: [{ id: "p1", name: "board_post", arguments: { thread: "main", body: "The endpoint is in.\nTests pass.", wake: [] } }], usage: { prompt_tokens: 300, completion_tokens: 40, cost: 0.005 } },
    { text: "posted", usage: { prompt_tokens: 400, completion_tokens: 5, cost: 0.0075 } },
  );
  expect((await cli("board", "thread", "new", "b2", "auth", "--participants", "lead")).code).toBe(0);
  await cli("post", "b2", "add a /health endpoint");
  await quiet("b2");

  const asked = fake.requests.length;
  expect(asked).toBe(5);
  const heads = (): unknown[] => [store.board(1)?.head_seq, store.board(2)?.head_seq, store.traceHead(1, "w1"), store.traceHead(2, "lead")];
  const before = heads();
  expect(await recapText()).toBe(`${API}\n${DOCS}\ntotal: 2 boards, 3 runs started, 4 model calls, $0.0175`);
  expect(await recapText("--hours", "0.5", "--board", "b1")).toBe(`${DOCS}\ntotal: 1 board, 2 runs started, 2 model calls, $0.0050`);
  expect(await recapText("--board=2")).toBe(`${API}\ntotal: 1 board, 1 run started, 2 model calls, $0.0125`);

  const all = await recapJson();
  expect(all.now_ms - all.since_ms).toBeGreaterThanOrEqual(12 * 3_600_000);
  expect(all.now_ms - all.since_ms).toBeLessThan(12 * 3_600_000 + 10_000);
  expect(all.total).toEqual({ runs: 3, calls: 4, cost_usd_micros: 17_500 });
  expect(all.boards.map((b) => [b.board, b.title, b.state])).toEqual([[2, "api", "finished"], [1, "docs", "waits for you"]]);
  expect(all.boards[0]!.last_ms).toBeGreaterThan(all.boards[1]!.last_ms);
  expect(all.boards[1]).toMatchObject({
    posts: { you: 2, members: 0, system: 2 },
    runs: { started: 2, done: 1, error: 1, interrupted: 0, held: 0 },
    calls: 2,
    tokens_in: 250,
    tokens_out: 30,
    cost_usd_micros: 5_000,
    jobs: { ended: 1, failed: 1, timed_out: 0 },
    members: { added: 1, retired: 1 },
    threads: 0,
    last_post: null,
    alerts: [{ thread: 2, slug: "general", author: "system", text: FAILED }],
  });
  expect(all.boards[0]!.last_post).toMatchObject({ thread: 1, slug: "main", author: "lead", text: "The endpoint is in. Tests pass." });
  expect((await recapJson("--board", "b2")).boards.map((b) => b.board)).toEqual([2]);

  // Both boards have been quiet for longer than 3.6 ms.
  expect(await recapText("--hours", "0.000001")).toBe("nothing happened on any board in the last 0.000001 hours");
  expect(await recapText("--hours", "0.000001", "--board", "b2")).toBe("nothing happened on b2 in the last 0.000001 hours");
  expect(await cli("recap", "--board", "b9")).toEqual({ code: 1, out: "", err: "ENOTFOUND: board b9 not found" });

  // None of these recaps asked the model for anything, or wrote a row.
  expect(fake.requests).toHaveLength(asked);
  expect(heads()).toEqual(before);
});

it("says working while a run is open, finished after it, and archived once the board is put away", async () => {
  let release = (): void => {};
  const hold = new Promise<void>((resolve) => (release = resolve));
  hub.create({ cwd: home, title: "slow" });
  fake.enqueue({ text: "all done", hold, usage: { prompt_tokens: 10, completion_tokens: 5, cost: 0.001 } });
  await cli("post", "b1", "go");
  await fake.waitForRequests(1);
  expect((await recapJson()).boards).toMatchObject([{ board: 1, state: "working", runs: { started: 1, done: 0, error: 0, interrupted: 0, held: 0 }, calls: 0 }]);
  expect((await recapText()).split("\n").slice(0, 3)).toEqual(["b1  working  slow", "  posts: 1 by you, 0 by members, 0 by the daemon", "  runs: 1 started; ended: none"]);
  release();
  await quiet("b1");
  expect((await recapJson()).boards).toMatchObject([{ board: 1, state: "finished", runs: { started: 1, done: 1, error: 0, interrupted: 0, held: 0 }, calls: 1, cost_usd_micros: 1_000 }]);
  expect((await cli("board", "archive", "b1")).code).toBe(0);
  expect((await recapText()).split("\n")[0]).toBe("b1  archived  slow");
  expect(fake.requests).toHaveLength(1);
});

it("says on hold for a member held at a usage limit, as a daemon that starts reads it from the trace", async () => {
  const board = store.createBoard({ cwd: home, project_root: home, title: "limited" }).board;
  store.appendBoard(board, [{ type: "member_added", handle: "w1", permission: "worker", cwd: home, options: {} }]);
  const [posted] = store.appendBoard(board, [{ type: "posted", thread: 2, author: "human", kind: "chat", body: "go", wake: ["w1"], refs: [], origin: "explicit" }]);
  store.appendTrace(board, "w1", { type: "run_started", run: 1, from_board_seq: 2, to_board_seq: posted!.seq, trigger: { kind: "notified", seq: posted!.seq, from: "human" } });
  store.appendTrace(board, "w1", { type: "run_settled", run: 1, reason: "error", error: "usage limit", held_through: posted!.seq });
  expect(hub.loadAll()).toEqual({ boards: 1, interrupted: 0, jobs: 0 });
  expect(await recapText()).toBe(`b1  on hold  limited
  posts: 1 by you, 0 by members, 0 by the daemon
  runs: 1 started; ended: 1 held
  members: 1 added, 0 retired

total: 1 board, 1 run started, 0 model calls, $0.0000`);
  expect(fake.requests).toHaveLength(0);
});

it.each([
  [["recap", "--hours", "0"], "--hours must be a number of hours above 0, such as 12 or 0.5, not 0"],
  [["recap", "--hours=-3"], "--hours must be a number of hours above 0, such as 12 or 0.5, not -3"],
  [["recap", "--hours", "ten"], "--hours must be a number of hours above 0, such as 12 or 0.5, not ten"],
  [["recap", "--hours", "1e3"], "--hours must be a number of hours above 0, such as 12 or 0.5, not 1e3"],
  [["recap", "--hours", "0.0000000001"], "--hours must be a number of hours above 0, such as 12 or 0.5, not 0.0000000001"], // under a millisecond
  [["recap", "--hours", "99999999999999"], "--hours must be a number of hours above 0, such as 12 or 0.5, not 99999999999999"], // more milliseconds than a number counts exactly
  [["recap", "--hours"], "--hours needs a value"],
  [["recap", "--board", "x9"], "not a board id: x9"],
  [["recap", "--board"], "--board needs a value"],
  [["recap", "b1"], "unexpected argument b1"],
  [["recap", "--all"], "unknown flag --all"],
])("refuses %j as a usage error", async (argv, message) => {
  expect(await cli(...argv)).toEqual({ code: 2, out: "", err: `daemon: ${message}\nrun "daemon --help" for usage` });
});
