/** Phase I: the app's pure helpers (what the diary and panels show). */
import { describe, expect, it } from "vitest";
import type { AttentionItem, BoardLedger, BranchChanges, BranchView, ChangedFile, FileDiff, JobView, LedgerRun, LedgerTotals } from "./api.ts";
import {
  ago,
  alreadyEnded,
  askAbout,
  attentionByBoard,
  attentionLine,
  attentionNote,
  awaitsRemoval,
  baseName,
  branchesTotal,
  branchRows,
  checkLine,
  testedLine,
  wouldConflict,
  budgetLine,
  changesStay,
  changesView,
  clock,
  costOf,
  costRows,
  costTotal,
  count,
  crumbs,
  defaultWake,
  diffStays,
  diffView,
  duration,
  earlier,
  filterFolders,
  jobRow,
  jobRows,
  jobState,
  ledgerDue,
  LOG_LINES,
  logAfterRead,
  logView,
  modelLabel,
  money,
  nowNote,
  oneLine,
  postsWaiting,
  replyWake,
  runningJobs,
  runOpen,
  runRow,
  runRows,
  seenThrough,
  selectClick,
  sizeText,
  share,
  tabLabel,
  TABS,
  tokensOf,
  traceLines,
  windowTitle,
} from "./view.ts";
import { ctrlKSearches, foundNote, foundWhere, highlight, moveChoice, SEARCH_SHOWN, searchText, slashSearches } from "./view.ts";

describe("traceLines", () => {
  it("tells a run's story in plain words", () => {
    expect(traceLines({ type: "run_started", run: 2, trigger: { kind: "notified", seq: 7, from: "lead" } })).toEqual([{ kind: "run", text: "Run 2 started: woken by @lead (post #7)", run: 2 }]);
    expect(traceLines({ type: "run_started", run: 3, trigger: { kind: "resumed", seq: 7, from: "lead" } })[0]!.text).toMatch(/resumed after an interruption/);
    expect(traceLines({ type: "run_settled", run: 2, reason: "done" })[0]).toMatchObject({ kind: "run", text: "Run 2 finished" });
    expect(traceLines({ type: "run_settled", run: 2, reason: "error", error: "boom" })[0]).toMatchObject({ kind: "error", text: "Run 2 error: boom" });
    expect(traceLines({ type: "run_settled", run: 4, reason: "error", error: "You've hit your limit", held_through: 30 })[0]).toMatchObject({ kind: "error", text: "Run 4 stopped at a usage limit; on hold until someone wakes it", full: "You've hit your limit" });
    expect(traceLines({ type: "run_settled", run: 4, reason: "error", error: "limit", held_through: 30, held_until: Date.now() + 3_600_000 })[0]!.text).toMatch(/on hold until about .*\d+.*, or until someone wakes it$/);
    expect(traceLines({ type: "claude_compacted", run: 5, trigger: "auto", tokens_before: 167000 })).toEqual([
      { kind: "note", text: "Claude Code compacted its session (~167000 tokens); its next run is given everything again", run: 5 },
    ]);
  });

  it("shows tool calls by name, results, and keeps the whole text for a click", () => {
    const call = traceLines({
      type: "assistant_message",
      run: 1,
      content: [
        { type: "text", text: "Let me look." },
        { type: "tool_call", id: "c1", code: '$daemon-native {"name":"shell","args":{"command":"ls"}}' },
      ],
    });
    expect(call.map((l) => [l.kind, l.text])).toEqual([
      ["model", "Let me look."],
      ["call", '→ shell {"command":"ls"}'],
    ]);
    const long = "x".repeat(500);
    const result = traceLines({ type: "tool_result", content: [{ type: "text", text: long }], is_error: false, ms: 12 })[0]!;
    expect(result.kind).toBe("result");
    expect(result.text.length).toBeLessThan(170);
    expect(result.full).toBe(long);
    expect(traceLines({ type: "tool_result", content: [{ type: "text", text: "EPERM: no" }], is_error: true, ms: 1 })[0]!.kind).toBe("error");
    expect(traceLines({ type: "context", kind: "wake", text: "New posts" })[0]!.text).toBe("Read the new posts: New posts");
    expect(traceLines({ type: "context", kind: "roster", text: "The members of b1:" })[0]!.text).toBe("Read who is on the board: The members of b1:");
    expect(traceLines({ type: "context", kind: "threads", text: "The threads of b1:" })[0]!.text).toBe("Read the board's threads: The threads of b1:");
    // A job's end is a message of its own: at a run's start, or inside a run.
    const end = "Job j3 has ended: `npm test`, which you started.\nexit 0, 41.2s, cwd /p\nok";
    expect(traceLines({ type: "context", kind: "job_end", text: end })[0]).toEqual({ kind: "context", text: "Told that a job ended: Job j3 has ended: `npm test`, which you started. exit 0, 41.2s, cwd /p ok", full: end });
    expect(traceLines({ type: "inbox", run: 2, text: end })[0]!.text).toMatch(/^A job ended mid-run: Job j3 has ended/);
    expect(traceLines({ type: "inbox", run: 2, text: "New posts on b1" })[0]!.text).toBe("New posts arrived mid-run: New posts on b1");
    const sections = { type: "wake_sections", run: 2, at: "start", bytes: 130, sections: [{ name: "roster", bytes: 30 }, { name: "posts", bytes: 100 }], posts: { bodies: 1, headlines: 3, noted: 0, other_threads: 2 } };
    expect(traceLines(sections)[0]).toEqual({ kind: "note", run: 2, text: "Given at the start: 130 bytes; 1 posts in full, 3 as headlines, 0 only counted", full: "roster: 30 bytes\nposts: 100 bytes" });
  });
});

describe("panels", () => {
  it("sums cost, names models, and picks the default wake", () => {
    expect(costOf([{ type: "assistant_message", usage: { cost_usd_micros: 1500 } }, { type: "compacted", usage: { cost_usd_micros: 500 } }, { type: "tool_result" }])).toBeCloseTo(0.002);
    expect(money(0)).toBe("$0");
    expect(money(0.0052)).toBe("$0.0052");
    expect(money(1.5)).toBe("$1.50");
    expect(modelLabel("claude", "claude/sonnet")).toBe("Claude Code · sonnet");
    expect(modelLabel("daemon", "openrouter/anthropic/claude-haiku-5.5")).toBe("anthropic/claude-haiku-5.5");
    const members = [
      { handle: "lead", permission: "orchestrator", status: { state: "waiting" } },
      { handle: "w1", permission: "worker", status: { state: "waiting" } },
    ];
    expect(defaultWake("main", members)).toEqual(["lead"]);
    expect(defaultWake("general", members)).toEqual([]);
    // An answer to a waiting post also wakes the member that asked, when it is still on the board.
    const all = [...members, { handle: "gone", permission: "worker", status: { state: "retired" } }];
    expect(replyWake("general", all, "lead")).toEqual(["lead"]);
    expect(replyWake("main", all, "lead")).toEqual(["lead"]);
    expect(replyWake("main", all, "w1")).toEqual(["lead", "w1"]);
    expect(replyWake("general", all, "w1")).toEqual(["w1"]);
    expect(replyWake("general", all, "gone")).toEqual([]);
    expect(replyWake("main", all, "system")).toEqual(["lead"]);
    expect(oneLine("a\n\n  b", 10)).toBe("a b");
  });
});

