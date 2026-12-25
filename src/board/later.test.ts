/**
 * Later posts in the runtime: a post the human set for a time is made by the board at that time,
 * once or again and again, and is made once when a daemon was down or a board archived over its
 * slots.
 *
 * The clock is the test's. `Date` and `setTimeout`, which the board's one timer uses, are vitest's
 * fake ones, so a test says what time it is and moves it, and a post is made at an exact ms; the
 * store reads the same clock. Nothing waits for real time but a member's run: the fake model
 * answers over real HTTP and pauses on a timer between its chunks, so `until` gives it real time
 * and moves the test's clock on by 2 ms at a time.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardEnvelope, BoardEvent } from "../proto/board.js";
import { BoardError, LATER_CHECK_MS, LATER_EVERY_MIN_MS, LATER_MAX, LATER_RETRY_MS, type BoardRuntime, type Notice } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** When each test starts: 2026-12-25 10:00, local time. */
const T0 = new Date(2026, 11, 25, 10, 0, 0).getTime();

/** The real `setTimeout`, taken before a test installs the fake one. */
const realTimeout = globalThis.setTimeout;
const realSleep = (ms: number): Promise<void> => new Promise((r) => realTimeout(r, ms));

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let logs: string[];
let notices: Notice[];

/** A hub on the test's database, as a daemon that starts has one. The store's times are the test's clock's. */
function openHub(): BoardHub {
  store = BoardStore.open(join(paths.stateDir, "daemon.db"), { now: () => Date.now() });
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: (m) => logs.push(m),
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    notify: (n) => notices.push(n),
  });
  return hub;
}

/** Lets what is queued run: a board's schedule, coalesced in a microtask, and what it starts. The clock stays. */
const turn = (): Promise<unknown> => vi.advanceTimersByTimeAsync(0);
/** Moves the clock on by `ms`, firing each timer at its time. */
const advance = (ms: number): Promise<unknown> => vi.advanceTimersByTimeAsync(ms);

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = performance.now() + ms;
  while (!cond()) {
    if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
    await realSleep(5);
    await advance(2);
  }
}

/**
 * The daemon is gone, without a word to its boards, and another starts on the same database when
 * the clock says `at`: it loads and recovers every board, then schedules them.
 */
async function restart(at: number): Promise<BoardRuntime> {
  hub.closeAll();
  store.close();
  vi.setSystemTime(at);
  openHub();
  hub.loadAll();
  hub.startAll();
  await turn();
  return hub.get(1);
}

const log = (b: BoardRuntime): BoardEnvelope[] => store.boardEnvelopes(b.id);
const settled = (b: BoardRuntime, h: string): number => store.traceEnvelopes(b.id, h).filter((t) => t.event.type === "run_settled").length;

/**
 * Each post made of a later post, in the log's order: its `later_fired` and the `posted` event it
 * names, which must be the event just before it, written at the same time.
 */
function fires(b: BoardRuntime): { later: number; slot: number; at: number; body: string }[] {
  const all = log(b);
  return all.flatMap((env, i) => {
    if (env.event.type !== "later_fired") return [];
    const post = all[i - 1]!;
    expect(post.event.type).toBe("posted");
    expect([post.seq, post.at_ms]).toEqual([env.event.post, env.at_ms]);
    return [{ later: env.event.later, slot: env.event.slot_ms, at: env.at_ms, body: post.event.type === "posted" ? post.event.body : "" }];
  });
}

/** What a call is refused with, as a client reads it. */
function refusal(f: () => unknown): string {
  try {
    f();
  } catch (err) {
    if (err instanceof BoardError) return `${err.code}: ${err.message}`;
    throw err;
  }
  return "accepted";
}

