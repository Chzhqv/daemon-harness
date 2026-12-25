/** Phase I: the app's pure helpers (what the diary and panels show). */
import { describe, expect, it } from "vitest";
import { baseName, clock, costOf, count, crumbs, ctrlKSearches, defaultWake, filterFolders, foundNote, foundWhere, highlight, modelLabel, money, moveChoice, nowNote, oneLine, runOpen, SEARCH_SHOWN, searchText, selectClick, slashSearches, tokensOf, traceLines } from "./view.ts";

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