describe("folder picker helpers", () => {
  it("splits a path into breadcrumbs, filters folders, and names a folder", () => {
    expect(crumbs("/home/me/code")).toEqual([
      { name: "/", path: "/" },
      { name: "home", path: "/home" },
      { name: "me", path: "/home/me" },
      { name: "code", path: "/home/me/code" },
    ]);
    expect(crumbs("/")).toEqual([{ name: "/", path: "/" }]);
    const folders = [{ name: "Alpha" }, { name: "beta" }, { name: "alphabet" }];
    expect(filterFolders(folders, "ALP").map((f) => f.name)).toEqual(["Alpha", "alphabet"]);
    expect(filterFolders(folders, "  ")).toHaveLength(3);
    expect(baseName("/home/me/code/")).toBe("code");
  });
});

describe("multi-select", () => {
  it("toggles with Ctrl and adds a range with Shift", () => {
    const order = [5, 4, 3, 2, 1];
    let sel = selectClick(new Set(), order, 4, "toggle", null);
    expect([...sel]).toEqual([4]);
    sel = selectClick(sel, order, 2, "toggle", 4);
    expect([...sel].sort()).toEqual([2, 4]);
    sel = selectClick(sel, order, 4, "toggle", 2);
    expect([...sel]).toEqual([2]);
    expect([...selectClick(new Set([5]), order, 2, "range", 5)].sort()).toEqual([2, 3, 4, 5]);
    expect([...selectClick(new Set(), order, 5, "range", 3)].sort()).toEqual([3, 4, 5]); // upwards too
    expect([...selectClick(new Set(), order, 3, "range", null)]).toEqual([3]); // no anchor: a toggle
  });
});

describe("diary totals", () => {
  it("counts tokens each step, says whether a run is open, and shortens big numbers", () => {
    const events = [
      { type: "run_started", run: 1 },
      { type: "assistant_message", usage: { input: 2, output: 49, cache_read: 102157, cache_write: 6920, reasoning: 0, cost_usd_micros: 0 } },
      { type: "assistant_message", usage: { input: 10, output: 5, reasoning: 3 } },
    ];
    expect(tokensOf(events)).toEqual({ read: 109089, written: 57 });
    expect(runOpen(events)).toBe(true);
    expect(runOpen([...events, { type: "run_settled", run: 1 }])).toBe(false);
    expect([count(950), count(1234), count(56_789), count(4_100_000)]).toEqual(["950", "1.2k", "57k", "4.1M"]);
  });
});

describe("nowNote", () => {
  it("keeps the member's latest words and the call it is making now", () => {
    const shell = (cmd: string) => ({ type: "tool_call", id: "c", code: `$daemon-native {"name":"shell","args":{"command":"${cmd}"}}` });
    let n = nowNote(null, [{ type: "run_started", run: 1, trigger: { kind: "notified", seq: 1, from: "lead" } }]);
    expect(n).toEqual({ said: null, doing: null, busy: true });
    n = nowNote(n, [{ type: "assistant_message", content: [{ type: "text", text: "Setup is done. Next I'm running the tests." }, shell("npm test")] }]);
    expect(n).toEqual({ said: "Setup is done. Next I'm running the tests.", doing: '→ shell {"command":"npm test"}', busy: true });
    // A reply with only a call keeps the words; new words clear the old call.
    n = nowNote(n, [{ type: "tool_result", content: [] }, { type: "assistant_message", content: [shell("ls")] }]);
    expect(n).toMatchObject({ said: "Setup is done. Next I'm running the tests.", doing: '→ shell {"command":"ls"}' });
    n = nowNote(n, [{ type: "assistant_message", content: [{ type: "text", text: "All green." }] }, { type: "run_settled", run: 1, reason: "done" }]);
    expect(n).toEqual({ said: "All green.", doing: null, busy: false });
    expect(nowNote(null, [])).toBeNull();
  });
});