/** A board with no lead and one worker, `w1`: nothing on it runs unless a test wakes it. */
function quietBoard(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "w1", permission: "worker" });
  return b;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], now: T0 });
  root = await mkdtemp(join(tmpdir(), "daemon-later-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  logs = [];
  notices = [];
  openHub();
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("A. a later post is made at its time", () => {
  it("and not a ms before, as the human's own post with its text unchanged: `posted` and `later_fired` are one write at that time, and the member it wakes gets the run", async () => {
    fake.enqueueFor("You are @lead", { text: "checked: the deploy went through" });
    const b = hub.create({ cwd: work });
    const body = "Check whether the deploy went through.\n  Say so in #main.";
    const due = T0 + 2 * HOUR;
    expect(b.later({ by: "human", thread: "main", body, wake: ["lead"], dueMs: due })).toEqual({ later: 1, due_ms: due });
    const head = b.fold.head;
    expect(log(b).at(-1)).toEqual({ board: 1, seq: head, at_ms: T0, event: { type: "later_set", later: 1, thread: 1, body, wake: ["lead"], due_ms: due, every_ms: null, by: "human" } });
    expect(b.laters()).toEqual([{ board: 1, later: 1, thread: 1, slug: "main", body, wake: ["lead"], due_ms: due, every_ms: null, by: "human" }]);

    await advance(2 * HOUR - 1);
    expect(b.fold.head).toBe(head);
    expect(fake.requests).toHaveLength(0);

    await advance(1);
    expect(log(b).slice(head)).toEqual([
      { board: 1, seq: head + 1, at_ms: due, event: { type: "posted", thread: 1, author: "human", kind: "chat", body, wake: ["lead"], refs: [], reply_to: null, origin: "explicit" } },
      { board: 1, seq: head + 2, at_ms: due, event: { type: "later_fired", later: 1, slot_ms: due, post: head + 1 } },
    ]);
    // Posted for its one time: it is open no more.
    expect(b.laters()).toEqual([]);
    expect(b.fold.endedLaters.get(1)).toBe("posted");

    await until(() => settled(b, "lead") === 1 && b.working === 0, "the lead's run");
    expect(fake.requests).toHaveLength(1);
    expect(JSON.stringify(fake.requests[0]!.body.messages)).toContain(JSON.stringify(body).slice(1, -1));
    const started = store.traceEnvelopes(b.id, "lead").find((t) => t.event.type === "run_started")!;
    expect(started.event).toMatchObject({ trigger: { kind: "notified", seq: head + 1, from: "human" }, to_board_seq: head + 2 });
    expect(store.cursor(b.id, "lead")).toBe(head + 2);

    // Once: more time brings no second post and no second run.
    await advance(3 * DAY);
    expect(fires(b)).toHaveLength(1);
    expect(b.fold.head).toBe(head + 2);
    expect(fake.requests).toHaveLength(1);
  });

  it("one that repeats is made at every slot, each with its own `later_fired`, and stays open, due at the slot after", async () => {
    const b = quietBoard();
    const due = T0 + HOUR;
    const body = "pull main and run the checks";
    b.later({ by: "human", thread: "general", body, dueMs: due, everyMs: DAY });
    await advance(HOUR - 1);
    expect(fires(b)).toEqual([]);
    await advance(1 + 2 * DAY);
    expect(fires(b)).toEqual([
      { later: 1, slot: due, at: due, body },
      { later: 1, slot: due + DAY, at: due + DAY, body },
      { later: 1, slot: due + 2 * DAY, at: due + 2 * DAY, body },
    ]);
    expect(b.laters()).toEqual([{ board: 1, later: 1, thread: 2, slug: "general", body, wake: [], due_ms: due + 3 * DAY, every_ms: DAY, by: "human" }]);
  });

  it("several are made each at its own time, and those due at once soonest first", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "second", dueMs: T0 + 2 * HOUR });
    b.later({ by: "human", thread: "general", body: "first", dueMs: T0 + HOUR });
    b.later({ by: "human", thread: "general", body: "also second", dueMs: T0 + 2 * HOUR });
    expect(b.laters().map((l) => l.later)).toEqual([2, 1, 3]);
    await advance(HOUR);
    expect(fires(b)).toEqual([{ later: 2, slot: T0 + HOUR, at: T0 + HOUR, body: "first" }]);
    await advance(HOUR);
    expect(fires(b).slice(1)).toEqual([
      { later: 1, slot: T0 + 2 * HOUR, at: T0 + 2 * HOUR, body: "second" },
      { later: 3, slot: T0 + 2 * HOUR, at: T0 + 2 * HOUR, body: "also second" },
    ]);
  });

  it("a timer that a change of the wall clock brought early makes nothing: the clock is read again when it fires, and the post is made at its time", async () => {
    const b = quietBoard();
    const due = T0 + HOUR;
    b.later({ by: "human", thread: "general", body: "on time", dueMs: due });
    await turn(); // the board's timer is set: an hour from now
    // The clock jumps an hour back. The timer keeps its hour, and fires when the clock says T0.
    vi.setSystemTime(T0 - HOUR);
    await advance(HOUR);
    expect(Date.now()).toBe(T0);
    expect(fires(b)).toEqual([]);
    await advance(HOUR - 1);
    expect(fires(b)).toEqual([]);
    await advance(1);
    expect(fires(b)).toEqual([{ later: 1, slot: due, at: due, body: "on time" }]);
  });

  it("after a suspend, or a step forward of the wall clock, past its time it is made within a minute: the timer is never set further ahead than that", async () => {
    const b = quietBoard();
    const due = T0 + 10 * HOUR;
    b.later({ by: "human", thread: "general", body: "after the night", dueMs: due });
    await turn();
    // The machine sleeps for eleven hours: the wall clock is past the slot, and no timer counted that time.
    vi.setSystemTime(T0 + 11 * HOUR);
    await advance(LATER_CHECK_MS - 1);
    expect(fires(b)).toEqual([]);
    await advance(1);
    expect(fires(b)).toEqual([{ later: 1, slot: due, at: T0 + 11 * HOUR + LATER_CHECK_MS, body: "after the night" }]);
  });

  it("so too when the board's timer was set before it, for a wait's time limit hours away: the timer is set again, short", async () => {
    // w1 works for as long as the test runs, and the lead waits for it, five hours at most.
    let release!: () => void;
    fake.enqueueFor("You are @w1", { text: "still at it", hold: new Promise<void>((r) => (release = r)) });
    fake.enqueueFor("You are @lead", { toolCalls: [{ id: "c1", name: "board_pass", arguments: { await: { members: ["w1"], timeout: 5 * HOUR } } }] }, { text: "waiting" });
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker" });
    b.post({ author: "human", thread: "general", body: "w1: the long task. lead: wait for it.", wake: ["w1", "lead"] });
    // The lead's run is over and w1's is held: from here on nothing on the board schedules it but the timer.
    await until(() => settled(b, "lead") === 1 && typeof b.fold.waits.get("lead")?.deadline === "number", "the lead's wait with its time limit");
    await advance(50);
    // The later post is due after the wait's limit, so the nearest time the timer waits for stays the same.
    const set = Date.now();
    const due = set + 6 * HOUR;
    expect(b.fold.waits.get("lead")!.deadline).toBeLessThan(due);
    b.later({ by: "human", thread: "general", body: "after the night", dueMs: due });
    await turn();
    vi.setSystemTime(set + 7 * HOUR);
    await advance(LATER_CHECK_MS - 1);
    expect(fires(b)).toEqual([]);
    await advance(1);
    expect(fires(b)).toEqual([{ later: 1, slot: due, at: set + 7 * HOUR + LATER_CHECK_MS, body: "after the night" }]);
    release();
  });
});

