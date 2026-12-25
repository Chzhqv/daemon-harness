/**
 * `daemon post --in|--at|--every`, `daemon later` and `daemon later cancel`, through the CLI against
 * the daemon's handler. The clock is fixed (`Date` is vitest's fake one; timers are real), so each
 * time the CLI works out and prints is exact. Every time is written and read in local time, so the
 * expected lines hold in any time zone. That a board's timer makes the post at its time is tested
 * in `src/board/later.test.ts`.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { BoardHub } from "../board/hub.js";
import { BoardStore } from "../board/store.js";
import { DaemonHandler, type DaemonControl } from "../daemon/handler.js";
import { ThreadRegistry } from "../daemon/registry.js";
import { statePaths } from "../paths.js";
import { serveConnection } from "../rpc/server.js";
import { listenUnix, type UnixServer } from "../rpc/unix.js";
import { durationText, localMinute, parseDuration, parseLocalTime } from "./board.js";
import { main } from "./cli.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A local time, in ms since the epoch. */
const local = (year: number, month: number, day: number, hour: number, minute: number): number => new Date(year, month - 1, day, hour, minute).getTime();
/** What the clock says in every test: 2026-12-25 10:00, local time. */
const T0 = local(2026, 12, 25, 10, 0);

let home: string;
let store: BoardStore;
let hub: BoardHub;
let server: UnixServer;
let savedHome: string | undefined;

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["Date"], now: T0 });
  home = await mkdtemp("/tmp/daemon-later-"); // short: a socket's path is limited to 108 bytes
  const paths = statePaths(home);
  await mkdir(paths.stateDir, { recursive: true });
  store = BoardStore.open(paths.db, { now: () => Date.now() });
  // No member runs in this file: a model that is asked would be a fault, and nothing listens on port 9.
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }) });
  const control: DaemonControl = { info: { version: "t", build: "t", pid: 1, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  server = await listenUnix(paths.socket, (socket) => void serveConnection(socket, handler));
  savedHome = process.env["HOME"];
  process.env["HOME"] = home;
});

afterEach(async () => {
  vi.useRealTimers();
  if (savedHome === undefined) delete process.env["HOME"];
  else process.env["HOME"] = savedHome;
  await server.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await rm(home, { recursive: true, force: true });
});

