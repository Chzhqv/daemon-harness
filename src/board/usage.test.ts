/** The usage report: a pure reading of traces, counted as the ledger counts. */
import { describe, expect, it } from "vitest";
import type { TraceEnvelope, TraceEvent } from "../proto/board.js";
import type { Usage } from "../proto/events.js";
import { renderUsage, sinceDays } from "../cli/board.js";
import { boardLedger } from "./ledger.js";
import { localDay, usageReport, type UsageMember } from "./usage.js";

const usage = (input: number, cache_write: number, cache_read: number, output: number, cost = 0): Usage => ({ input, output, cache_read, cache_write, reasoning: 0, cost_usd_micros: cost });
const started = (run: number, from = "human", kind: "notified" | "resumed" = "notified"): TraceEvent => ({ type: "run_started", run, from_board_seq: 0, to_board_seq: 1, trigger: { kind, seq: 1, from } });
const said = (run: number, u: Usage, model = "claude/haiku"): TraceEvent => ({ type: "assistant_message", run, model, content: [], usage: u, stop: "end_turn" });
const settled = (run: number): TraceEvent => ({ type: "run_settled", run, reason: "done", cursor: 1 });

function member(board: number, handle: string, driver: string | null, events: [number, TraceEvent][], title: string | null = null): UsageMember {
  const trace: TraceEnvelope[] = events.map(([at_ms, event], i) => ({ board, handle, seq: i + 1, at_ms, event }));
  return { board, title, handle, driver, trace };
}

/** Noon of a day in December 2026, local time, plus minutes. */
const at = (day: number, minutes = 0): number => new Date(2026, 11, day, 12, minutes).getTime();
const MIN = 60_000;