describe("B. cancel, and an archived board", () => {
  it("one cancelled before its time is never made, and a cancel of a number that is unknown, posted or cancelled says which", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "once", dueMs: T0 + HOUR });
    b.later({ by: "human", thread: "general", body: "every day", dueMs: T0 + HOUR, everyMs: DAY });
    b.cancelLater("human", 2);
    expect(log(b).at(-1)!.event).toEqual({ type: "later_cancelled", later: 2, by: "human" });
    expect(b.laters().map((l) => l.later)).toEqual([1]);

    await advance(HOUR + 3 * DAY);
    expect(fires(b)).toEqual([{ later: 1, slot: T0 + HOUR, at: T0 + HOUR, body: "once" }]);

    const head = b.fold.head;
    expect(refusal(() => b.cancelLater("human", 2))).toBe("EINVALID: later post 2 on b1 was cancelled already");
    expect(refusal(() => b.cancelLater("human", 1))).toBe("EINVALID: later post 1 on b1 is finished: it was posted");
    expect(refusal(() => b.cancelLater("human", 9))).toBe("ENOTFOUND: no later post 9 on b1; daemon later b1 lists the open ones");
    expect(b.fold.head).toBe(head);
  });

  it("an archived board makes none, and takes none; restored, it makes each once, for the latest slot that passed, and goes on with the next slot", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "every hour", dueMs: T0 + HOUR, everyMs: HOUR });
    b.later({ by: "human", thread: "general", body: "once", dueMs: T0 + 90 * MIN });
    b.later({ by: "human", thread: "general", body: "not wanted any more", dueMs: T0 + 2 * HOUR });
    await b.archive("human");
    expect(refusal(() => b.later({ by: "human", thread: "general", body: "x", dueMs: T0 + HOUR }))).toBe("EINVALID: b1 is archived; restore it first");

    // Three slots of the first pass, and the times of the other two.
    await advance(3 * HOUR + 30 * MIN);
    expect(fires(b)).toEqual([]);
    expect(b.laters().map((l) => [l.later, l.due_ms])).toEqual([[1, T0 + HOUR], [2, T0 + 90 * MIN], [3, T0 + 2 * HOUR]]);
    // One can be cancelled while the board is archived, so that the restore does not make it.
    b.cancelLater("human", 3);

    const at = T0 + 3 * HOUR + 30 * MIN;
    b.restore("human");
    await turn();
    expect(fires(b)).toEqual([
      { later: 1, slot: T0 + 3 * HOUR, at, body: "every hour" },
      { later: 2, slot: T0 + 90 * MIN, at, body: "once" },
    ]);
    expect(b.laters().map((l) => [l.later, l.due_ms])).toEqual([[1, T0 + 4 * HOUR]]);
    await advance(30 * MIN);
    expect(fires(b).at(-1)).toEqual({ later: 1, slot: T0 + 4 * HOUR, at: T0 + 4 * HOUR, body: "every hour" });
    expect(fires(b)).toHaveLength(3);
  });
});

