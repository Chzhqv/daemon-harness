/** Phase I: the app's pure helpers (what the diary and panels show). */
import { describe, expect, it } from "vitest";
import type { AttentionItem } from "./api.ts";
import { ago, attentionByBoard, attentionLine, attentionNote, baseName, clock, costOf, count, crumbs, defaultWake, filterFolders, modelLabel, money, nowNote, oneLine, postsWaiting, replyWake, runOpen, seenThrough, selectClick, tokensOf, traceLines, windowTitle } from "./view.ts";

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
