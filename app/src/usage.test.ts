/** The Usage dialog's words, shares and bar heights. `now` is always given. */
import { afterEach, describe, expect, it } from "vitest";
import * as cli from "../../src/cli/board.ts";
import type { UsageReport, UsageTotals } from "./api.ts";
import { calendar, daysView, MOST_DAYS, RANGE_DAYS, RANGES, shares, sinceDays, usageParams, usageView, type UsageView } from "./usage.ts";

const local = (y: number, mo: number, d: number, h = 12): number => new Date(y, mo - 1, d, h).getTime();
const NOW = local(2026, 12, 25);

const sums = (t: Partial<UsageTotals> = {}): UsageTotals => ({ runs: 1, calls: 2, input: 10, cache_read: 900, cache_write: 90, output: 50, cost_usd_micros: 1_000_000, ...t });
const report = (r: Partial<UsageReport> = {}): UsageReport => {
  const none = { calls: 0, input_side: 0, cache_read: 0 };
  return { since_ms: null, boards: 1, total: sums(), by_driver: [], by_model: [], by_board: [], by_day: [], by_cause: [], idle: { first: none, within_5m: none, within_1h: none, over_1h: none }, ...r };
};
const day = (name: string, t: Partial<UsageTotals> = {}) => ({ day: name, ...sums(t) });
const view = (u: UsageReport, opens: number[] = []): UsageView => usageView(u, NOW, new Set(opens)) as UsageView;

const zone = process.env["TZ"];
afterEach(() => {
  if (zone === undefined) delete process.env["TZ"];
  else process.env["TZ"] = zone;
});

describe("the ranges", () => {
  it("offers today, 7, 14 and 30 days and all, and opens with 14", () => {
    expect(RANGES).toEqual([{ label: "Today", days: 1 }, { label: "7 days", days: 7 }, { label: "14 days", days: 14 }, { label: "30 days", days: 30 }, { label: "All", days: null }]);
    expect(RANGE_DAYS).toBe(14);
    expect(usageParams(null, NOW)).toEqual({});
    expect(usageParams(1, NOW)).toEqual({ since_ms: local(2026, 12, 25, 0) });
    expect(usageParams(14, NOW)).toEqual({ since_ms: local(2026, 12, 12, 0) });
  });

  it("starts a range where the CLI's --days does, over a change of the clocks too", () => {
    for (const tz of ["UTC", "Europe/Berlin", "America/New_York", "Asia/Tokyo"]) {
      process.env["TZ"] = tz;
      for (const now of [local(2026, 12, 25, 0), local(2026, 3, 1), local(2026, 3, 31, 23), local(2026, 11, 3, 1), local(2027, 1, 5)]) {
        for (const days of [1, 7, 14, 30, 99_999, 1e15]) expect(sinceDays(days, now), `${tz} ${now} ${days}`).toBe(cli.sinceDays(days, now));
      }
    }
  });
});

describe("the calendar", () => {
  it("has every day once, across the end of a month and of a year", () => {
    expect(calendar("2026-02-26", "2026-03-02")).toEqual(["2026-02-26", "2026-02-27", "2026-02-28", "2026-03-01", "2026-03-02"]);
    expect(calendar("2026-12-30", "2027-01-02")).toEqual(["2026-12-30", "2026-12-31", "2027-01-01", "2027-01-02"]);
    expect(calendar("2026-12-25", "2026-12-25")).toEqual(["2026-12-25"]);
  });

  it("has every day once when the clocks change", () => {
    process.env["TZ"] = "America/New_York";
    expect(new Date(2026, 2, 9).getTime() - new Date(2026, 2, 8).getTime()).toBe(23 * 3_600_000); // the zone is set
    expect(calendar("2026-03-07", "2026-03-10")).toEqual(["2026-03-07", "2026-03-08", "2026-03-09", "2026-03-10"]);
    expect(calendar("2026-10-31", "2026-11-03")).toEqual(["2026-10-31", "2026-11-01", "2026-11-02", "2026-11-03"]);
    const now = local(2026, 3, 10);
    expect(daysView(report({ since_ms: sinceDays(7, now) }), now).bars.map((b) => b.day)).toEqual(calendar("2026-03-04", "2026-03-10"));
  });
});

describe("shares", () => {
  it("sums to 100, and gives what rounding down leaves to the parts that lost most by it", () => {
    expect(shares([1, 1, 1])).toEqual([34, 33, 33]);
    expect(shares([666, 333, 1])).toEqual([67, 33, 0]);
    expect(shares([50, 50])).toEqual([50, 50]);
    expect(shares([7])).toEqual([100]);
    for (const parts of [[1, 2, 3, 4, 5, 6, 7], [999_999, 1], [123_456, 78_901, 23_456, 7, 0]]) expect(shares(parts).reduce((a, b) => a + b, 0)).toBe(100);
  });

  it("is 0 for each when there is nothing to share", () => {
    expect(shares([0, 0])).toEqual([0, 0]);
    expect(shares([])).toEqual([]);
  });
});