describe("what waits for the human", () => {
  const MIN = 60_000;
  const HOUR = 60 * MIN;
  const now = new Date(2026, 11, 25, 12, 0).getTime();
  const post = (over: Partial<AttentionItem> = {}): AttentionItem => ({ board: 3, title: "Shop", kind: "post", from: "lead", thread: "main", seq: 12, at_ms: now - 5 * MIN, text: "Done.\n\nAll  three bugs are fixed.", resumes_ms: null, ...over });
  const hold = (over: Partial<AttentionItem> = {}): AttentionItem => ({ board: 3, title: "Shop", kind: "hold", from: "w1", thread: null, seq: 30, at_ms: now - 3 * HOUR, text: "You've hit your limit", resumes_ms: null, ...over });

  it("says how long ago in the largest unit that fits", () => {
    expect([0, MIN - 1, MIN, 59 * MIN, HOUR, 48 * HOUR - 1, 48 * HOUR, 9 * 24 * HOUR].map(ago)).toEqual(["just now", "just now", "1 min ago", "59 min ago", "1 h ago", "47 h ago", "2 d ago", "9 d ago"]);
  });

  it("words a post: its board, who wrote it and where, how long ago, the start of its text on one line", () => {
    expect(attentionLine(post(), now)).toEqual({ board: "Shop", what: "@lead in #main", ago: "5 min ago", text: "Done. All three bugs are fixed." });
    // A board with no title, or an empty one, goes by its id.
    expect(attentionLine(post({ title: null }), now).board).toBe("b3");
    expect(attentionLine(post({ title: "  " }), now).board).toBe("b3");
    expect(attentionLine(post({ thread: "t4", from: "system" }), now).what).toBe("@system in #t4");
    expect(attentionLine(post({ thread: null }), now).what).toBe("@lead in #?");
    expect(attentionLine(post({ text: "x".repeat(300) }), now).text).toBe(`${"x".repeat(119)}…`);
    // A post dated after this machine's clock is not "-1 min ago".
    expect(attentionLine(post({ at_ms: now + 5 * MIN }), now).ago).toBe("just now");
  });

  it("words a hold: who is on hold and, when it is known, when the member goes on by itself", () => {
    expect(attentionLine(hold(), now)).toEqual({ board: "Shop", what: "@w1 is on hold at a usage limit", ago: "3 h ago", text: "You've hit your limit" });
    // The time is worded by clock(), which follows the machine's locale: the time alone today, with the date further off.
    const soon = now + 2 * HOUR;
    const later = now + 3 * 24 * HOUR;
    expect(attentionLine(hold({ resumes_ms: soon }), now).what).toBe(`@w1 is on hold at a usage limit, goes on by itself at ${clock(soon, now)}`);
    expect(attentionLine(hold({ resumes_ms: later }), now).what).toBe(`@w1 is on hold at a usage limit, goes on by itself at ${clock(later, now)}`);
    expect(clock(later, now)).not.toBe(clock(later, later));
    // A provider that said nothing of the limit: no text line.
    expect(attentionLine(hold({ text: "" }), now).text).toBe("");
  });

  it("counts what waits on each board, for the mark on its row", () => {
    const items = [hold(), post({ seq: 12 }), post({ board: 5, title: null, seq: 4 }), post({ seq: 20 })];
    expect([...attentionByBoard(items)]).toEqual([[3, 3], [5, 1]]);
    expect([...attentionByBoard([])]).toEqual([]);
    expect([attentionNote(1), attentionNote(3)]).toEqual(["1 thing waits for you", "3 things wait for you"]);
  });

  it("Seen all marks each board through its last listed post, and never by a hold", () => {
    // The hold's seq (30) is past every post of its board: marking through it would hide posts not listed.
    const items = [hold(), post({ seq: 20 }), post({ board: 5, title: null, seq: 4 }), post({ seq: 12 }), post({ board: 5, title: null, seq: 9 })];
    expect(seenThrough(items)).toEqual([{ board: 3, through: 20 }, { board: 5, through: 9 }]);
    expect(seenThrough([hold()])).toEqual([]);
    expect(seenThrough([])).toEqual([]);
    // How many posts it marks: with more than one, "Seen all" asks first; with none, it is not offered.
    expect([postsWaiting(items), postsWaiting([hold(), post()]), postsWaiting([hold()]), postsWaiting([])]).toEqual([4, 1, 0, 0]);
  });

  it("puts the count in the window title while something waits", () => {
    expect(windowTitle(0, "Daemon")).toBe("Daemon");
    expect(windowTitle(1, "Daemon")).toBe("(1) daemon");
    expect(windowTitle(12, "Daemon")).toBe("(12) daemon");
  });
});

// What the daemon returns, as small as a test needs it.
const totals = (over: Partial<LedgerTotals> = {}): LedgerTotals => ({ runs: 0, calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: 0, duration_ms: 0, ...over });
const sum = (over: Partial<LedgerTotals & { errors: number; interrupted: number; held: number }> = {}): BoardLedger["total"] => ({ ...totals(), errors: 0, interrupted: 0, held: 0, ...over });
const run = (over: Partial<LedgerRun> = {}): LedgerRun => ({ handle: "lead", run: 1, started_ms: 0, duration_ms: 1000, cost_usd_micros: 0, outcome: "done", error: null, ...over });
const ledger = (over: Partial<BoardLedger> = {}): BoardLedger => ({ board: 3, runs: [], members: [], total: sum(), ...over });
const end = (over: Partial<NonNullable<JobView["end"]>> = {}): NonNullable<JobView["end"]> => ({ ended: "exited", exit_code: 0, signal: null, stopped_by: null, reason: null, ms: 1200, ...over });
const job = (over: Partial<JobView> = {}): JobView => ({ id: 1, owner: "lead", command: "npm test", state: "ended", started_ms: 1000, end: end(), ...over });

describe("the right column's tabs", () => {
  it("labels the tabs, and the Jobs tab with the number of running jobs", () => {
    expect(TABS.map((t) => tabLabel(t, 0))).toEqual(["Members", "Cost", "Jobs", "Branches"]);
    expect(TABS.map((t) => tabLabel(t, 2))).toEqual(["Members", "Cost", "Jobs 2", "Branches"]);
  });

  it("words a time span in short words, rounded down", () => {
    const spans = [0, 449, 9_999, 10_000, 59_999, 60_000, 245_000, 3_599_999, 3_600_000, 4_325_000, 86_399_999, 86_400_000, 183_600_000];
    expect(spans.map(duration)).toEqual(["0.0s", "0.4s", "9.9s", "10s", "59s", "1m 0s", "4m 5s", "59m 59s", "1h 0m", "1h 12m", "23h 59m", "1d 0h", "2d 3h"]);
    expect(duration(-5)).toBe("0.0s");
  });

  it("gives a part of a whole in whole percent, for a bar", () => {
    expect([share(0, 200), share(1, 3), share(199, 200), share(200, 200), share(250, 200), share(5, 0), share(-1, 10)]).toEqual([0, 33, 99, 100, 100, 0, 0]);
  });

  it("names what a cut list left out", () => {
    expect([earlier(0, "run"), earlier(1, "run"), earlier(3, "job"), earlier(1200, "job")]).toEqual([null, "1 earlier run", "3 earlier jobs", "1.2k earlier jobs"]);
  });
});