describe("C. a later post survives a daemon that was down (AGENTS.md rule 3)", () => {
  it("one due while no daemon ran is made exactly once when a new hub loads the same database, and a start after that makes none", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "check the deploy", wake: ["w1"], dueMs: T0 + HOUR });
    fake.enqueueFor("You are @w1", { text: "it went through" });

    const now = await restart(T0 + 5 * HOUR);
    expect(fires(now)).toEqual([{ later: 1, slot: T0 + HOUR, at: T0 + 5 * HOUR, body: "check the deploy" }]);
    expect(now.laters()).toEqual([]);
    // The post wakes its member as any post in the log does.
    await until(() => settled(now, "w1") === 1 && now.working === 0, "w1's run");
    expect(JSON.stringify(fake.requests[0]!.body.messages)).toContain("check the deploy");

    const again = await restart(T0 + 6 * HOUR);
    await advance(DAY);
    expect(fires(again)).toHaveLength(1);
    expect(fake.requests).toHaveLength(1);
  });

  it("one that repeats and missed three slots is made once, with the latest of them, and is next due one interval after that slot", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "every hour", dueMs: T0 + HOUR, everyMs: HOUR });

    const at = T0 + 3 * HOUR + 20 * MIN;
    const now = await restart(at);
    expect(fires(now)).toEqual([{ later: 1, slot: T0 + 3 * HOUR, at, body: "every hour" }]);
    expect(log(now).filter((e) => e.event.type === "posted" && e.event.author === "human")).toHaveLength(1);
    expect(now.laters().map((l) => l.due_ms)).toEqual([T0 + 4 * HOUR]);

    await advance(40 * MIN - 1);
    expect(fires(now)).toHaveLength(1);
    await advance(1);
    expect(fires(now).slice(1)).toEqual([{ later: 1, slot: T0 + 4 * HOUR, at: T0 + 4 * HOUR, body: "every hour" }]);
  });

  it("a hub closed and opened again right after a post was made does not make that slot's post again", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "every hour", dueMs: T0 + HOUR, everyMs: HOUR });
    b.later({ by: "human", thread: "general", body: "once", dueMs: T0 + HOUR });
    await advance(HOUR);
    const made = [
      { later: 1, slot: T0 + HOUR, at: T0 + HOUR, body: "every hour" },
      { later: 2, slot: T0 + HOUR, at: T0 + HOUR, body: "once" },
    ];
    expect(fires(b)).toEqual(made);

    // The same ms, and a little after it: the slot is marked in the log, so neither start makes it again.
    for (const at of [T0 + HOUR, T0 + HOUR + 5 * MIN]) {
      const now = await restart(at);
      expect(fires(now)).toEqual(made);
      expect(now.laters().map((l) => [l.later, l.due_ms])).toEqual([[1, T0 + 2 * HOUR]]);
    }
  });

  it("a daemon that drains for a restart makes none: the slot is left for the next daemon, which makes it once", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "after the restart", dueMs: T0 + HOUR });
    await hub.drain(0);
    await advance(2 * HOUR);
    expect(fires(b)).toEqual([]);
    const now = await restart(T0 + 2 * HOUR);
    expect(fires(now)).toEqual([{ later: 1, slot: T0 + HOUR, at: T0 + 2 * HOUR, body: "after the restart" }]);
  });

  it("a write that fails half way leaves neither the post nor its mark; the later post stays open and is made a second later", async () => {
    const b = quietBoard();
    const due = T0 + HOUR;
    b.later({ by: "human", thread: "general", body: "written whole or not at all", dueMs: due });
    await turn();
    const head = b.fold.head;
    // The store's own transaction, with a second event that cannot be written: the first, the post, is rolled back with it.
    const write = store.appendBoard.bind(store);
    const failing = vi.spyOn(store, "appendBoard").mockImplementationOnce((board, events) => {
      const poisoned = { ...events[1]!, toJSON: () => { throw new Error("disk full"); } } as BoardEvent;
      return write(board, [events[0]!, poisoned]);
    });

    await advance(HOUR);
    expect(failing).toHaveBeenCalledTimes(1);
    expect(logs).toEqual(["b1: could not post later 1: disk full"]);
    expect([b.fold.head, store.board(b.id)!.head_seq, log(b).length]).toEqual([head, head, head]);
    expect(b.posts()).toEqual([]);
    expect(b.laters().map((l) => l.due_ms)).toEqual([due]);

    await advance(LATER_RETRY_MS - 1);
    expect(fires(b)).toEqual([]);
    await advance(1);
    expect(fires(b)).toEqual([{ later: 1, slot: due, at: due + LATER_RETRY_MS, body: "written whole or not at all" }]);
    expect(failing).toHaveBeenCalledTimes(2);
  });
});