describe("the usage report", () => {
  it("sums the calls by driver, model, board and local day, the costliest first", () => {
    const u = usageReport([
      member(1, "lead", "claude", [
        [at(24), started(1)],
        [at(24, 1), said(1, usage(2, 100, 1000, 5, 400), "claude/opus")],
        [at(24, 2), said(1, usage(1, 10, 1100, 7, 300), "claude/opus")],
        [at(24, 3), settled(1)],
        [at(25), started(2)],
        [at(25, 1), said(2, usage(4, 0, 1200, 3, 50), "claude/sonnet")],
      ], "Shop"),
      member(1, "w1", "daemon", [[at(25), started(1)], [at(25, 1), said(1, usage(30, 0, 0, 9, 20), "or/haiku")]], "Shop"),
      member(2, "lead", "claude", [[at(25), started(1)], [at(25, 1), said(1, usage(5, 0, 50, 1, 900), "claude/opus")]]),
      member(3, "idle", "claude", []),
    ]);
    expect(u.since_ms).toBeNull();
    expect(u.boards).toBe(2);
    expect(u.total).toEqual({ runs: 4, calls: 5, input: 42, cache_write: 110, cache_read: 3350, output: 25, cost_usd_micros: 1670 });
    expect(u.by_driver.map((r) => [r.driver, r.runs, r.calls, r.cost_usd_micros])).toEqual([["claude", 3, 4, 1650], ["daemon", 1, 1, 20]]);
    expect(u.by_model.map((r) => [r.model, r.runs, r.calls, r.cost_usd_micros])).toEqual([["claude/opus", 2, 3, 1600], ["claude/sonnet", 1, 1, 50], ["or/haiku", 1, 1, 20]]);
    expect(u.by_board.map((r) => [r.board, r.title, r.runs, r.cost_usd_micros])).toEqual([[2, null, 1, 900], [1, "Shop", 3, 770]]);
    expect(u.by_day.map((r) => [r.day, r.runs, r.calls, r.cost_usd_micros])).toEqual([["2026-12-24", 1, 2, 700], ["2026-12-25", 3, 3, 970]]);
  });

  it("counts a call that Claude Code recorded twice once, and so agrees with the ledger", () => {
    const doubled = member(1, "lead", "claude", [
      [at(24), started(1)],
      [at(24, 1), said(1, usage(2, 100, 1000, 5, 0))],
      [at(24, 1), said(1, usage(2, 100, 1000, 8, 400))], // the same call again, with its cost
      [at(24, 2), said(1, usage(0, 0, 0, 3, 7))], // no input side: no call, but its output and cost count
      [at(24, 3), { type: "compacted", run: 1, summary: "s", model: "claude/haiku", usage: usage(9, 0, 0, 4, 11), tokens_before: 5 }],
    ]);
    const u = usageReport([doubled]);
    const ledger = boardLedger(1, [doubled]).total;
    expect(u.total).toEqual({ runs: 1, calls: 2, input: 11, cache_write: 100, cache_read: 1000, output: 12, cost_usd_micros: 418 });
    for (const k of ["runs", "calls", "input", "cache_write", "cache_read", "output", "cost_usd_micros"] as const) expect(u.total[k], k).toBe(ledger[k]);
  });

  it("sorts the calls by the time since the member's call before, at the two cache lifetimes", () => {
    const u = usageReport([
      member(1, "lead", "claude", [
        [at(24), started(1)],
        [at(24, 0), said(1, usage(10, 90, 0, 1))], // its first call
        [at(24, 5), said(1, usage(1, 9, 90, 1))], // 5 minutes: still within the short lifetime
        [at(24, 5) + 5 * MIN + 1, said(1, usage(2, 8, 100, 1))], // a millisecond over it
        [at(24, 70) + 1, said(1, usage(3, 7, 110, 1))], // an hour after the call before
        [at(24, 200), started(2)],
        [at(24, 200), said(2, usage(120, 0, 0, 1))], // more than an hour: nothing came from the cache
      ]),
      member(1, "w1", "claude", [[at(24, 1), started(1)], [at(24, 1), said(1, usage(50, 0, 0, 1))]]), // another member's first
    ]);
    expect(u.idle).toEqual({
      first: { calls: 2, input_side: 150, cache_read: 0 },
      within_5m: { calls: 1, input_side: 100, cache_read: 90 },
      within_1h: { calls: 2, input_side: 230, cache_read: 210 },
      over_1h: { calls: 1, input_side: 120, cache_read: 0 },
    });
  });

  it("sorts the runs by what started them", () => {
    const u = usageReport([
      member(1, "lead", "claude", [
        [at(24), started(1)],
        [at(24, 1), said(1, usage(10, 0, 0, 1, 5))],
        [at(24, 2), started(2, "w1")],
        [at(24, 3), said(2, usage(20, 0, 0, 1, 30))],
        [at(24, 4), started(3, "system")],
        [at(24, 5), said(3, usage(30, 0, 0, 1, 20))],
        [at(24, 6), started(4, "human", "resumed")],
        [at(24, 7), said(4, usage(40, 0, 0, 1, 10))],
        [at(24, 8), started(5, "lead2")],
        [at(24, 9), said(5, usage(50, 0, 0, 1, 1))],
        [at(24, 10), said(9, usage(60, 0, 0, 1, 7))], // a reply of a run with no start: the ledger counts none of it
      ]),
    ]);
    expect(u.by_cause.map((r) => [r.cause, r.runs, r.calls, r.input, r.cost_usd_micros])).toEqual([
      ["member", 2, 2, 70, 31],
      ["system", 1, 1, 30, 20],
      ["resumed", 1, 1, 40, 10],
      ["human", 1, 1, 10, 5],
    ]);
    expect(u.by_cause.reduce((n, r) => n + r.cost_usd_micros, 0)).toBe(u.total.cost_usd_micros);
  });

  it("counts only the replies since a time, and still knows the call before it", () => {
    const m = member(1, "lead", "claude", [
      [at(24), started(1)],
      [at(24, 1), said(1, usage(10, 0, 0, 1, 100))],
      [at(25), started(2)],
      [at(25, 1), said(2, usage(20, 0, 5, 2, 200))],
    ]);
    const u = usageReport([m], { since_ms: at(25) });
    expect(u.since_ms).toBe(at(25));
    expect(u.total).toEqual({ runs: 1, calls: 1, input: 20, cache_write: 0, cache_read: 5, output: 2, cost_usd_micros: 200 });
    expect(u.by_day.map((r) => r.day)).toEqual(["2026-12-25"]);
    expect(u.idle.first.calls).toBe(0); // not the member's first call: one came a day before
    expect(u.idle.over_1h).toEqual({ calls: 1, input_side: 25, cache_read: 5 });
    expect(usageReport([m], { since_ms: at(26) })).toMatchObject({ boards: 0, total: { runs: 0, calls: 0, cost_usd_micros: 0 }, by_board: [], by_day: [] });
  });

  it("names a day by the local date", () => {
    expect(localDay(new Date(2026, 11, 24, 23, 59, 59).getTime())).toBe("2026-12-24");
    expect(localDay(new Date(2026, 0, 5, 0, 0, 0).getTime())).toBe("2026-01-05");
    expect(sinceDays(1, at(25))).toBe(new Date(2026, 11, 25).getTime());
    expect(sinceDays(7, at(25))).toBe(new Date(2026, 11, 19).getTime());
    expect(sinceDays(30, new Date(2026, 0, 10, 8).getTime())).toBe(new Date(2025, 11, 12).getTime());
  });
});