describe("cost tab", () => {
  it("words the board's total, and the runs that did not end well only when there are any", () => {
    expect(costTotal(ledger({ total: sum({ runs: 12, calls: 240, cost_usd_micros: 1_840_000, duration_ms: 3_840_000 }) }))).toEqual({ cost: "$1.84", line: "12 runs · 240 model calls · 1h 4m in runs", odd: null });
    expect(costTotal(ledger({ total: sum({ runs: 1, calls: 1, cost_usd_micros: 5200, duration_ms: 4200 }) }))).toEqual({ cost: "$0.0052", line: "1 run · 1 model call · 4.2s in runs", odd: null });
    expect(costTotal(ledger({ total: sum({ runs: 5, errors: 2, interrupted: 1, held: 1 }) }))).toEqual({ cost: "$0", line: "5 runs · 0 model calls · 0.0s in runs", odd: "2 failed · 1 interrupted · 1 held" });
    expect(costTotal(ledger({ total: sum({ runs: 3, interrupted: 3 }) })).odd).toBe("3 interrupted");
    // Runs whose cost Claude Code never said: named, since the total leaves them out.
    expect(costTotal(ledger({ total: { ...sum({ runs: 3, interrupted: 2 }), cost_unreported: 2 } })).odd).toBe("2 interrupted · 2 with cost not reported");
    expect(costTotal(ledger({ total: { ...sum({ runs: 3 }), cost_unreported: 0 } })).odd).toBeNull();
  });

  it("words a budget: its share for the bar, what is spent, and that no new run starts when it is spent", () => {
    expect(budgetLine({ id: 3 })).toBeNull(); // a daemon from before budgets
    expect(budgetLine({ id: 3, budget: null })).toBeNull();
    expect(budgetLine({ id: 3, budget: { limit_usd_micros: 5_000_000, spent_usd_micros: 1_200_000, held: false } })).toEqual({
      share: 24,
      spent: "$1.20 of the $5.00 budget spent",
      note: "No new run starts once it is spent.",
      held: false,
    });
    expect(budgetLine({ id: 3, budget: { limit_usd_micros: 5_000_000, spent_usd_micros: 5_020_000, held: true } })).toEqual({
      share: 100,
      spent: "$5.02 of the $5.00 budget spent",
      note: "It is spent, so no new run starts. Raise it with: daemon board budget b3 <usd>",
      held: true,
    });
  });

  it("gives one row a member: its model, counts, tokens read together and apart, cost, time and share", () => {
    const l = ledger({
      members: [
        { handle: "lead", driver: "claude", model: "claude/sonnet", ...totals({ runs: 4, calls: 96, input: 1_234, cache_read: 1_150_000, cache_write: 56_789, output: 34_100, cost_usd_micros: 1_200_000, duration_ms: 2_462_000 }) },
        { handle: "w1", driver: "daemon", model: "openrouter/anthropic/claude-haiku-5.5", ...totals({ runs: 1, calls: 3, input: 900, output: 57, cost_usd_micros: 640_000, duration_ms: 12_300 }) },
        { handle: "w2", driver: "daemon", model: null, ...totals({ runs: 1 }) },
      ],
      total: sum({ cost_usd_micros: 1_840_000 }),
    });
    expect(costRows(l)).toEqual([
      { handle: "lead", model: "Claude Code · sonnet", runs: "4", calls: "96", read: "1.2M", readParts: "input 1,234 · cache read 1,150,000 · cache write 56,789", written: "34k", cost: "$1.20", time: "41m 2s", share: 65, shareText: "65% of the board's cost" },
      { handle: "w1", model: "anthropic/claude-haiku-5.5", runs: "1", calls: "3", read: "900", readParts: "input 900 · cache read 0 · cache write 0", written: "57", cost: "$0.64", time: "12s", share: 34, shareText: "34% of the board's cost" },
      { handle: "w2", model: "no model call yet", runs: "1", calls: "0", read: "0", readParts: "input 0 · cache read 0 · cache write 0", written: "0", cost: "$0", time: "0.0s", share: 0, shareText: "0% of the board's cost" },
    ]);
    expect(costRows(ledger())).toEqual([]);
  });

  it("words a run: how it ended and in which tone, its cost and time, and a running one timed up to the read", () => {
    const now = 1_800_000_000_000;
    expect(runRow(run({ handle: "w1", run: 4, started_ms: now - 600_000, duration_ms: 125_000, cost_usd_micros: 310_000 }), now)).toEqual({
      handle: "w1",
      run: 4,
      outcome: "done",
      tone: "plain",
      error: null,
      cost: "$0.31",
      time: "2m 5s",
      started: clock(now - 600_000, now),
    });
    expect(runRow(run({ outcome: "running", duration_ms: null, started_ms: now - 42_000 }), now)).toMatchObject({ outcome: "running", tone: "live", time: "42s" });
    expect(runRow(run({ outcome: "running", duration_ms: null, started_ms: now + 300 }), now).time).toBe("0.0s"); // read before the run's own clock
    expect(runRow(run({ outcome: "error", error: "boom" }), now)).toMatchObject({ outcome: "error", tone: "bad", error: "boom" });
    expect(runRow(run({ outcome: "held", error: "You've hit your limit" }), now)).toMatchObject({ outcome: "held", tone: "warn", error: "You've hit your limit" });
    expect(["interrupted", "aborted"].map((outcome) => runRow(run({ outcome }), now).tone)).toEqual(["warn", "warn"]);
  });

  it("lists the runs newest first, at most 50, and counts the earlier ones", () => {
    const first = (n: number): LedgerRun[] => Array.from({ length: n }, (_, i) => run({ run: i + 1 }));
    expect(runRows(ledger({ runs: first(3) }), 0).rows.map((r) => r.run)).toEqual([3, 2, 1]);
    expect(runRows(ledger({ runs: first(3) }), 0).earlier).toBe(0);
    expect(runRows(ledger({ runs: first(50) }), 0).earlier).toBe(0);
    const cut = runRows(ledger({ runs: first(53) }), 0);
    expect(cut.rows).toHaveLength(50);
    expect([cut.rows[0]!.run, cut.rows[49]!.run, cut.earlier]).toEqual([53, 4, 3]);
    expect(runRows(ledger(), 0)).toEqual({ rows: [], earlier: 0 });
  });

  it("is read again while a member works or the ledger shown has a run still going", () => {
    const ended = ledger({ runs: [run()] });
    const going = ledger({ runs: [run(), run({ run: 2, outcome: "running", duration_ms: null })] });
    expect([ledgerDue(null, false), ledgerDue(ended, false), ledgerDue(going, false), ledgerDue(ended, true), ledgerDue(null, true)]).toEqual([false, false, true, true, true]);
  });
});