describe("D. a later post that the rules of a post refuse or change when its time comes", () => {
  it("a member it wakes has retired: as a post made now is refused, it is cancelled, and a [later] post in #general tells the human why, in one write", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "w1, run the checks", wake: ["w1"], dueMs: T0 + HOUR, everyMs: DAY });
    await b.retire("w1", "human");
    expect(refusal(() => b.post({ author: "human", thread: "general", body: "w1, run the checks", wake: ["w1"] }))).toBe("EINVALID: @w1 is retired and cannot be woken: spawn a fresh worker for new work");
    const head = b.fold.head;
    notices.length = 0;

    await advance(HOUR);
    const text = "[later] Later post 1 for #general could not be posted and was cancelled: @w1 is retired and cannot be woken: spawn a fresh worker for new work\nTo have it again, set a new one with `daemon post`.";
    expect(log(b).slice(head)).toEqual([
      { board: 1, seq: head + 1, at_ms: T0 + HOUR, event: { type: "later_cancelled", later: 1, by: "system" } },
      { board: 1, seq: head + 2, at_ms: T0 + HOUR, event: { type: "posted", thread: 2, author: "system", kind: "system", body: text, wake: ["human"], refs: ["w1"], reply_to: null, origin: "system" } },
    ]);
    // A system post that wakes the human is one the desktop calls them for.
    expect(notices).toEqual([{ board: 1, title: null, kind: "post", from: "system", text }]);
    expect(b.laters()).toEqual([]);
    expect(refusal(() => b.cancelLater("human", 1))).toBe("EINVALID: later post 1 on b1 was cancelled already");

    await advance(3 * DAY);
    expect(b.fold.head).toBe(head + 2);
    expect(fires(b)).toEqual([]);
  });

  it("its thread was archived: as a post made now does, it opens the thread again, in the write of the post", async () => {
    const b = quietBoard();
    const thread = b.createThread("human", { slug: "deploy", participants: ["w1"] }).id;
    const due = T0 + HOUR;
    b.later({ by: "human", thread: "deploy", body: "is the deploy through?", dueMs: due });
    b.updateThread("human", "deploy", { archived: true });
    expect(b.threads().find((t) => t.slug === "deploy")!.archived).toBe(true);
    const head = b.fold.head;

    await advance(HOUR);
    expect(log(b).slice(head)).toEqual([
      { board: 1, seq: head + 1, at_ms: due, event: { type: "thread_reopened", thread } },
      { board: 1, seq: head + 2, at_ms: due, event: { type: "posted", thread, author: "human", kind: "chat", body: "is the deploy through?", wake: [], refs: [], reply_to: null, origin: "explicit" } },
      { board: 1, seq: head + 3, at_ms: due, event: { type: "later_fired", later: 1, slot_ms: due, post: head + 2 } },
    ]);
    expect(b.threads().find((t) => t.slug === "deploy")!.archived).toBe(false);
  });
});