describe("the usage report as text", () => {
  it("prints the sum, a table of each kind, and the share that came from the cache", () => {
    const u = usageReport([
      member(1, "lead", "claude", [[at(24), started(1)], [at(24, 1), said(1, usage(0, 100, 900, 5, 1_250_000), "claude/opus")], [at(24, 2), said(1, usage(0, 0, 1000, 5, 0), "claude/opus")]], "A long title that goes on and on and on for a while"),
      member(2, "w", "daemon", [[at(25), started(1)], [at(25, 1), said(1, usage(1234, 0, 0, 9, 2_000), "or/haiku")]]),
    ]);
    const text = renderUsage(u);
    expect(text[0]).toBe("usage of all time: 2 boards, 2 runs, 3 model calls, $1.2520");
    expect(text).toContain("driver  runs  calls  input  cache write  cache read  output     cost  from cache");
    expect(text).toContain("claude     1      2      0          100       1,900      10  $1.2500       95.0%");
    expect(text).toContain("daemon     1      1  1,234            0           0       9  $0.0020        0.0%");
    expect(text.find((l) => l.startsWith("b1 "))).toMatch(/^b1 A long title that goes on and on and… +1 +2 /);
    expect(text.find((l) => l.startsWith("2026-12-25"))).toMatch(/^2026-12-25 +1 +1 +1,234 /);
    expect(text.find((l) => l.startsWith("run started by"))).toMatch(/^run started by +runs +calls /);
    expect(text.find((l) => l.startsWith("a post of the human"))).toMatch(/^a post of the human +2 +3 +1,234 +100 +1,900 +19 +\$1\.2520 +58\.8%$/);
    expect(text.slice(-5)).toEqual([
      "time since the member's call before  calls   read  from cache",
      "a member's first call                    2  2,234       40.3%",
      "up to 5 minutes                          1  1,000      100.0%",
      "5 to 60 minutes                          0      0           -",
      "over 60 minutes                          0      0           -",
    ]);
    expect(renderUsage(usageReport([], { since_ms: at(25) }))).toEqual(["usage since 2026-12-25: 0 boards, 0 runs, 0 model calls, $0.0000"]);
  });

  it("cuts the boards to the ten that cost most and the days to the last fourteen, and says so", () => {
    const members: UsageMember[] = [];
    for (let b = 1; b <= 12; b++) members.push(member(b, "w", "daemon", [[at(b), started(1)], [at(b, 1), said(1, usage(1, 0, 0, 1, b))]]));
    for (let d = 13; d <= 20; d++) members.push(member(1, `x${d}`, "daemon", [[at(d), started(1)], [at(d, 1), said(1, usage(1, 0, 0, 1, 0))]]));
    const text = renderUsage(usageReport(members));
    expect(text).toContain("(the 10 boards that cost most, of 12)");
    expect(text).toContain("(the last 14 days with a run, of 20)");
    expect(text.filter((l) => /^b\d+ /.test(l)).map((l) => l.split(" ")[0])).toEqual(["b12", "b11", "b10", "b9", "b8", "b7", "b6", "b5", "b4", "b3"]);
    expect(text.filter((l) => /^2026-12-\d\d /.test(l)).map((l) => l.slice(0, 10))).toEqual(Array.from({ length: 14 }, (_, i) => `2026-12-${String(i + 7).padStart(2, "0")}`));
  });
});