async function cli(...argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const out: string[] = [];
  const err: string[] = [];
  const code = await main(argv, { out: (l) => out.push(l), err: (l) => err.push(l) });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

/** A board with a lead and a worker `w1`. Nobody is woken in these tests, so neither runs. */
function board(): void {
  hub.create({ cwd: home }).addMember({ handle: "w1", permission: "worker", owner: "lead" });
}

describe("durations and times as the human writes them", () => {
  it("a duration is a whole number above 0 with a unit, and is written back in the largest unit that holds it whole", () => {
    expect(["45s", "90m", "2h", "1d", "007m"].map(parseDuration)).toEqual([45_000, 90 * MIN, 2 * HOUR, DAY, 7 * MIN]);
    for (const text of ["", "2", "h", "0m", "1.5h", "-5m", "2w", "2 h", "2H", "1h30m", "99999999999999999d"]) expect(parseDuration(text), text).toBeNull();
    expect([45_000, 90 * MIN, 2 * HOUR, DAY, 36 * HOUR, 7 * DAY, 1500].map(durationText)).toEqual(["45s", "90m", "2h", "1d", "36h", "7d", "1500ms"]);
  });

  it("HH:MM is today, or tomorrow when it has passed; a date with a time is that minute, past or not; anything else is no time", () => {
    expect(parseLocalTime("10:00", T0)).toBe(T0);
    expect(parseLocalTime("10:01", T0)).toBe(T0 + MIN);
    expect(parseLocalTime("23:59", T0)).toBe(local(2026, 12, 25, 23, 59));
    expect(parseLocalTime("09:59", T0)).toBe(local(2026, 12, 26, 9, 59));
    expect(parseLocalTime("00:00", T0)).toBe(local(2026, 12, 26, 0, 0));
    // The last day of a month: tomorrow is the first of the next.
    expect(parseLocalTime("09:00", local(2026, 12, 31, 10, 0))).toBe(local(2027, 1, 1, 9, 0));
    expect(parseLocalTime("2026-12-26 09:00", T0)).toBe(local(2026, 12, 26, 9, 0));
    expect(parseLocalTime("2026-12-26T09:00", T0)).toBe(local(2026, 12, 26, 9, 0));
    expect(parseLocalTime("2026-12-24 08:00", T0)).toBe(local(2026, 12, 24, 8, 0));
    for (const text of ["", "9:00", "24:00", "10:60", "10:00:00", "tomorrow", "2026-12-26", "2026-02-30 10:00", "2026-13-01 10:00", "2026-12-26 9:00", "26-12-2026 09:00"]) expect(parseLocalTime(text, T0), text).toBeNull();
    expect([T0, T0 + 59_999, local(2027, 1, 2, 3, 4)].map(localMinute)).toEqual(["2026-12-25 10:00", "2026-12-25 10:00", "2027-01-02 03:04"]);
  });
});

describe("daemon post --in, --at, --every", () => {
  it("each form sets a later post with the thread and the wake list a post made now would have, and prints its number and its first time", async () => {
    board();
    const posts: [string[], string][] = [
      [["post", "b1", "--in", "2h", "check whether the deploy went through"], "later 1 on b1: 2026-12-25 12:00"],
      [["post", "b1", "--thread", "general", "--wake", "w1", "--at", "09:00", "--every", "1d", "--", "pull main and run the checks"], "later 2 on b1: 2026-12-26 09:00, then every 1d"],
      [["post", "b1", "--at", "10:30", "today still"], "later 3 on b1: 2026-12-25 10:30"],
      [["post", "b1", "--at", "2026-12-31 23:59", "the year's last"], "later 4 on b1: 2026-12-31 23:59"],
      [["post", "b1", "--at=2027-01-01T00:00", "--every", "90m", "--wake", "none", "a new year"], "later 5 on b1: 2027-01-01 00:00, then every 90m"],
      [["post", "b1", "--every", "90m", "--thread", "general", "look again"], "later 6 on b1: 2026-12-25 11:30, then every 90m"],
      [["post", "b1", "--in", "45s", "--every", "1h", "--", "-- soon, then hourly"], "later 7 on b1: 2026-12-25 10:00, then every 1h"],
    ];
    for (const [argv, line] of posts) expect(await cli(...argv), argv.join(" ")).toEqual({ code: 0, out: line, err: "" });

    // In #main a post wakes the lead unless told otherwise; elsewhere nobody. The text is the human's, unchanged.
    const sets = store.boardEnvelopes(1).flatMap((e) => (e.event.type === "later_set" ? [e.event] : []));
    expect(sets.map((e) => ({ later: e.later, thread: e.thread, wake: e.wake, due_ms: e.due_ms, every_ms: e.every_ms, by: e.by, body: e.body }))).toEqual([
      { later: 1, thread: 1, wake: ["lead"], due_ms: T0 + 2 * HOUR, every_ms: null, by: "human", body: "check whether the deploy went through" },
      { later: 2, thread: 2, wake: ["w1"], due_ms: local(2026, 12, 26, 9, 0), every_ms: DAY, by: "human", body: "pull main and run the checks" },
      { later: 3, thread: 1, wake: ["lead"], due_ms: T0 + 30 * MIN, every_ms: null, by: "human", body: "today still" },
      { later: 4, thread: 1, wake: ["lead"], due_ms: local(2026, 12, 31, 23, 59), every_ms: null, by: "human", body: "the year's last" },
      { later: 5, thread: 1, wake: [], due_ms: local(2027, 1, 1, 0, 0), every_ms: 90 * MIN, by: "human", body: "a new year" },
      { later: 6, thread: 2, wake: [], due_ms: T0 + 90 * MIN, every_ms: 90 * MIN, by: "human", body: "look again" },
      { later: 7, thread: 1, wake: ["lead"], due_ms: T0 + 45_000, every_ms: HOUR, by: "human", body: "-- soon, then hourly" },
    ]);
    // Nothing was posted: none is due.
    expect(hub.get(1).posts()).toEqual([]);

    expect(await cli("later")).toEqual({
      code: 0,
      err: "",
      out: [
        "later 7 on b1: 2026-12-25 10:00, then every 1h  [#main] -> @lead  -- soon, then hourly",
        "later 3 on b1: 2026-12-25 10:30  [#main] -> @lead  today still",
        "later 6 on b1: 2026-12-25 11:30, then every 90m  [#general]  look again",
        "later 1 on b1: 2026-12-25 12:00  [#main] -> @lead  check whether the deploy went through",
        "later 2 on b1: 2026-12-26 09:00, then every 1d  [#general] -> @w1  pull main and run the checks",
        "later 4 on b1: 2026-12-31 23:59  [#main] -> @lead  the year's last",
        "later 5 on b1: 2027-01-01 00:00, then every 90m  [#main]  a new year",
      ].join("\n"),
    });
  });

  it.each<[string[], string]>([
    [["post", "b1", "--in", "2h", "--at", "09:00", "x"], "--in and --at do not go together: give one time for the first post"],
    [["post", "b1", "--pin", "--in", "2h", "x"], "--pin cannot be combined with --in, --at or --every: it names a fact of now"],
    [["post", "b1", "--pin", "--at", "09:00", "x"], "--pin cannot be combined with --in, --at or --every: it names a fact of now"],
    [["post", "b1", "--supersedes", "3", "--every", "1h", "x"], "--supersedes cannot be combined with --in, --at or --every: it names a fact of now"],
    [["post", "b1", "--in", "0m", "x"], "--in is not a duration: 0m; give a whole number above 0 with a unit, s, m, h or d, such as 90m"],
    [["post", "b1", "--in", "2", "x"], "--in is not a duration: 2; give a whole number above 0 with a unit, s, m, h or d, such as 90m"],
    [["post", "b1", "--in", "1.5h", "x"], "--in is not a duration: 1.5h; give a whole number above 0 with a unit, s, m, h or d, such as 90m"],
    [["post", "b1", "--in", "2w", "x"], "--in is not a duration: 2w; give a whole number above 0 with a unit, s, m, h or d, such as 90m"],
    [["post", "b1", "--in", "-5m", "x"], "--in needs a value"],
    [["post", "b1", "--in", "100000000d", "x"], "--in 100000000d is too far ahead"],
    [["post", "b1", "--every", "soon", "x"], "--every is not a duration: soon; give a whole number above 0 with a unit, s, m, h or d, such as 90m"],
    [["post", "b1", "--every", "30s", "x"], "--every must be at least 1m, not 30s"],
    [["post", "b1", "--in", "1h", "--every", "59s", "x"], "--every must be at least 1m, not 59s"],
    [["post", "b1", "--every", "100000000d", "x"], "--every 100000000d is too far ahead"],
    [["post", "b1", "--at", "25:00", "x"], "--at is not a time: 25:00; give HH:MM, or YYYY-MM-DD HH:MM (local time)"],
    [["post", "b1", "--at", "9:00", "x"], "--at is not a time: 9:00; give HH:MM, or YYYY-MM-DD HH:MM (local time)"],
    [["post", "b1", "--at", "tomorrow", "x"], "--at is not a time: tomorrow; give HH:MM, or YYYY-MM-DD HH:MM (local time)"],
    [["post", "b1", "--at", "2026-02-30T10:00", "x"], "--at is not a time: 2026-02-30T10:00; give HH:MM, or YYYY-MM-DD HH:MM (local time)"],
    [["post", "b1", "--at", "2026-12-25 09:59", "x"], "--at 2026-12-25 09:59 is in the past"],
    [["post", "b1", "--at", "2025-01-01T00:00", "--every", "1d", "x"], "--at 2025-01-01T00:00 is in the past"],
    [["post", "b1", "--at", "2026-12-26", "09:00", "x"], "post needs a board and exactly one message (put it after -- if it starts with -)"],
    [["post", "b1", "--in", "2h"], "post needs a board and exactly one message (put it after -- if it starts with -)"],
    [["post", "b1", "--every"], "--every needs a value"],
    [["later", "nope"], "not a board id: nope"],
    [["later", "b1", "b2"], "unexpected argument b2"],
    [["later", "--all"], "unknown flag --all"],
    [["later", "cancel"], "later cancel needs a board id, such as b1"],
    [["later", "cancel", "b1"], "later cancel needs a later post's number, such as 3"],
    [["later", "cancel", "b1", "x"], "not a later post's number: x"],
    [["later", "cancel", "b1", "0"], "not a later post's number: 0"],
    [["later", "cancel", "b1", "3", "4"], "unexpected argument 4"],
  ])("%j is a usage error (exit 2), and nothing is set", async (argv, message) => {
    board();
    const head = hub.get(1).fold.head;
    expect(await cli(...argv)).toEqual({ code: 2, out: "", err: `daemon: ${message}\nrun "daemon --help" for usage` });
    expect(hub.get(1).fold.head).toBe(head);
  });

  it("what the board refuses is its own message and exit 1: an unknown member or thread, an archived board", async () => {
    board();
    expect(await cli("post", "b1", "--wake", "nobody", "--in", "1h", "x")).toEqual({ code: 1, out: "", err: "ENOTFOUND: no member @nobody on b1" });
    expect(await cli("post", "b1", "--thread", "nope", "--every", "1h", "x")).toEqual({ code: 1, out: "", err: "ENOTFOUND: no thread nope on b1; threads: #main, #general" });
    expect(await cli("post", "b9", "--in", "1h", "x")).toEqual({ code: 1, out: "", err: "ENOTFOUND: board b9 not found" });
    await hub.get(1).archive("human");
    expect(await cli("post", "b1", "--in", "1h", "x")).toEqual({ code: 1, out: "", err: "EINVALID: b1 is archived; restore it first" });
    expect(hub.get(1).laters()).toEqual([]);
  });

  it("the usage text names the later forms of post and the later commands", async () => {
    const help = (await cli("--help")).out;
    // One line for post, with the forms of now and of later: tab completion has one row per command.
    expect(help).toContain('daemon post <board> [--thread <slug>] [--wake <h,h|none>] [--pin] [--supersedes <seq>] [--in <duration> | --at <time>] [--every <duration>] [--] "<text>"');
    expect(help).toContain("daemon later [<board>] [--json]");
    expect(help).toContain("daemon later cancel <board> <n>");
  });
});

describe("daemon later", () => {
  it("lists the open ones of every board that is not archived, or of one board, soonest first, each on one line; --json gives them whole", async () => {
    board();
    hub.create({ cwd: home, lead: false });
    hub.create({ cwd: home, lead: false });
    expect(await cli("later")).toEqual({ code: 0, out: "no later posts", err: "" });
    const long = `first line\n  second line ${"x".repeat(100)}`;
    await cli("post", "b1", "--in", "3h", long);
    await cli("post", "b2", "--thread", "general", "--in", "1h", "--every", "2h", "on the second board");
    await cli("post", "b3", "--thread", "general", "--in", "2h", "on a board put away");
    await cli("post", "b1", "--thread", "general", "--in", "1h", "at the same time as b2's");
    await hub.get(3).archive("human");

    const b1 = [
      "later 2 on b1: 2026-12-25 11:00  [#general]  at the same time as b2's",
      `later 1 on b1: 2026-12-25 13:00  [#main] -> @lead  first line second line ${"x".repeat(56)}…`,
    ];
    const b2 = "later 1 on b2: 2026-12-25 11:00, then every 2h  [#general]  on the second board";
    expect((await cli("later")).out).toBe([b1[0], b2, b1[1]].join("\n"));
    expect((await cli("later", "b1")).out).toBe(b1.join("\n"));
    expect((await cli("later", "2")).out).toBe(b2);
    // An archived board is left out of the list of all, and shown when it is named.
    expect((await cli("later", "b3")).out).toBe("later 1 on b3: 2026-12-25 12:00  [#general]  on a board put away");
    expect(await cli("later", "b9")).toEqual({ code: 1, out: "", err: "ENOTFOUND: board b9 not found" });

    const json = await cli("later", "b1", "--json");
    expect(json.code).toBe(0);
    expect(JSON.parse(json.out)).toEqual([
      { board: 1, later: 2, thread: 2, slug: "general", body: "at the same time as b2's", wake: [], due_ms: T0 + HOUR, every_ms: null, by: "human" },
      { board: 1, later: 1, thread: 1, slug: "main", body: long, wake: ["lead"], due_ms: T0 + 3 * HOUR, every_ms: null, by: "human" },
    ]);
    expect(JSON.parse((await cli("later", "--json")).out)).toHaveLength(3);
  });

  it("cancel takes one out, and says which later post it is when the number is unknown or the later post is over", async () => {
    board();
    await cli("post", "b1", "--in", "1h", "one");
    await cli("post", "b1", "--every", "1d", "two");
    expect(await cli("later", "cancel", "b1", "2")).toEqual({ code: 0, out: "later 2 on b1 cancelled", err: "" });
    expect((await cli("later", "b1")).out).toBe("later 1 on b1: 2026-12-25 11:00  [#main] -> @lead  one");
    expect(store.boardEnvelopes(1).at(-1)!.event).toEqual({ type: "later_cancelled", later: 2, by: "human" });

    expect(await cli("later", "cancel", "b1", "2")).toEqual({ code: 1, out: "", err: "EINVALID: later post 2 on b1 was cancelled already" });
    expect(await cli("later", "cancel", "1", "9")).toEqual({ code: 1, out: "", err: "ENOTFOUND: no later post 9 on b1; daemon later b1 lists the open ones" });
    expect(await cli("later", "cancel", "b9", "1")).toEqual({ code: 1, out: "", err: "ENOTFOUND: board b9 not found" });
    expect(await cli("later", "cancel", "b1", "1")).toEqual({ code: 0, out: "later 1 on b1 cancelled", err: "" });
    expect(await cli("later", "b1")).toEqual({ code: 0, out: "no later posts", err: "" });
  });

  it("board watch shows a later post set, cancelled and posted, and board show the post made of it; one posted for its one time cannot be cancelled", async () => {
    const b = hub.create({ cwd: home, lead: false });
    await cli("post", "b1", "--thread", "general", "--in", "90m", "--every", "1d", "--", "pull main and\nrun the checks");
    await cli("post", "b1", "--thread", "general", "--in", "2h", "never made");
    await cli("post", "b1", "--thread", "general", "--in", "90m", "made once");
    await cli("later", "cancel", "b1", "2");

    // The clock reaches the first slot, and the board looks, as its timer makes it do at that time.
    vi.setSystemTime(T0 + 90 * MIN);
    b.schedule();
    await new Promise((r) => setImmediate(r));
    expect((await cli("board", "watch", "b1", "--no-follow")).out).toBe(
      [
        `#1 board created in ${home}`,
        "#2 @human set later 1: 2026-12-25 11:30, then every 1d [#general]\n    pull main and\n    run the checks",
        "#3 @human set later 2: 2026-12-25 12:00 [#general]\n    never made",
        "#4 @human set later 3: 2026-12-25 11:30 [#general]\n    made once",
        "#5 @human cancelled later 2",
        "#6 [#general] @human\n    pull main and\n    run the checks",
        "#7 later 1 posted as #6, for 2026-12-25 11:30",
        "#8 [#general] @human\n    made once",
        "#9 later 3 posted as #8, for 2026-12-25 11:30",
      ].join("\n"),
    );
    expect((await cli("board", "show", "b1")).out).toContain("posts (newest 2):\n#6 [#general] @human\n    pull main and\n    run the checks\n#8 [#general] @human\n    made once");
    expect((await cli("later")).out).toBe("later 1 on b1: 2026-12-26 11:30, then every 1d  [#general]  pull main and run the checks");
    expect(await cli("later", "cancel", "b1", "3")).toEqual({ code: 1, out: "", err: "EINVALID: later post 3 on b1 is finished: it was posted" });
  });
});