describe("E. what a later post may be", () => {
  it("is refused as a post made now would be, with an interval under a minute, with a time that is none, and as the 51st open one; numbers count per board and are not given again", () => {
    const b = quietBoard();
    const head = b.fold.head;
    const at = { by: "human", thread: "general", body: "x", dueMs: T0 + HOUR };
    expect(refusal(() => b.later({ ...at, body: "  " }))).toBe("EINVALID: the post body is empty");
    expect(refusal(() => b.later({ ...at, thread: "nope" }))).toBe("ENOTFOUND: no thread nope on b1; threads: #main, #general");
    expect(refusal(() => b.later({ ...at, wake: ["nobody"] }))).toBe("ENOTFOUND: no member @nobody on b1");
    const interval = `EINVALID: a later post repeats at most once a minute: \`every_ms\` is a whole number, ${LATER_EVERY_MIN_MS} or above`;
    expect(LATER_EVERY_MIN_MS).toBe(60_000);
    for (const everyMs of [59_999, 90_000.5, 0, -DAY]) expect(refusal(() => b.later({ ...at, everyMs }))).toBe(interval);
    for (const dueMs of [-1, 1.5, Number.NaN]) expect(refusal(() => b.later({ ...at, dueMs }))).toBe("EINVALID: `due_ms` is a time in ms since the epoch: a whole number, 0 or above");
    expect(b.fold.head).toBe(head);

    // The wake list is settled as a post's is: trimmed, without repeats.
    expect(b.later({ ...at, wake: [" @w1 ", "w1", ""], everyMs: LATER_EVERY_MIN_MS })).toEqual({ later: 1, due_ms: T0 + HOUR });
    expect(log(b).at(-1)!.event).toMatchObject({ type: "later_set", later: 1, wake: ["w1"], every_ms: 60_000 });

    expect(LATER_MAX).toBe(50);
    for (let n = 2; n <= LATER_MAX; n++) expect(b.later(at).later).toBe(n);
    expect(refusal(() => b.later(at))).toBe("EINVALID: b1 has 50 open later posts, the most a board holds; cancel one first (daemon later cancel b1 <n>)");
    b.cancelLater("human", 7);
    expect(b.later(at).later).toBe(51);
    expect(b.laters()).toHaveLength(50);

    const other = hub.create({ cwd: work, lead: false });
    expect(other.later(at)).toEqual({ later: 1, due_ms: T0 + HOUR });
  });

  it("with a time that has passed, is made at once", async () => {
    const b = quietBoard();
    b.later({ by: "human", thread: "general", body: "late already", dueMs: T0 - HOUR });
    await turn();
    expect(fires(b)).toEqual([{ later: 1, slot: T0 - HOUR, at: T0, body: "late already" }]);
  });
});
