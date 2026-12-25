/** `daemon search`, through the CLI against the daemon's handler: what it finds, how it prints it, and what it refuses. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { BoardRuntime } from "../board/board.js";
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
let savedZone: string | undefined;
/** The time the store gives the next event. */
let clock: number;

/** A local time of the test's zone (UTC+9, no summer time), in ms. */
const at = (local: string): number => Date.parse(`${local.replace(" ", "T")}:00+09:00`);

beforeEach(async () => {
  // A fixed zone that is not UTC, and a fixed "now": the times printed and `--since` are local.
  savedZone = process.env["TZ"];
  process.env["TZ"] = "Asia/Tokyo";
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(at("2026-12-25 12:00"));
  clock = at("2026-12-20 08:00");

  home = await mkdtemp("/tmp/daemon-search-"); // short: a socket's path is limited to 108 bytes
  const paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db, { synchronous: "NORMAL", now: () => clock });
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
  // The search calls no model, and nothing in these tests wakes a member.
  expect(fake.requests).toHaveLength(0);
  await fake.close();
  await rm(home, { recursive: true, force: true });
  vi.useRealTimers();
  if (savedZone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = savedZone;
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A board with one worker, `@w1`. Its first post is #3. */
function board(title?: string): BoardRuntime {
  const b = hub.create({ cwd: home, lead: false, ...(title !== undefined ? { title } : {}) });
  b.addMember({ handle: "w1", permission: "worker" });
  return b;
}

/** A post at a local time that wakes nobody: the human's in #main, a member's in #general. Returns its seq. */
function post(b: BoardRuntime, local: string, author: string, body: string, supersedes?: number): number {
  clock = at(local);
  return b.post({ author, thread: author === "human" ? "main" : "general", body, wake: [], ...(supersedes !== undefined ? { supersedes } : {}) }).seq;
}

/** Two boards with three posts about the parser, and one post that is not. */
function parserPosts(): void {
  const b1 = board("Parser work");
  const b2 = board();
  post(b1, "2026-12-23 10:00", "human", "The Parser fails on empty input");
  post(b2, "2026-12-24 23:59", "w1", "parser: fixed in a1b2c3, see the tests");
  post(b1, "2026-12-25 00:00", "w1", "PARSER is green again");
  post(b2, "2026-12-25 09:30", "human", "nothing about it here");
}

const TODAY = "b1 Parser work  #4 [#general] @w1  2026-12-25 00:00  PARSER is green again";
const YESTERDAY = "b2  #3 [#general] @w1  2026-12-24 23:59  parser: fixed in a1b2c3, see the tests";
const EARLIER = "b1 Parser work  #3 [#main] @human  2026-12-23 10:00  The Parser fails on empty input";

it("finds a text on every board, whatever its case, newest first, and writes nothing", async () => {
  parserPosts();
  const heads = hub.list().map((b) => b.head_seq);
  expect(await cli("search", "parser")).toEqual({ code: 0, out: [TODAY, YESTERDAY, EARLIER].join("\n"), err: "" });
  expect((await cli("search", "pArSeR")).out).toBe([TODAY, YESTERDAY, EARLIER].join("\n"));
  // Several words are one phrase.
  expect((await cli("search", "parser fails")).out).toBe(EARLIER);
  expect((await cli("search", "fails parser")).out).toBe("no post matches");
  expect(hub.list().map((b) => b.head_seq)).toEqual(heads);
});

it("keeps to one board, one author and the days asked for", async () => {
  parserPosts();
  expect((await cli("search", "--board", "b2", "parser")).out).toBe(YESTERDAY);
  expect((await cli("search", "--board=1", "parser")).out).toBe([TODAY, EARLIER].join("\n"));
  expect((await cli("search", "--author", "human", "parser")).out).toBe(EARLIER);
  expect((await cli("search", "--author", "@w1", "parser")).out).toBe([TODAY, YESTERDAY].join("\n"));
  expect((await cli("search", "--author", "lead", "parser")).out).toBe("no post matches");
  // --since 1 is today from 00:00 local time; 2 is from yesterday's start.
  expect((await cli("search", "--since", "1", "parser")).out).toBe(TODAY);
  expect((await cli("search", "--since", "2", "parser")).out).toBe([TODAY, YESTERDAY].join("\n"));
  expect((await cli("search", "--since", "3", "parser")).out).toBe([TODAY, YESTERDAY, EARLIER].join("\n"));
  // More days than there are dates: everything.
  expect((await cli("search", "--since", "9007199254740991", "parser")).out).toBe([TODAY, YESTERDAY, EARLIER].join("\n"));
  expect((await cli("search", "--since", "2", "--author", "w1", "--board", "b1", "parser")).out).toBe(TODAY);
  expect(await cli("search", "--board", "b9", "parser")).toEqual({ code: 1, out: "", err: "ENOTFOUND: board b9 not found" });
});

it("stops at --limit and says how many more match", async () => {
  parserPosts();
  expect((await cli("search", "--limit", "2", "parser")).out).toBe([TODAY, YESTERDAY, "(1 more match: narrow the search, or raise --limit up to 200)"].join("\n"));
  expect((await cli("search", "--limit=3", "parser")).out).toBe([TODAY, YESTERDAY, EARLIER].join("\n"));

  // The default is 20, and a --limit above 200 is 200.
  const b3 = board("Many");
  for (let i = 1; i <= 205; i++) post(b3, "2026-12-25 10:00", "w1", `note ${i} of many`);
  const twenty = (await cli("search", "of many")).out.split("\n");
  expect(twenty).toHaveLength(21);
  expect(twenty[0]).toBe("b3 Many  #207 [#general] @w1  2026-12-25 10:00  note 205 of many");
  expect(twenty[19]).toBe("b3 Many  #188 [#general] @w1  2026-12-25 10:00  note 186 of many");
  expect(twenty[20]).toBe("(185 more match: narrow the search, or raise --limit up to 200)");
  const most = (await cli("search", "--limit", "1000", "of many")).out.split("\n");
  expect(most).toHaveLength(201);
  expect(most[199]).toBe("b3 Many  #8 [#general] @w1  2026-12-25 10:00  note 6 of many");
  expect(most[200]).toBe("(5 more match: narrow the search, or raise --limit up to 200)");
});

it("takes %, _, *, quotes and backslashes as they are", async () => {
  const b = board();
  post(b, "2026-12-24 10:00", "human", "coverage is 100% now");
  post(b, "2026-12-24 10:01", "human", "coverage is 100 percent now");
  post(b, "2026-12-24 10:02", "human", "use snake_case here");
  post(b, "2026-12-24 10:03", "human", "use snakeXcase here");
  post(b, "2026-12-24 10:04", "human", 'glob "*.ts" under C:\\src, then --force');
  post(b, "2026-12-24 10:05", "human", "glob all ts under C:/src");
  post(b, "2026-12-24 10:06", "w1", "Готово: ПАРСЕР исправлен");
  expect((await cli("search", "100%")).out).toBe("b1  #3 [#main] @human  2026-12-24 10:00  coverage is 100% now");
  expect((await cli("search", "%")).out).toBe("b1  #3 [#main] @human  2026-12-24 10:00  coverage is 100% now");
  expect((await cli("search", "E_C")).out).toBe("b1  #5 [#main] @human  2026-12-24 10:02  use snake_case here");
  expect((await cli("search", '"*.TS"')).out).toBe('b1  #7 [#main] @human  2026-12-24 10:04  glob "*.ts" under C:\\src, then --force');
  expect((await cli("search", "c:\\SRC")).out).toBe('b1  #7 [#main] @human  2026-12-24 10:04  glob "*.ts" under C:\\src, then --force');
  expect((await cli("search", "--", "--force")).out).toBe('b1  #7 [#main] @human  2026-12-24 10:04  glob "*.ts" under C:\\src, then --force');
  expect((await cli("search", "' OR 1=1 --")).out).toBe("no post matches");
  // Letters outside ASCII match in either case too.
  expect((await cli("search", "парсер")).out).toBe("b1  #9 [#general] @w1  2026-12-24 10:06  Готово: ПАРСЕР исправлен");
});

it("hides an archived board unless --all, or the board is named", async () => {
  const b1 = board("Live");
  const b2 = board("Old");
  post(b1, "2026-12-24 10:00", "human", "the cache is warm");
  post(b2, "2026-12-24 11:00", "human", "the cache was cold");
  await b2.archive("human");
  const live = "b1 Live  #3 [#main] @human  2026-12-24 10:00  the cache is warm";
  const old = "b2 Old  #3 [#main] @human  2026-12-24 11:00  the cache was cold";
  expect((await cli("search", "the cache")).out).toBe(live);
  expect((await cli("search", "--all", "the cache")).out).toBe([old, live].join("\n"));
  expect((await cli("search", "was cold")).out).toBe("no post matches");
  expect((await cli("search", "--board", "b2", "the cache")).out).toBe(old);
});

it("marks a superseded post", async () => {
  const b = board("API");
  const first = post(b, "2026-12-24 10:00", "human", "the API stays v1");
  post(b, "2026-12-24 12:00", "human", "the API moves to v2", first);
  expect((await cli("search", "the api")).out).toBe(
    ["b1 API  #4 [#main] @human  2026-12-24 12:00  the API moves to v2", "b1 API  #3 [#main] @human · superseded by #4  2026-12-24 10:00  the API stays v1"].join("\n"),
  );
});

it("shows one line of a long body around the first match", async () => {
  // 60 words on 60 lines: 239 characters once flattened.
  const words = Array.from({ length: 60 }, (_, i) => `w${String(i).padStart(2, "0")}`).join("\n");
  const b = board();
  post(b, "2026-12-24 10:00", "human", `Marker-one\n\n${words}`);
  post(b, "2026-12-24 10:01", "human", `${words}\n\tmarker-two   marker-two\n${words}`);
  post(b, "2026-12-24 10:02", "human", `${words} marker-three\n`);
  const head = (n: number): string => `b1  #${n} [#main] @human  2026-12-24 10:0${n - 3}  `;
  expect((await cli("search", "marker-ONE")).out).toBe(
    `${head(3)}Marker-one w00 w01 w02 w03 w04 w05 w06 w07 w08 w09 w10 w11 w12 w13 w14 w15 w16 w17 w18 w19 w20 w21 w22 w23 w24 w25 w26 w27 w28 w29 w30 w31 w32 w33 w34 w35 w36 …`,
  );
  expect((await cli("search", "marker-two")).out).toBe(
    `${head(4)}…1 w42 w43 w44 w45 w46 w47 w48 w49 w50 w51 w52 w53 w54 w55 w56 w57 w58 w59 marker-two marker-two w00 w01 w02 w03 w04 w05 w06 w07 w08 w09 w10 w11 w12 w13 w14 w1…`,
  );
  expect((await cli("search", "marker-three")).out).toBe(
    `${head(5)}…23 w24 w25 w26 w27 w28 w29 w30 w31 w32 w33 w34 w35 w36 w37 w38 w39 w40 w41 w42 w43 w44 w45 w46 w47 w48 w49 w50 w51 w52 w53 w54 w55 w56 w57 w58 w59 marker-three`,
  );
});

it("prints no match as a plain line and exits 0", async () => {
  expect(await cli("search", "anything")).toEqual({ code: 0, out: "no post matches", err: "" });
  parserPosts();
  expect(await cli("search", "no such text")).toEqual({ code: 0, out: "no post matches", err: "" });
  expect(await cli("search", "--json", "no such text")).toEqual({ code: 0, out: "[]", err: "" });
});

it("prints the results as JSON, with the whole body", async () => {
  const b = board("API");
  const first = post(b, "2026-12-24 10:00", "w1", "the API\nstays v1");
  post(b, "2026-12-24 12:00", "human", "no: the api moves to v2", first);
  const r = await cli("search", "--json", "the api");
  expect({ code: r.code, err: r.err }).toEqual({ code: 0, err: "" });
  expect(JSON.parse(r.out)).toEqual([
    { board: 1, board_title: "API", seq: 4, thread: 1, thread_slug: "main", author: "human", at_ms: at("2026-12-24 12:00"), superseded_by: null, snippet: "no: the api moves to v2", body: "no: the api moves to v2" },
    { board: 1, board_title: "API", seq: 3, thread: 2, thread_slug: "general", author: "w1", at_ms: at("2026-12-24 10:00"), superseded_by: 4, snippet: "the API stays v1", body: "the API\nstays v1" },
  ]);
  // The limit holds for JSON too.
  expect(JSON.parse((await cli("search", "--json", "--limit", "1", "the api")).out)).toHaveLength(1);
});

it.each([
  [[], "search needs exactly one text to look for (put it after -- if it starts with -)"],
  [["one", "two"], "search needs exactly one text to look for (put it after -- if it starts with -)"],
  [[""], "the text to search for is empty"],
  [[" \n\t"], "the text to search for is empty"],
  [["x".repeat(1001)], "the text to search for is longer than 1000 characters"],
  [["--board", "x9", "text"], "not a board id: x9"],
  [["--board", "text"], "search needs exactly one text to look for (put it after -- if it starts with -)"],
  [["--author", "@", "text"], "--author needs a handle, such as lead or human"],
  [["--since", "0", "text"], "--since must be 1 or more: 1 is today, 2 is since yesterday"],
  [["--since", "soon", "text"], "--since must be a non-negative integer, not soon"],
  [["--since", "-1", "text"], "--since needs a value"],
  [["--limit", "0", "text"], "--limit must be 1 or more"],
  [["--limit", "ten", "text"], "--limit must be a non-negative integer, not ten"],
  [["--all=yes", "text"], "--all takes no value"],
  [["--days", "2", "text"], "unknown flag --days"],
  [["-x"], "unknown flag -x"],
])("refuses search %j as a usage error", async (args, message) => {
  expect(await cli("search", ...args)).toEqual({ code: 2, out: "", err: `daemon: ${message}\nrun "daemon --help" for usage` });
});

it("takes a text of 1,000 characters, and lists the command in the usage", async () => {
  const b = board();
  post(b, "2026-12-24 10:00", "human", `start ${"x".repeat(1000)} end`);
  // A match longer than the line is shown from its start.
  expect((await cli("search", "x".repeat(1000))).out).toBe(`b1  #3 [#main] @human  2026-12-24 10:00  …${"x".repeat(158)}…`);
  expect((await cli("--help")).out).toContain('  daemon search [--board <board>] [--author <handle>] [--since <days>] [--limit <n>] [--all] [--json] [--] "<text>"');
});
