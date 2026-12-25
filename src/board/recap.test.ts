/**
 * The recap as a pure function, on board events and traces written by hand: every count, the window's
 * edges, a run that started before the window and ended in it, each state, the order of the boards and
 * the cut of a quoted post. Then the store's read of the window's rows on a made-up large board: it
 * gives the same recap as the whole traces, and what each read costs is measured and printed.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { BoardEnvelope, BoardEvent, BoardRecap, JobEnd, Permission, TraceEnvelope, TraceEvent } from "../proto/board.js";
import type { Usage } from "../proto/events.js";
import { RECAP_POST_CHARS, boardRecap, recapBoards, traceSince, type RecapFacts, type RecapInput } from "./recap.js";
import { BoardStore } from "./store.js";

const SINCE = 1_000_000;
const NOW = 2_000_000;
/** Nobody works, nothing is to come, and runs have happened. */
const QUIET: RecapFacts = { working: 0, held: 0, due: 0, overBudget: 0, ran: true };

function log(events: [number, BoardEvent][]): BoardEnvelope[] {
  return events.map(([at_ms, event], i) => ({ board: 1, seq: i + 1, at_ms, event }));
}
function trace(handle: string, events: [number, TraceEvent][]): TraceEnvelope[] {
  return events.map(([at_ms, event], i) => ({ board: 1, handle, seq: i + 1, at_ms, event }));
}

const created = (title: string | null = null): BoardEvent => ({ type: "created", cwd: "/w", project_root: "/w", title });
const member = (handle: string, permission: Permission): BoardEvent => ({ type: "member_added", handle, permission, cwd: "/w", options: {} });
const post = (author: string, thread: number, body: string, wake: string[] = []): BoardEvent => ({
  type: "posted",
  thread,
  author,
  kind: author === "system" ? "system" : "chat",
  body,
  wake,
  refs: [],
  origin: author === "system" ? "system" : "explicit",
});
const ended = (job: number, how: JobEnd, exit_code: number | null): BoardEvent => ({
  type: "job_ended",
  job,
  owner: "w1",
  command: "npm test",
  cwd: "/w",
  ended: how,
  exit_code,
  signal: null,
  stopped_by: null,
  reason: null,
  ms: 10,
  tail: "",
  log: null,
  delivered_to: [],
  owed: [],
  remained: [],
});

const usage = (input: number, cache_write: number, cache_read: number, output: number, cost: number): Usage => ({ input, output, cache_read, cache_write, reasoning: 0, cost_usd_micros: cost });
const started = (run: number): TraceEvent => ({ type: "run_started", run, from_board_seq: 0, to_board_seq: 1, trigger: { kind: "notified", seq: 1, from: "human" } });
const said = (run: number, u: Usage): TraceEvent => ({ type: "assistant_message", run, model: "fake/fake-model", content: [], usage: u, stop: "end_turn" });
const settled = (run: number, reason: "done" | "error" | "interrupted", error?: string): TraceEvent => ({ type: "run_settled", run, reason, ...(error !== undefined ? { error } : {}), cursor: 1 });

function recapOf(input: Partial<RecapInput> & Pick<RecapInput, "events">): BoardRecap | null {
  return boardRecap({ board: 1, members: [], facts: QUIET, since: SINCE, now: NOW, ...input });
}