describe("jobs tab", () => {
  const now = 100_000;
  const running = (id: number): JobView => job({ id, state: "running", end: null });

  it("words a job's state: running and for how long, or how it ended and how long it took", () => {
    expect(jobState(job({ state: "running", started_ms: now - 75_000, end: null }), now)).toEqual({ text: "running 1m 15s", tone: "live" });
    expect(jobState(job({ state: "running", started_ms: now + 500, end: null }), now)).toEqual({ text: "running 0.0s", tone: "live" });
    expect(jobState(job({ end: end({ exit_code: 0, ms: 1200 }) }), now)).toEqual({ text: "exited 0 after 1.2s", tone: "plain" });
    expect(jobState(job({ end: end({ exit_code: 2, ms: 61_000 }) }), now)).toEqual({ text: "exited 2 after 1m 1s", tone: "bad" });
    expect(jobState(job({ end: end({ exit_code: null, ms: null }) }), now)).toEqual({ text: "exited ?", tone: "warn" });
    expect(jobState(job({ end: end({ ended: "signalled", exit_code: null, signal: "SIGKILL", ms: 3000 }) }), now)).toEqual({ text: "killed by SIGKILL after 3.0s", tone: "bad" });
    expect(jobState(job({ end: end({ ended: "signalled", exit_code: null }) }), now)).toEqual({ text: "killed by a signal after 1.2s", tone: "bad" });
    expect(jobState(job({ end: end({ ended: "stopped", exit_code: null, stopped_by: "human", reason: "too slow", ms: 65_000 }) }), now)).toEqual({ text: "stopped by @human after 1m 5s", tone: "warn" });
    expect(jobState(job({ end: end({ ended: "stopped", exit_code: null }) }), now)).toEqual({ text: "stopped by @? after 1.2s", tone: "warn" });
    expect(jobState(job({ end: end({ ended: "timed_out", exit_code: null, ms: 600_000 }) }), now)).toEqual({ text: "stopped at its time limit after 10m 0s", tone: "warn" });
    expect(jobState(job({ end: end({ ended: "lost", exit_code: null, ms: null }) }), now)).toEqual({ text: "ended while the daemon was not running", tone: "warn" });
  });

  it("gives a job's row: the command on one line and whole, whether it runs, and why it was stopped", () => {
    expect(jobRow(job({ id: 7, owner: "w1", command: "npm test\n  --watch", state: "running", started_ms: now - 12_000, end: null }), now)).toEqual({
      id: 7,
      owner: "w1",
      command: "npm test --watch",
      full: "npm test\n  --watch",
      running: true,
      state: "running 12s",
      tone: "live",
      why: null,
    });
    const long = `sh -c '${"x".repeat(200)}'\necho done`;
    expect(jobRow(job({ command: long, end: end({ ended: "stopped", exit_code: null, stopped_by: "lead", reason: "wrong folder" }) }), now)).toEqual({
      id: 1,
      owner: "lead",
      command: `sh -c '${"x".repeat(112)}…`,
      full: long,
      running: false,
      state: "stopped by @lead after 1.2s",
      tone: "warn",
      why: "wrong folder",
    });
  });

  it("lists running jobs first, then ended ones, each newest first, at most 50, and counts the rest", () => {
    // As job.list gives them: oldest first.
    const jobs = [job({ id: 1 }), running(2), job({ id: 3 }), running(4), job({ id: 5 })];
    expect(jobRows(jobs, now).rows.map((r) => r.id)).toEqual([4, 2, 5, 3, 1]);
    expect(jobRows(jobs, now).earlier).toBe(0);
    expect(runningJobs(jobs)).toBe(2);
    const cut = jobRows([...Array.from({ length: 60 }, (_, i) => job({ id: i + 1 })), running(61)], now);
    expect(cut.rows).toHaveLength(50);
    expect([cut.rows[0]!.id, cut.rows[1]!.id, cut.rows[49]!.id, cut.earlier]).toEqual([61, 60, 12, 11]);
    expect(jobRows([], now)).toEqual({ rows: [], earlier: 0 });
    expect(runningJobs([])).toBe(0);
  });

  it("shows the end of a log, and says when output was left out, there is none yet, or the log is gone", () => {
    const log = "/state/jobs/b3/j1.log";
    const hover = "Its log file: /state/jobs/b3/j1.log";
    expect(logView({ job: 1, text: "a\nb\n", cut: false, log }, false)).toEqual({ text: "a\nb", note: null, hover });
    expect(logView({ job: 1, text: "b\nc", cut: true, log }, true)).toEqual({ text: "b\nc", note: "Earlier output is left out.", hover });
    expect(logView({ job: 1, text: "", cut: false, log }, true)).toEqual({ text: "", note: "No output yet.", hover });
    expect(logView({ job: 1, text: "", cut: false, log }, false)).toEqual({ text: "", note: "No output, or the log file is gone.", hover });
    const gone = "The daemon removes a job's log at the job's end once every member that started or joined the job was given the whole output.";
    expect(logView({ job: 1, text: "", cut: false, log: null }, false)).toEqual({ text: "", note: "The log is gone.", hover: gone });
    // Text with no file: what the app read while the job ran.
    expect(logView({ job: 1, text: "a\nb\n", cut: true, log: null }, false)).toEqual({ text: "a\nb", note: "The log is gone. This is what it held when it was last read.", hover: gone });
    // A log of one empty line is text, not "no output".
    expect(logView({ job: 1, text: "\n", cut: false, log }, false)).toEqual({ text: "", note: null, hover });
    expect(LOG_LINES).toBe(200);
  });

  it("keeps what was read of a log when the job's end has taken the log away", () => {
    const log = "/state/jobs/b3/j1.log";
    const shown = { job: 1, text: "line 1\nline 2\n", cut: false, log };
    const removed = { job: 1, text: "", cut: false, log: null };
    // The daemon removed the log at the job's end: the text stays, without the path of a file that is not there.
    expect(logAfterRead(shown, removed)).toEqual({ job: 1, text: "line 1\nline 2\n", cut: false, log: null });
    expect(logView(logAfterRead(shown, removed), false).text).toBe("line 1\nline 2");
    // And stays at every later read.
    expect(logAfterRead(logAfterRead(shown, removed), removed)).toEqual({ job: 1, text: "line 1\nline 2\n", cut: false, log: null });
    // Nothing was read before, or nothing was in it: the log is gone, and that is all.
    expect(logAfterRead(null, removed)).toBe(removed);
    expect(logAfterRead({ job: 1, text: "", cut: false, log }, removed)).toBe(removed);
    // Any answer with a file replaces what was shown, a shorter or an empty one too.
    const more = { job: 1, text: "line 2\nline 3\n", cut: true, log };
    const empty = { job: 1, text: "", cut: false, log };
    expect([logAfterRead(shown, more), logAfterRead(shown, empty), logAfterRead(null, more)]).toEqual([more, empty, more]);
  });

  it("says that a job to stop had ended before", () => {
    expect(alreadyEnded(job({ id: 9, end: end({ exit_code: 1, ms: 400 }) }), now)).toBe("j9 had already ended: exited 1 after 0.4s");
  });
});