describe("the days", () => {
  it("has a slot for each day of the range, its height against the costliest day", () => {
    const u = report({ since_ms: sinceDays(7, NOW), by_day: [day("2026-12-20", { cost_usd_micros: 4_000_000 }), day("2026-12-22", { cost_usd_micros: 1_000_000 }), day("2026-12-23", { cost_usd_micros: 1 })] });
    const d = daysView(u, NOW);
    expect(d.heading).toBe("By day");
    expect(d.bars.map((b) => [b.day, b.height, b.most])).toEqual([
      ["2026-12-19", 0, false],
      ["2026-12-20", 100, true],
      ["2026-12-21", 0, false],
      ["2026-12-22", 25, false],
      ["2026-12-23", 1, false], // too little for a percent, but not nothing
      ["2026-12-24", 0, false],
      ["2026-12-25", 0, false],
    ]);
    expect(d.bars[1]!.text).toBe("2026-12-20: $4.00 · 1 run · 2 model calls · 1.0k tokens in · 50 out · 90.0% from cache");
    expect(d.bars[2]!.text).toBe("2026-12-21: $0 · 0 model calls · 0 tokens in · 0 out");
    expect(d.labels).toEqual(["2026-12-19", "2026-12-20: $4.00, the most", "2026-12-25"]);
    expect(d.note).toBeNull();
  });

  it("labels a day once when the costliest is the first or the last, or the only one", () => {
    const labels = (name: string, days: number): string[] => daysView(report({ since_ms: sinceDays(days, NOW), by_day: [day(name)] }), NOW).labels;
    expect(labels("2026-12-19", 7)).toEqual(["2026-12-19: $1.00, the most", "2026-12-25"]);
    expect(labels("2026-12-25", 7)).toEqual(["2026-12-19", "2026-12-25: $1.00, the most"]);
    expect(labels("2026-12-25", 1)).toEqual(["2026-12-25"]);
  });

  it("shows tokens when no day has a cost, and says so", () => {
    const d = daysView(report({ since_ms: sinceDays(3, NOW), by_day: [day("2026-12-24", { cost_usd_micros: 0 }), day("2026-12-25", { cost_usd_micros: 0, input: 0, cache_read: 500, cache_write: 0, output: 25 })] }), NOW);
    expect(d.heading).toBe("By day, in tokens: no cost was recorded");
    expect(d.bars.map((b) => b.height)).toEqual([0, 100, 50]);
    expect(d.labels).toEqual(["2026-12-23", "2026-12-24: 1.1k tokens, the most", "2026-12-25"]);
  });

  it("shows for All the days the report has, at most the last 60, and says when earlier ones are left out", () => {
    const few = daysView(report({ by_day: [day("2025-01-01"), day("2026-12-01")] }), NOW);
    expect([few.heading, few.bars.map((b) => b.day), few.note]).toEqual(["By day (only days with a run)", ["2025-01-01", "2026-12-01"], null]);
    const names = calendar("2026-10-01", "2026-12-25");
    const sixty = daysView(report({ by_day: names.slice(-MOST_DAYS).map((n) => day(n)) }), NOW);
    expect([sixty.bars.length, sixty.note]).toEqual([60, null]);
    // The costliest day is one that is left out: the heights are against the days shown.
    const many = daysView(report({ by_day: names.map((n, i) => day(n, { cost_usd_micros: i === 0 ? 9_000_000 : 1_000_000 })) }), NOW);
    expect([many.bars.length, many.bars[0]!.day, many.bars[0]!.height, many.bars.at(-1)!.day, many.note]).toEqual([60, "2026-10-27", 100, "2026-12-25", "the last 60 days with a run, of 86"]);
  });
});