describe("the recap of one board", () => {
  it("counts each fact of the window: posts by whom, runs and their ends, calls, tokens, cost, jobs, members, threads, the last post and the alerts", () => {
    const budget = "[budget] This board's runs have cost $2.00 (list price) of its budget of $2.00. No new run starts; unread posts are kept.\nTo go on, raise it with `daemon board budget b1 <usd>`.";
    const events = log([
      [100, created("night shift")],
      [110, member("lead", "orchestrator")],
      [120, member("claude", "client")],
      [130, member("w0", "worker")],
      [140, post("human", 1, "start", ["lead"])],
      [SINCE - 1, post("lead", 1, "one millisecond before the window")],
      [SINCE, post("human", 1, "exactly at the window's start", ["lead"])], // seq 7
      [SINCE + 10, post("claude", 2, "from my own session")],
      [SINCE + 20, member("w1", "worker")],
      [SINCE + 30, member("claude-2", "client")], // a client is "you": not a member added
      [SINCE + 40, { type: "thread_created", thread: 3, slug: "auth", created_by: "lead", participants: ["lead", "w1"] }],
      [SINCE + 50, post("w1", 3, "the token check is in")],
      [SINCE + 60, ended(1, "exited", 0)],
      [SINCE + 61, ended(2, "exited", 2)],
      [SINCE + 62, ended(3, "timed_out", null)],
      [SINCE + 63, ended(4, "stopped", null)],
      [SINCE + 70, post("system", 2, "[health] @w1 run 2 failed: boom", ["lead"])], // seq 17
      [SINCE + 80, { type: "member_retired", handle: "w1", by: "lead", reason: "done" }],
      [SINCE + 81, post("system", 2, "retired @w1 · by @lead")], // the daemon's, and no alert
      [SINCE + 82, { type: "member_retired", handle: "claude", by: "human", reason: "done" }],
      [SINCE + 90, post("lead", 1, "The token check is in and tested.\n\nNothing else is open.", ["human"])], // seq 21
      [SINCE + 95, post("system", 1, budget, ["human"])], // seq 22
    ]);
    const lead = trace("lead", [
      [SINCE - 500, started(1)],
      [SINCE - 400, said(1, usage(100, 0, 0, 50, 1000))], // a call before the window
      [SINCE, said(1, usage(10, 2, 5, 7, 300))], // and one exactly at its start
      [SINCE + 100, settled(1, "done")],
      [SINCE + 200, started(2)],
      [SINCE + 210, said(2, usage(20, 0, 0, 4, 50))],
      [SINCE + 300, settled(2, "error", "boom")],
      [SINCE + 400, started(3)],
      [SINCE + 410, said(3, usage(1, 0, 0, 1, 5))], // still running
    ]);
    const w1 = trace("w1", [
      [SINCE + 50, started(1)],
      [SINCE + 55, said(1, usage(30, 0, 0, 3, 20))],
      [SINCE + 60, { type: "run_settled", run: 1, reason: "error", error: "usage limit", held_through: 12 }],
      [SINCE + 600, started(2)],
      [SINCE + 700, settled(2, "interrupted")],
    ]);
    // Wholly before the window, its end one millisecond before: nothing of it is counted.
    const w0 = trace("w0", [
      [200, started(1)],
      [210, said(1, usage(500, 0, 0, 500, 9000))],
      [SINCE - 1, settled(1, "done")],
    ]);
    const members = [
      { handle: "lead", driver: "daemon", trace: lead },
      { handle: "w1", driver: "daemon", trace: w1 },
      { handle: "w0", driver: "daemon", trace: w0 },
    ];
    const expected: BoardRecap = {
      board: 1,
      title: "night shift",
      state: "working",
      last_ms: SINCE + 700,
      posts: { you: 2, members: 2, system: 3 },
      runs: { started: 4, done: 1, error: 1, interrupted: 1, held: 1 },
      calls: 4,
      tokens_in: 17 + 20 + 1 + 30,
      tokens_out: 7 + 4 + 1 + 3,
      cost_usd_micros: 300 + 50 + 5 + 20,
      jobs: { ended: 4, failed: 1, timed_out: 1 },
      members: { added: 1, retired: 1 },
      threads: 1,
      last_post: { seq: 21, thread: 1, slug: "main", author: "lead", at_ms: SINCE + 90, text: "The token check is in and tested. Nothing else is open." },
      alerts: [
        { seq: 17, thread: 2, slug: "general", author: "system", at_ms: SINCE + 70, text: "[health] @w1 run 2 failed: boom" },
        { seq: 22, thread: 1, slug: "main", author: "system", at_ms: SINCE + 95, text: budget.replace("\n", " ") },
      ],
    };
    expect(recapOf({ events, members, facts: { ...QUIET, working: 1 } })).toEqual(expected);
    // The same from traces already cut to the window, as the store gives them.
    const cut = members.map((m) => ({ ...m, trace: traceSince(m.trace, SINCE) }));
    expect(cut.map((m) => m.trace.map((t) => t.seq))).toEqual([[1, 3, 4, 5, 6, 7, 8, 9], [1, 2, 3, 4, 5], []]);
    expect(recapOf({ events, members: cut, facts: { ...QUIET, working: 1 } })).toEqual(expected);
  });

  it("takes an event exactly at the window's start, and not one a millisecond before", () => {
    const before = log([[100, created()], [110, member("lead", "orchestrator")], [SINCE - 1, post("lead", 1, "too early")]]);
    expect(recapOf({ events: before })).toBeNull();
    const at = recapOf({ events: [...before, { board: 1, seq: 4, at_ms: SINCE, event: post("lead", 1, "just in time") }] });
    expect(at).toMatchObject({ last_ms: SINCE, posts: { you: 0, members: 1, system: 0 }, last_post: { seq: 4, text: "just in time" } });

    // A trace row alone puts the board in the window: a run can cost money and write nothing on the board.
    const run = (callAt: number): TraceEnvelope[] => trace("lead", [[SINCE - 20, started(1)], [callAt, said(1, usage(10, 0, 0, 5, 40))]]);
    expect(recapOf({ events: before, members: [{ handle: "lead", driver: "daemon", trace: run(SINCE - 1) }] })).toBeNull();
    expect(recapOf({ events: before, members: [{ handle: "lead", driver: "daemon", trace: run(SINCE) }] })).toMatchObject({
      last_ms: SINCE,
      posts: { you: 0, members: 0, system: 0 },
      runs: { started: 0, done: 0, error: 0, interrupted: 0, held: 0 },
      calls: 1,
      tokens_in: 10,
      tokens_out: 5,
      cost_usd_micros: 40,
      last_post: null,
    });
  });

  it("counts a run that started before the window and ended in it by its end, with only the calls it made in the window", () => {
    const events = log([[100, created()], [110, member("lead", "orchestrator")]]);
    const lead = trace("lead", [
      [SINCE - 2, started(1)],
      [SINCE - 1, said(1, usage(100, 0, 0, 50, 1000))],
      [SINCE, said(1, usage(10, 0, 0, 5, 30))],
      [SINCE + 1, settled(1, "done")],
      [SINCE + 2, started(2)], // started in the window, not ended
    ]);
    const r = recapOf({ events, members: [{ handle: "lead", driver: "daemon", trace: lead }] });
    expect(r?.runs).toEqual({ started: 1, done: 1, error: 0, interrupted: 0, held: 0 });
    expect([r?.calls, r?.tokens_in, r?.tokens_out, r?.cost_usd_micros]).toEqual([1, 10, 5, 30]);
    // A window that holds the whole run counts its start and both calls.
    const wide = recapOf({ events, members: [{ handle: "lead", driver: "daemon", trace: lead }], since: SINCE - 2 });
    expect(wide?.runs).toEqual({ started: 2, done: 1, error: 0, interrupted: 0, held: 0 });
    expect([wide?.calls, wide?.tokens_in, wide?.cost_usd_micros]).toEqual([2, 110, 1030]);
  });

  it("gives the board's state now: archived, working, waits for you, on hold, finished, idle", () => {
    const base: [number, BoardEvent][] = [
      [100, created()],
      [110, member("lead", "orchestrator")],
      [120, member("claude", "client")],
      [130, { type: "thread_created", thread: 3, slug: "auth", created_by: "lead", participants: ["lead"] }],
      [SINCE, post("human", 3, "is the token check in?", ["lead"])],
    ];
    const asks: [number, BoardEvent] = [SINCE + 10, post("lead", 3, "yes; shall I merge it?", ["human"])];
    const state = (events: [number, BoardEvent][], facts: Partial<RecapFacts> = {}): string | undefined => recapOf({ events: log(events), facts: { ...QUIET, ...facts } })?.state;

    expect(state(base)).toBe("finished");
    expect(state(base, { ran: false })).toBe("idle");
    expect(state(base, { due: 1 })).toBe("working"); // a run is still to come
    expect(state(base, { held: 1, due: 1 })).toBe("on hold"); // held until a time: its run is still to come
    expect(state(base, { working: 1, held: 1 })).toBe("working");

    // A post that woke the human, newer than the human's last post in its thread.
    expect(state([...base, asks])).toBe("waits for you");
    expect(state([...base, asks], { held: 1, due: 1 })).toBe("waits for you");
    expect(state([...base, asks], { working: 1 })).toBe("working");
    // An answer in another thread leaves it waiting; one in its thread, by the human or a client, does not.
    expect(state([...base, asks, [SINCE + 20, post("human", 1, "hello")]])).toBe("waits for you");
    expect(state([...base, asks, [SINCE + 20, post("human", 3, "merge it")]])).toBe("finished");
    expect(state([...base, asks, [SINCE + 20, post("claude", 3, "merge it")]])).toBe("finished");
    // A post of the lead that wakes nobody is no question.
    expect(state([...base, [SINCE + 10, post("lead", 3, "it is in")]])).toBe("finished");

    expect(state([...base, asks, [SINCE + 30, { type: "archived", by: "human" }]])).toBe("archived");
    expect(state([...base, asks, [SINCE + 30, { type: "archived", by: "human" }], [SINCE + 40, { type: "restored", by: "human" }]])).toBe("waits for you");
  });

  it("does not call a board finished while a job runs or its budget holds a run back", () => {
    const base: [number, BoardEvent][] = [
      [100, created()],
      [110, member("lead", "orchestrator")],
      [SINCE, post("human", 1, "run the long tests", ["lead"])],
    ];
    const state = (events: [number, BoardEvent][], facts: Partial<RecapFacts> = {}): string | undefined => recapOf({ events: log(events), facts: { ...QUIET, ...facts } })?.state;
    const spawned: [number, BoardEvent] = [SINCE + 10, { type: "job_spawned", job: 1, owner: "lead", command: "npm test", cwd: "/w", pid: 4242, start: "1", log: "/w/job-1.log", foreground: false, timeout_ms: null }];
    expect(state(base)).toBe("finished");
    // The lead's run has ended and its job still runs: the job's end wakes the lead.
    expect(state([...base, spawned])).toBe("working");
    expect(state([...base, spawned, [SINCE + 20, { ...ended(1, "exited", 0), owner: "lead" }]])).toBe("finished");
    // What waits for the human, and a hold, are said before it, as before a run that is due.
    expect(state([...base, spawned, [SINCE + 20, post("lead", 1, "shall I go on?", ["human"])]])).toBe("waits for you");
    expect(state([...base, spawned], { held: 1 })).toBe("on hold");

    // At a spent budget no run is due, yet a member has a post to read: the board holds it back.
    expect(state(base, { overBudget: 1 })).toBe("on hold");
    expect(state(base, { overBudget: 1, working: 1 })).toBe("working");
  });

  it("takes a budget set again as the answer to the [budget] post", () => {
    const base: [number, BoardEvent][] = [
      [100, created()],
      [110, member("lead", "orchestrator")],
      [SINCE, post("human", 1, "go on", ["lead"])],
      [SINCE + 10, { type: "budget_reached", limit_usd_micros: 1_000_000, spent_usd_micros: 1_200_000 }],
      [SINCE + 11, post("system", 1, "[budget] This board's runs have cost $1.20 (list price) of its budget of $1.00. No new run starts; unread posts are kept.", ["human"])],
    ];
    const state = (events: [number, BoardEvent][], facts: Partial<RecapFacts> = {}): string | undefined => recapOf({ events: log(events), facts: { ...QUIET, ...facts } })?.state;
    const raised: [number, BoardEvent] = [SINCE + 20, { type: "budget_set", usd_micros: 5_000_000, by: "human" }];
    expect(state(base, { overBudget: 1 })).toBe("waits for you");
    // The human answers it with `daemon board budget`, not with a post.
    expect(state([...base, raised])).toBe("finished");
    expect(state([...base, raised], { due: 1 })).toBe("working");
    // A question a member asked meanwhile still waits, and so does the daemon's other alert.
    expect(state([...base, [SINCE + 15, post("lead", 1, "which one?", ["human"])], raised])).toBe("waits for you");
    expect(state([...base, [SINCE + 15, post("system", 1, "[health] @lead's run failed", ["human"])], raised])).toBe("waits for you");
    // Spent again: the new post waits, and with it the old one.
    const again: [number, BoardEvent][] = [
      [SINCE + 30, { type: "budget_reached", limit_usd_micros: 5_000_000, spent_usd_micros: 5_100_000 }],
      [SINCE + 31, post("system", 1, "[budget] This board's runs have cost $5.10 (list price) of its budget of $5.00.", ["human"])],
    ];
    expect(state([...base, raised, ...again])).toBe("waits for you");
    // A post of the human in the thread answers it too, as it answers any other.
    expect(state([...base, [SINCE + 20, post("human", 1, "stop here then")]], { overBudget: 0 })).toBe("finished");
    expect(state([...base, [SINCE + 20, post("human", 1, "one more thing", ["lead"])]], { overBudget: 1 })).toBe("on hold");
  });

  it("quotes a post as one line of at most 200 characters", () => {
    const quoted = (body: string): string | undefined => recapOf({ events: log([[100, created()], [110, member("lead", "orchestrator")], [SINCE, post("lead", 1, body)]]) })?.last_post?.text;
    expect(RECAP_POST_CHARS).toBe(200);
    expect(quoted("  a\n\n  b\tc  ")).toBe("a b c");
    expect(quoted("x".repeat(200))).toBe("x".repeat(200));
    expect(quoted("x".repeat(201))).toBe(`${"x".repeat(199)}…`);
    expect(quoted(`${"x".repeat(150)}\n${"y".repeat(150)}`)).toBe(`${"x".repeat(150)} ${"y".repeat(48)}…`);
    // A character of two code units is kept whole or left out, never cut in half.
    const emoji = quoted(`${"x".repeat(198)}😀yy`);
    expect(emoji).toBe(`${"x".repeat(198)}😀…`);
    expect([...emoji!]).toHaveLength(200);
    // An alert is cut the same way.
    const alert = recapOf({ events: log([[100, created()], [SINCE, post("system", 1, `[health] ${"e".repeat(300)}`, ["human"])]]) })?.alerts[0]?.text;
    expect(alert).toBe(`[health] ${"e".repeat(190)}…`);
  });
});