describe("search", () => {
  const hits = (line: string, text: string): string[] => highlight(line, text).filter((p) => p.hit).map((p) => p.text);

  it("asks for what was typed without the blanks around it", () => {
    expect([searchText("  rate limit \n"), searchText("x"), searchText("   "), searchText("")]).toEqual(["rate limit", "x", "", ""]);
  });

  it("marks each match in a line, whatever its letter case, and keeps the rest", () => {
    expect(highlight("Done on the branch `rate-limit`: the Rate is 60.", "rate")).toEqual([
      { text: "Done on the branch `", hit: false },
      { text: "rate", hit: true },
      { text: "-limit`: the ", hit: false },
      { text: "Rate", hit: true },
      { text: " is 60.", hit: false },
    ]);
    // The parts are the line, whole and in order.
    for (const [line, text] of [["Done on the branch", "o"], ["…ÄÖ ärger…", "ä"], ["a.b a+b", "a.b"]] as const) {
      expect(highlight(line, text).map((p) => p.text).join("")).toBe(line);
    }
    expect(highlight("rate", "rate")).toEqual([{ text: "rate", hit: true }]);
    expect(highlight("ratelimit rate", "RATE")).toEqual([{ text: "rate", hit: true }, { text: "limit ", hit: false }, { text: "rate", hit: true }]);
  });

  it("matches as the daemon does: literal text, a letter in both its cases, also outside ASCII", () => {
    // The characters a pattern would read are text here.
    expect(hits("is a.b or axb? cost: $5 (list) [x] a+b a\\b 50% a-b {n} a|b ^ a/b", "a.b")).toEqual(["a.b"]);
    for (const text of ["$5", "(list)", "[x]", "a+b", "a\\b", "50%", "a-b", "{n}", "a|b", "^", "b?", "a/b"]) {
      expect(hits("is a.b or axb? cost: $5 (list) [x] a+b a\\b 50% a-b {n} a|b ^ a/b", text), text).toEqual([text]);
    }
    expect(hits("Ärger mit ÄRGER und ärger", "ärger")).toEqual(["Ärger", "ÄRGER", "ärger"]);
    expect(hits("Привет, привет", "ПРИВЕТ")).toEqual(["Привет", "привет"]);
    // A character whose other case is two characters is matched as it is: ß is not SS.
    expect(hits("Straße STRASSE", "straße")).toEqual(["Straße"]);
    expect(hits("an emoji 🙂 here 🙂", "🙂")).toEqual(["🙂", "🙂"]);
  });

  it("takes a run of blanks in the query for any run in the line, and marks nothing for an empty query", () => {
    expect(hits("the rate limit and the rate  limit", "rate   limit")).toEqual(["rate limit", "rate  limit"]);
    expect(hits("the rate limit", "  rate limit  ")).toEqual(["rate limit"]);
    expect(highlight("the rate limit", "   ")).toEqual([{ text: "the rate limit", hit: false }]);
    expect(highlight("the rate limit", "")).toEqual([{ text: "the rate limit", hit: false }]);
    expect(highlight("", "rate")).toEqual([]);
    // A snippet that does not hold the text (the daemon cut it elsewhere) is shown unmarked.
    expect(highlight("…something else…", "rate")).toEqual([{ text: "…something else…", hit: false }]);
  });

  it("says where a found post is and how many were found", () => {
    const now = new Date(2026, 11, 25, 15, 0).getTime();
    const at = new Date(2026, 11, 25, 12, 58).getTime();
    expect(foundWhere({ thread_slug: "main", author: "lead", at_ms: at }, now)).toBe(`#main · @lead · ${clock(at, now)}`);
    expect(foundWhere({ thread_slug: "auth", author: "human", at_ms: at }, now)).toMatch(/^#auth · @human · /);
    expect([foundNote(0, 0), foundNote(1, 1), foundNote(7, 7), foundNote(30, 31), foundNote(30, 214)]).toEqual([
      "No post has this text.",
      "1 post",
      "7 posts",
      "The newest 30 of 31 posts",
      "The newest 30 of 214 posts",
    ]);
    expect(SEARCH_SHOWN).toBe(30);
  });

  it("moves the choice with the arrow keys, from the field and no further than the ends", () => {
    expect(moveChoice(null, 3, "ArrowDown")).toBe(0);
    expect(moveChoice(null, 3, "ArrowUp")).toBe(2);
    expect(moveChoice(0, 3, "ArrowDown")).toBe(1);
    expect(moveChoice(2, 3, "ArrowDown")).toBe(2);
    expect(moveChoice(0, 3, "ArrowUp")).toBe(0);
    expect(moveChoice(1, 3, "ArrowUp")).toBe(0);
    expect(moveChoice(null, 0, "ArrowDown")).toBeNull();
    expect(moveChoice(2, 0, "ArrowUp")).toBeNull();
    // A list that got shorter under the choice: it is brought back inside.
    expect(moveChoice(9, 3, "ArrowDown")).toBe(2);
  });

  it("takes / for the search box only when the human is not typing and no dialog is open", () => {
    expect(slashSearches({ tagName: "BODY" }, false)).toBe(true);
    expect(slashSearches({ tagName: "button" }, false)).toBe(true);
    expect(slashSearches(null, false)).toBe(true);
    for (const tagName of ["INPUT", "textarea", "SELECT"]) expect(slashSearches({ tagName }, false), tagName).toBe(false);
    expect(slashSearches({ tagName: "DIV", isContentEditable: true }, false)).toBe(false);
    expect(slashSearches({ tagName: "BODY" }, true)).toBe(false);
  });

  it("takes Ctrl+K and Cmd+K for the search box, by the key's place too, and not over a dialog", () => {
    const press = (over: Partial<{ key: string; code: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }>) => ({ key: "k", code: "KeyK", ctrlKey: false, metaKey: false, altKey: false, ...over });
    expect(ctrlKSearches(press({ ctrlKey: true }), false)).toBe(true);
    expect(ctrlKSearches(press({ metaKey: true, key: "K" }), false)).toBe(true);
    // A Russian layout: the K key types "л".
    expect(ctrlKSearches(press({ ctrlKey: true, key: "л" }), false)).toBe(true);
    // A layout that has K on another key, and an event without a code.
    expect(ctrlKSearches(press({ ctrlKey: true, code: "KeyT" }), false)).toBe(true);
    expect(ctrlKSearches({ key: "k", ctrlKey: true, metaKey: false, altKey: false }, false)).toBe(true);
    expect(ctrlKSearches(press({}), false)).toBe(false);
    expect(ctrlKSearches(press({ ctrlKey: true, altKey: true }), false)).toBe(false);
    expect(ctrlKSearches(press({ ctrlKey: true, key: "j", code: "KeyJ" }), false)).toBe(false);
    expect(ctrlKSearches(press({ ctrlKey: true }), true)).toBe(false);
  });
});

describe("the Branches tab", () => {
  const branch = (over: Partial<BranchView> = {}): BranchView => ({ handle: "w1", retired: false, repo: "/home/u/shop", branch: "daemon/b1-w1", target: "main", path: "/wt/b1/w1", ahead: 0, uncommitted: 0, bytes: 1, merge: null, ...over });

  it("words a size as the CLI does: whole megabytes rounded up, gigabytes with one decimal", () => {
    expect([0, 1, 1_000_000, 1_000_001, 999_999_999, 1_000_000_000, 2_540_000_000].map(sizeText)).toEqual(["0 MB", "1 MB", "1 MB", "2 MB", "1000 MB", "1.0 GB", "2.5 GB"]);
  });

  it("words what a branch holds: commits to merge, files to commit, its size or that its worktree is gone", () => {
    const [row] = branchRows([branch({ ahead: 1, uncommitted: 2, bytes: 3_400_000, merge: "git -C /home/u/shop merge daemon/b1-w1" })]);
    expect(row).toEqual({
      handle: "w1",
      retired: false,
      branch: "daemon/b1-w1",
      repo: "shop",
      repoPath: "/home/u/shop",
      commits: "1 commit not in main",
      uncommitted: "2 files not committed",
      disk: "4 MB",
      tone: "warn",
      path: "/wt/b1/w1",
      merge: "git -C /home/u/shop merge daemon/b1-w1",
      check: null, // as from a daemon that does not give the field
      conflicts: [],
      tested: null,
      target: "main",
      mergesCleanly: false,
      note: null,
      changes: true,
    });
    expect(branchRows([branch({ target: "HEAD" })])[0]).toMatchObject({ commits: "nothing to merge into HEAD", uncommitted: null, tone: "plain", note: null });
    expect(branchRows([branch({ path: null, bytes: null })])[0]).toMatchObject({ disk: "worktree gone", path: null });
    expect(branchRows([branch({ bytes: null })])[0]!.disk).toBeNull();
    expect(branchRows([branch({ uncommitted: 1 })])[0]).toMatchObject({ commits: "nothing to merge into main", uncommitted: "1 file not committed", tone: "warn" });
  });

  it("says what becomes of a retired member's branch only when it is merged and clean", () => {
    const note = "Merged and clean: the daemon removes it when its member's retire is done, or at its next start.";
    expect([branch({ retired: true }), branch({ retired: true, ahead: 1 }), branch({ retired: true, uncommitted: 1 }), branch(), branch({ retired: true, path: null, bytes: null })].map(awaitsRemoval)).toEqual([true, false, false, false, true]);
    // The two that hold work come first.
    const rows = branchRows([branch({ handle: "a", retired: true }), branch({ handle: "b", retired: true, ahead: 2 }), branch({ handle: "c", retired: true, uncommitted: 1 }), branch({ handle: "d" })]);
    expect(rows.map((r) => [r.handle, r.note])).toEqual([["b", null], ["c", null], ["a", note], ["d", null]]);
  });

  it("offers the changes of a branch that holds work, and keeps an open list only while it does", () => {
    const branches = [branch({ handle: "a", ahead: 1 }), branch({ handle: "b", uncommitted: 1 }), branch({ handle: "c" })];
    expect(branchRows(branches).map((r) => [r.handle, r.changes])).toEqual([["a", true], ["b", true], ["c", false]]);
    expect(["a", "b", "c", "gone"].map((h) => changesStay(h, branches))).toEqual([true, true, false, false]);
  });

  it("words what a branch changed: the totals, each file's state, lines and mark, and what was cut", () => {
    const file: ChangedFile = { path: "a.ts", state: "changed", added: 3, removed: 1, committed: true, uncommitted: false };
    const changes: BranchChanges = { handle: "w1", branch: "daemon/b1-w1", elsewhere: null, target: "main", commits: [{ sha: "0123456789", subject: "Add a cart", at_ms: 0 }], commits_more: 0, files: [file], files_more: 0 };
    expect(changesView({ ...changes, elsewhere: "feature" }).elsewhere).toBe("The worktree is on feature, not on daemon/b1-w1: this is what the worktree holds, and merging daemon/b1-w1 does not bring it.");
    expect(changesView(changes)).toEqual({
      total: "1 commit · 1 file",
      uncommitted: null,
      elsewhere: null,
      commits: [{ sha: "0123456", subject: "Add a cart" }],
      moreCommits: null,
      files: [{ letter: "M", tone: "plain", file: "a.ts", path: "a.ts", lines: "+3 −1", uncommitted: false, conflict: null, hover: "changed, committed: a.ts" }],
      moreFiles: null,
    });
    const rows = changesView({
      ...changes,
      files: [
        { ...file, state: "added", added: null, removed: null, committed: false, uncommitted: true },
        { ...file, state: "added", added: null, removed: 0, committed: false, uncommitted: true },
        { ...file, state: "deleted", added: 0, removed: 9 },
        { ...file, state: "renamed", from: "b.ts", uncommitted: true },
      ],
    });
    expect([rows.total, rows.uncommitted]).toEqual(["1 commit · 4 files", "3 not committed"]);
    expect(rows.files.map((f) => [f.letter, f.tone, f.path, f.lines, f.uncommitted, f.hover])).toEqual([
      ["A", "live", "a.ts", "binary", true, "added, not committed: a.ts"],
      ["A", "live", "a.ts", "not counted", true, "added, not committed: a.ts"],
      ["D", "bad", "a.ts", "+0 −9", false, "deleted, committed: a.ts"],
      ["R", "plain", "b.ts → a.ts", "+3 −1", true, "renamed, committed, with more changes not committed: b.ts → a.ts"],
    ]);
    const cut = changesView({ ...changes, commits_more: 1, files: [{ ...file, uncommitted: true }], files_more: 12 });
    expect([cut.total, cut.uncommitted, cut.moreCommits, cut.moreFiles]).toEqual(["2 commits · 13 files", "1 of those listed not committed", "and 1 more commit", "and 12 more files"]);
    expect(changesView({ ...changes, commits: [], files: [] }).total).toBe("Nothing differs from main.");
  });

  it("words what the last check said of a branch, and does not colour a result the branch has left behind", () => {
    const c = { command: "npm test", at_ms: 1, passed: true, ended: "exited", exit_code: 0, ms: 2040, tail: "", uncommitted: 0, stale: false };
    expect([undefined, null].map(testedLine)).toEqual([null, null]);
    expect(testedLine(c)).toEqual({ text: "check passed · 2.0 s", tone: "live", hover: "npm test" });
    expect(testedLine({ ...c, passed: false, exit_code: 2, tail: "boom\n" })).toEqual({ text: "check failed (exit 2) · 2.0 s", tone: "bad", hover: "npm test\n\nboom\n" });
    expect(testedLine({ ...c, passed: false, ended: "timed_out", exit_code: null })?.text).toBe("check failed (timed out) · 2.0 s");
    expect(testedLine({ ...c, passed: false, ended: "not_run", exit_code: null })?.text).toBe("check not run · 2.0 s");
    expect(testedLine({ ...c, uncommitted: 2 })).toMatchObject({ text: "check passed · 2.0 s · with 2 files not committed, which a merge would not have", tone: "warn" });
    expect(testedLine({ ...c, stale: true })).toMatchObject({ text: "check passed · 2.0 s · the branch has changed since", tone: "plain" });
  });

  it("words what a merge would do, with the files that would conflict or the reason in the hover text", () => {
    expect([undefined, null].map(checkLine)).toEqual([null, null]);
    expect(checkLine({ state: "clean" })).toEqual({ text: "merges cleanly", tone: "live", hover: null });
    expect(checkLine({ state: "unknown", reason: "no luck" })).toEqual({ text: "merge not checked", tone: "plain", hover: "no luck" });
    expect(checkLine({ state: "conflicts", files: ["a.ts"], files_more: 0 })).toEqual({ text: "would conflict in 1 file", tone: "warn", hover: "a.ts" });
    expect(checkLine({ state: "conflicts", files: ["a.ts", "b.ts"], files_more: 3 })).toEqual({ text: "would conflict in 5 files", tone: "warn", hover: "a.ts\nb.ts\nand 3 more" });
    expect(checkLine({ state: "conflicts", files: [], files_more: 0 })).toEqual({ text: "would conflict", tone: "warn", hover: "git names no file" });
    const rows = branchRows([branch({ handle: "a", ahead: 1, merge_check: { state: "conflicts", files: ["a.ts"], files_more: 2 } }), branch({ handle: "b", ahead: 1, merge_check: { state: "clean" } })]);
    expect(rows.map((r) => [r.check?.text, r.conflicts])).toEqual([["would conflict in 3 files", ["a.ts"]], ["merges cleanly", []]]);
  });

  it("marks the listed files that would conflict, by either name of a renamed one, but none of a worktree that left its branch", () => {
    const names = [{ path: "a.ts" }, { path: "new.ts", from: "old.ts" }, { path: "c.ts" }];
    const marked = (conflicts: string[], elsewhere: string | null = null): boolean[] => names.map((f) => wouldConflict(f, elsewhere, conflicts));
    expect(marked(["a.ts", "old.ts"])).toEqual([true, true, false]);
    expect(marked(["new.ts", "other.ts"])).toEqual([false, true, false]);
    expect(marked([])).toEqual([false, false, false]);
    expect(marked(["a.ts"], "feature")).toEqual([false, false, false]);
    const file: ChangedFile = { path: "a.ts", state: "changed", added: 3, removed: 1, committed: true, uncommitted: false };
    const changes: BranchChanges = { handle: "w1", branch: "b", elsewhere: null, target: "dev", commits: [], commits_more: 0, files: [file, { ...file, path: "c.ts" }], files_more: 0 };
    expect(changesView(changes, ["a.ts"]).files.map((f) => f.conflict)).toEqual(["would conflict when merged into dev", null]);
  });

  it("words a file's diff: each hunk's header, its lines with their signs, and a note", () => {
    const d: FileDiff = { handle: "w1", branch: "daemon/b1-w1", elsewhere: null, target: "main", path: "a.ts", state: "changed", binary: false, hunks: [], cut: false };
    const hunks: FileDiff["hunks"] = [
      { header: "@@ -1,2 +1,2 @@ f()", lines: [{ kind: "context", text: "" }, { kind: "removed", text: "-- a" }, { kind: "added", text: "\tb" }] },
      { header: "@@ -9 +9 @@", lines: [{ kind: "note", text: "No newline at end of file" }] },
    ];
    expect(diffView({ ...d, hunks })).toEqual({
      rows: [
        { kind: "header", text: "@@ -1,2 +1,2 @@ f()" },
        { kind: "context", text: " " },
        { kind: "removed", text: "--- a" },
        { kind: "added", text: "+\tb" },
        { kind: "header", text: "@@ -9 +9 @@" },
        { kind: "note", text: "\\ No newline at end of file" },
      ],
      note: null,
    });
    expect(diffView({ ...d, hunks, cut: true })).toMatchObject({ rows: { length: 6 }, note: "the diff is longer than is shown" });
    expect(diffView({ ...d, cut: true })).toEqual({ rows: [], note: "the diff is longer than is shown" });
    expect(diffView({ ...d, binary: true })).toEqual({ rows: [], note: "binary file" });
    expect(diffView(d)).toEqual({ rows: [], note: "no lines to show" });
  });

  it("keeps an open diff while its file is in the list", () => {
    const file: ChangedFile = { path: "new.ts", from: "old.ts", state: "renamed", added: 0, removed: 0, committed: true, uncommitted: false };
    const changes: BranchChanges = { handle: "w1", branch: "b", elsewhere: null, target: "main", commits: [], commits_more: 0, files: [file], files_more: 0 };
    expect(["new.ts", "old.ts", "gone.ts"].map((p) => diffStays(p, changes))).toEqual([true, false, false]);
  });

  it("starts a question about a file after what the composer holds, on a line of its own", () => {
    const line = "About `src/a b.ts` on your branch: ";
    expect(askAbout("", "src/a b.ts")).toBe(line);
    expect(askAbout("Hello", "src/a b.ts")).toBe(`Hello\n${line}`);
    expect(askAbout("Hello\n", "src/a b.ts")).toBe(`Hello\n${line}`);
  });

  it("puts the branches that hold work first, each group in the order the daemon gave", () => {
    const rows = branchRows([branch({ handle: "a" }), branch({ handle: "b", ahead: 1 }), branch({ handle: "c" }), branch({ handle: "d", uncommitted: 4 })]);
    expect(rows.map((r) => r.handle)).toEqual(["b", "d", "a", "c"]);
  });

  it("sums them up in one line, with the size of the worktrees that were measured", () => {
    expect(branchesTotal([branch({ bytes: 4_000_000 })])).toBe("1 branch · nothing to merge or commit · 4 MB on disk");
    expect(branchesTotal([branch({ ahead: 1, bytes: 600_000_000 }), branch({ uncommitted: 1, bytes: 700_000_000 }), branch({ path: null, bytes: null })])).toBe("3 branches · 2 with work to merge or commit · 1.3 GB on disk");
    expect(branchesTotal([branch({ path: null, bytes: null })])).toBe("1 branch · nothing to merge or commit");
  });
});