describe("the tables", () => {
  it("words a row, and names models, boards and drivers as the app does", () => {
    const v = view(
      report({
        by_model: [{ model: "claude/opus", ...sums({ cost_usd_micros: 2_000_000 }) }, { model: "openrouter/x/y", ...sums({ calls: 1 }) }],
        by_board: [{ board: 3, title: "Shop", ...sums() }, { board: 4, title: null, ...sums() }, { board: 5, title: " ", ...sums() }],
        by_driver: [{ driver: "claude", ...sums() }, { driver: "daemon", ...sums({ cost_usd_micros: 0 }) }],
      }),
      [3, 5],
    );
    expect(v.tables.map((t) => [t.heading, t.rows.map((r) => [r.name, r.cost, r.share, r.shareText, r.board])])).toEqual([
      ["By model", [["Claude Code · opus", "$2.00", 67, "67%", null], ["x/y", "$1.00", 33, "33%", null]]],
      ["By board", [["Shop", "$1.00", 34, "34%", 3], ["b4", "$1.00", 33, "33%", null], ["b5", "$1.00", 33, "33%", 5]]],
      ["By driver", [["Claude Code", "$1.00", 100, "100%", null], ["daemon", "$0", 0, "0%", null]]],
    ]);
    expect(v.tables[0]!.rows.map((r) => r.line)).toEqual(["2 calls · 1.0k tokens in · 50 out", "1 call · 1.0k tokens in · 50 out"]);
    expect(v.tables[1]!.rows[0]!.hover).toBe("Shop\n1 run · 2 model calls · 1.0k tokens in · 50 out · 90.0% from cache\ninput 10 · cache read 900 · cache write 90");
  });

  it("names 8 rows and sums the rest in one, without their runs", () => {
    const boards = (n: number) => Array.from({ length: n }, (_, i) => ({ board: i + 1, title: null, ...sums({ cost_usd_micros: i < 8 ? 10_000_000 : 5_000_000 }) }));
    const rows = (n: number) => view(report({ by_board: boards(n) }), [1, 9]).tables[1]!.rows;
    expect(rows(8).map((r) => r.name)).toEqual(["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8"]);
    expect(rows(9).at(-1)!.name).toBe("1 more");
    const cut = rows(10);
    expect(cut).toHaveLength(9);
    expect(cut[8]).toEqual({ name: "2 more", cost: "$10.00", share: 11, shareText: "11%", line: "4 calls · 2.0k tokens in · 100 out", hover: "2 more\n4 model calls · 2.0k tokens in · 100 out · 90.0% from cache\ninput 20 · cache read 1,800 · cache write 180", board: null });
    expect(cut.reduce((n, r) => n + r.share, 0)).toBe(100);
  });

  it("gives no share when nothing had a cost", () => {
    const [row] = view(report({ by_driver: [{ driver: "claude", ...sums({ cost_usd_micros: 0 }) }] })).tables[2]!.rows;
    expect([row!.cost, row!.share, row!.shareText]).toEqual(["$0", 0, "-"]);
  });
});

describe("the report", () => {
  const full = report({
    since_ms: sinceDays(7, NOW),
    boards: 2,
    total: sums({ runs: 3, calls: 8, input: 2000, cache_read: 7000, cache_write: 1000, output: 1500, cost_usd_micros: 12_340_000 }),
    by_cause: (["human", "member", "system", "resumed"] as const).map((cause, i) => ({ cause, ...sums({ runs: i + 1, input: 0, cache_read: i * 10, cache_write: 0 }) })),
    idle: {
      first: { calls: 1, input_side: 100, cache_read: 0, cache_write: 90 },
      within_5m: { calls: 4, input_side: 1000, cache_read: 950, cache_write: 40 },
      within_1h: { calls: 2, input_side: 300, cache_read: 100, cache_write: 1500 }, // a pause: written again
      over_1h: { calls: 0, input_side: 0, cache_read: 0, cache_write: 0 },
    },
  });

  it("sums it up in a line, and says what the numbers are of", () => {
    const v = view(full);
    expect([v.span, v.cost, v.line]).toEqual(["Usage since 2026-12-19", "$12.34", "2 boards · 3 runs · 8 model calls · 10k tokens in · 1.5k out · 70.0% from cache"]);
    expect(view(report()).span).toBe("Usage of all time");
  });

  it("shows what started the runs and the time between calls, with the CLI's words and shares", () => {
    const v = view(full);
    expect(v.causes.rows).toEqual([
      ["a post of the human", "1", "2", "0", "0", "0", "50", "$1.00", "-"],
      ["a post of a member", "2", "2", "0", "0", "10", "50", "$1.00", "100.0%"],
      ["a post of the daemon", "3", "2", "0", "0", "20", "50", "$1.00", "100.0%"],
      ["an interrupted run", "4", "2", "0", "0", "30", "50", "$1.00", "100.0%"],
    ]);
    expect(v.idle.rows).toEqual([
      ["a member's first call", "1", "100", "90", "0.0%"],
      ["up to 5 minutes", "4", "1.0k", "40", "95.0%"],
      ["5 to 60 minutes", "2", "300", "1.5k", "33.3%"],
      ["over 60 minutes", "0", "0", "0", "-"],
    ]);
    // A daemon that does not say what was written yet: a dash, not a zero.
    const old = { ...full, idle: { ...full.idle, within_1h: { calls: 2, input_side: 300, cache_read: 100 } } };
    expect(view(old).idle.rows[2]).toEqual(["5 to 60 minutes", "2", "300", "-", "33.3%"]);
    // The heads, the first columns and the shares are those the CLI prints for the same report.
    const printed = cli.renderUsage(full as Parameters<typeof cli.renderUsage>[0]).map((line) => line.split(/ {2,}/));
    for (const { head, rows } of [v.causes, v.idle]) {
      const at = printed.findIndex((cells) => cells[0] === head[0]);
      expect(printed[at]).toEqual(head);
      expect(rows.map((r) => [r[0], r.at(-1)])).toEqual(printed.slice(at + 1, at + 1 + rows.length).map((r) => [r[0], r.at(-1)]));
    }
  });

  it("is one line when no model replied in the range", () => {
    const total = sums({ runs: 0, calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: 0 });
    expect(usageView(report({ since_ms: sinceDays(1, NOW), boards: 0, total }), NOW, new Set())).toBe("No model reply since 2026-12-25.");
    expect(usageView(report({ boards: 0, total }), NOW, new Set())).toBe("No model reply yet.");
  });
});