describe("the recap of every board", () => {
  it("puts the board that was last active first, leaves out a board with nothing in the window, and sums runs, calls and cost", () => {
    const board = (id: number, last_ms: number, runs: number, calls: number, cost: number): BoardRecap => ({
      ...recapOf({ events: log([[SINCE, created()]]) })!,
      board: id,
      last_ms,
      runs: { started: runs, done: runs, error: 0, interrupted: 0, held: 0 },
      calls,
      cost_usd_micros: cost,
    });
    const r = recapBoards([board(1, SINCE + 5, 1, 2, 100), null, board(3, SINCE + 9, 2, 5, 250), board(4, SINCE + 5, 0, 0, 0), board(5, SINCE + 7, 4, 9, 1)], SINCE, NOW);
    expect(r.boards.map((b) => b.board)).toEqual([3, 5, 1, 4]); // the same time: the lower id first
    expect(r).toMatchObject({ since_ms: SINCE, now_ms: NOW, total: { runs: 7, calls: 16, cost_usd_micros: 351 } });
    expect(recapBoards([null, null], SINCE, NOW)).toEqual({ since_ms: SINCE, now_ms: NOW, boards: [], total: { runs: 0, calls: 0, cost_usd_micros: 0 } });
  });
});

describe("the window's rows of a long trace", () => {
  it("are all the store reads and parses, and give the same recap as the whole traces", async () => {
    const root = await mkdtemp("/tmp/daemon-recap-store-");
    let clock = 0;
    // NORMAL: 30,000 rows are written one transaction each, and nothing here is about a power loss.
    const store = BoardStore.open(join(root, "daemon.db"), { synchronous: "NORMAL", now: () => clock });
    try {
      const board = store.createBoard({ cwd: "/w", project_root: "/w", title: "a long one" }).board;
      const handles = ["lead", "w1", "w2"];
      store.appendBoard(board, handles.map((handle) => member(handle, handle === "lead" ? "orchestrator" : "worker")));
      const text = (n: number): string => "the quick brown fox jumps over the lazy dog. ".repeat(Math.ceil(n / 45)).slice(0, n);
      /** One run of 20 rows, a millisecond apart from `at`: its start, its context, eight tool calls with their results, a last message and its end. */
      const run = (handle: string, n: number, at: number): void => {
        clock = at;
        const write = (event: TraceEvent): void => {
          store.appendTrace(board, handle, event);
          clock += 1;
        };
        write(started(n));
        write({ type: "context", kind: "wake", text: text(1500) });
        for (let i = 0; i < 8; i++) {
          const id = `c${n}-${i}`;
          write({ type: "assistant_message", run: n, model: "fake/fake-model", content: [{ type: "tool_call", id, code: `$daemon-native ${JSON.stringify({ name: "shell", args: { command: `rg -n ${id} src` } })}` }], usage: usage(1000, 0, 0, 40, 100), stop: "tool_use" });
          write({ type: "tool_result", call_id: id, cell: 0, content: [{ type: "text", text: text(1000) }], is_error: false, ms: 5 });
        }
        write({ type: "assistant_message", run: n, model: "fake/fake-model", content: [{ type: "text", text: text(400) }], usage: usage(1000, 0, 0, 40, 100), stop: "end_turn" });
        write(settled(n, "done"));
      };
      // 1,500 runs long before the window: 30,000 rows.
      const since = 100 * 24 * 3_600_000;
      const now = since + 12 * 3_600_000;
      const old: [string, number][] = [["lead", 800], ["w1", 499], ["w2", 201]];
      for (const [handle, runs] of old) for (let n = 1; n <= runs; n++) run(handle, n, n * 60_000);
      // In the window: a run of w1 that started 5 ms before it, a whole run of the lead, a post; nothing of w2.
      run("w1", 500, since - 5);
      run("lead", 801, since + 60_000);
      clock = since + 61_000;
      store.appendBoard(board, [post("lead", 1, "done for the night", ["human"])]);

      const events = store.boardEnvelopes(board);
      const facts = QUIET;
      const t0 = performance.now();
      const whole = handles.map((handle) => ({ handle, driver: "daemon", trace: store.traceEnvelopes(board, handle) }));
      const fromWhole = boardRecap({ board, events, members: whole, facts, since, now });
      const wholeMs = performance.now() - t0;
      // The best of three, for the line the test prints.
      let windowMs = Infinity;
      let cut: typeof whole = [];
      let fromWindow: BoardRecap | null = null;
      for (let i = 0; i < 3; i++) {
        const t1 = performance.now();
        cut = handles.map((handle) => ({ handle, driver: "daemon", trace: store.traceSince(board, handle, since) }));
        fromWindow = boardRecap({ board, events, members: cut, facts, since, now });
        windowMs = Math.min(windowMs, performance.now() - t1);
      }
      // A board with nothing in the window: every row's time is looked at, and none is parsed.
      const t2 = performance.now();
      const none = handles.map((handle) => store.traceSince(board, handle, now + 1));
      const noneMs = performance.now() - t2;

      expect(whole.map((m) => m.trace.length)).toEqual([16_020, 10_000, 4_020]);
      // w1: the open run's start and the 15 rows from the window's start on; the lead: its run; w2: nothing.
      expect(cut.map((m) => m.trace.length)).toEqual([20, 16, 0]);
      expect(cut.map((m) => m.trace)).toEqual(whole.map((m) => traceSince(m.trace, since)));
      expect(none).toEqual([[], [], []]);
      expect(fromWindow).toEqual(fromWhole);
      // The lead's run made its nine calls in the window; w1's made two before it and seven in it.
      expect(fromWindow).toMatchObject({
        state: "waits for you",
        last_ms: since + 61_000,
        posts: { you: 0, members: 1, system: 0 },
        runs: { started: 1, done: 2, error: 0, interrupted: 0, held: 0 },
        calls: 9 + 7,
        tokens_in: 16_000,
        tokens_out: 640,
        cost_usd_micros: 1_600,
      });
      // Printed, not asserted: a time on a loaded machine proves nothing about the code.
      console.log(
        `recap of a board with 30,040 trace rows: ${wholeMs.toFixed(0)} ms from the whole traces, ${windowMs.toFixed(1)} ms from the window's 36 rows; ${noneMs.toFixed(1)} ms to find that none of them is in a later window`,
      );
    } finally {
      store.close();
      await rm(root, { recursive: true, force: true });
    }
  }, 120_000);
});
