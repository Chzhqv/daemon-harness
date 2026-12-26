/**
 * Pure helpers for the Usage dialog: what `board.usage` returned as the dialog words it, with every
 * share and bar height. No DOM and no clock of their own (`now` is an argument), so they are tested on
 * their own. The start of a range and the words of the report are the CLI's (`src/cli/board.ts`),
 * written again here because the app's bundle takes nothing from `src/`; `usage.test.ts` holds the two
 * to each other.
 */
import type { UsageIdle, UsageReport, UsageTotals } from "./api.ts";
import { localMinute } from "./later.ts";
import { count, modelLabel, oneLine, readParts, share, some, usd } from "./view.ts";

/** The ranges to pick from. `days` is the CLI's `--days`; null: everything. */
export const RANGES: readonly { label: string; days: number | null }[] = [
  { label: "Today", days: 1 },
  { label: "7 days", days: 7 },
  { label: "14 days", days: 14 },
  { label: "30 days", days: 30 },
  { label: "All", days: null },
];

/** The range a dialog opens with. */
export const RANGE_DAYS = 14;

/** What the dialog says with a daemon that does not know `board.usage`. */
export const OLDER_DAEMON = "This daemon is older than the usage report. Upgrade it to see the report here.";

/** The start of the local day `days - 1` days before today: 1 is today. Before 1970: 0, everything. */
export function sinceDays(days: number, now: number): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  const at = d.getTime();
  return Number.isFinite(at) && at > 0 ? at : 0;
}

/** What `board.usage` is asked for a range. */
export function usageParams(days: number | null, now: number): { since_ms?: number } {
  return days === null ? {} : { since_ms: sinceDays(days, now) };
}

/** `YYYY-MM-DD` in local time, as the report names its days. */
const localDay = (ms: number): string => localMinute(ms).slice(0, 10);

/** Every day from `from` to `to`, both included, each once. */
export function calendar(from: string, to: string): string[] {
  const [y, m, d] = from.split("-").map(Number) as [number, number, number];
  const out: string[] = [];
  for (let i = 0; ; i++) {
    // Noon: a change of the clocks moves it by an hour at most, so never to another day.
    const day = localDay(new Date(y, m - 1, d + i, 12).getTime());
    if (day > to) return out;
    out.push(day);
  }
}

/**
 * The parts as whole percents of their sum. Each is rounded down, and the points that this leaves over
 * go one each to the parts that lost most by it, so the percents of a table always sum to 100. All 0
 * when there is nothing to share.
 */
export function shares(parts: readonly number[]): number[] {
  const whole = parts.reduce((a, b) => a + b, 0);
  const out = parts.map((p) => share(p, whole));
  if (whole <= 0) return out;
  const lost = parts.map((p, i) => ({ i, by: (p * 100) / whole - out[i]! })).sort((a, b) => b.by - a.by || a.i - b.i);
  const left = 100 - out.reduce((a, b) => a + b, 0);
  for (const { i } of lost.slice(0, left)) out[i]! += 1;
  return out;
}

/** The share of `part` in `whole` as the CLI prints it: `12.3%`, and `-` of nothing. */
const percent = (part: number, whole: number): string => (whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}%`);

/** Everything the model read: plain input, what came from the cache and what was written to it. */
const inputSide = (t: UsageTotals): number => t.input + t.cache_read + t.cache_write;

const NONE: UsageTotals = { runs: 0, calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: 0 };

/**
 * "3 runs · 12 model calls · 1.2M tokens in · 4.5k out · 95.0% from cache". No runs, or nothing read:
 * that part is left out.
 */
function amounts(t: UsageTotals): string {
  const read = inputSide(t);
  return [
    ...(t.runs > 0 ? [some(t.runs, "run")] : []),
    some(t.calls, "model call"),
    `${count(read)} tokens in`,
    `${count(t.output)} out`,
    ...(read > 0 ? [`${percent(t.cache_read, read)} from cache`] : []),
  ].join(" · ");
}

// ------------------------------------------------------------ by day

/** How many days the bars show for "All". */
export const MOST_DAYS = 60;

export interface DayBar {
  day: string;
  /** Percent of the highest day, 0 to 100. */
  height: number;
  /** The hover text and the label for a screen reader. */
  text: string;
  /** The highest day. */
  most: boolean;
}

export interface DaysView {
  heading: string;
  bars: DayBar[];
  /** The words under the axis: the first day, the highest and the last, each once. */
  labels: string[];
  /** That earlier days are left out. */
  note: string | null;
}

/** One bar a day: a range's calendar with its empty days, or for "All" the last days that have a run. */
export function daysView(u: UsageReport, now: number): DaysView {
  const byDay = new Map(u.by_day.map((r) => [r.day, r]));
  const had = u.by_day.map((r) => r.day);
  const today = localDay(now);
  const last = had.at(-1) ?? today;
  const days = u.since_ms === null ? had.slice(-MOST_DAYS) : calendar(localDay(u.since_ms), last > today ? last : today);
  // No day shown has a recorded cost (a provider may report none): the bars are then the tokens.
  const free = !days.some((d) => (byDay.get(d)?.cost_usd_micros ?? 0) > 0);
  const size = (t: UsageTotals): number => (free ? inputSide(t) + t.output : t.cost_usd_micros);
  const totals = days.map((d) => byDay.get(d) ?? NONE);
  const top = Math.max(0, ...totals.map(size));
  const most = top > 0 ? totals.findIndex((t) => size(t) === top) : -1;
  return {
    heading: `By day${free ? ", in tokens: no cost was recorded" : ""}${u.since_ms === null ? " (only days with a run)" : ""}`,
    bars: totals.map((t, i) => ({
      day: days[i]!,
      // At least 1, so that a day with little does not look like a day with nothing.
      height: size(t) > 0 ? Math.max(1, share(size(t), top)) : 0,
      text: `${days[i]!}: ${usd(t.cost_usd_micros)} · ${amounts(t)}`,
      most: i === most,
    })),
    labels: days.flatMap((d, i) => {
      if (i === most && days.length > 1) return [`${d}: ${free ? `${count(top)} tokens` : usd(top)}, the most`];
      return i === 0 || i === days.length - 1 ? [d] : [];
    }),
    note: days.length < had.length && u.since_ms === null ? `the last ${MOST_DAYS} days with a run, of ${count(had.length)}` : null,
  };
}

// ------------------------------------------------------------ by model, board and driver

/** How many rows a table names; the rest are one row under them. */
export const MOST_NAMED = 8;

export interface UsageRow {
  name: string;
  cost: string;
  /** Its share of the total cost in whole percent, the bar's width; `shareText` is `-` when nothing had a cost. */
  share: number;
  shareText: string;
  /** "12 calls · 1.2M tokens in · 4.5k out". */
  line: string;
  hover: string;
  /** The board a click opens; null: the row is plain. */
  board: number | null;
}

export interface UsageTable {
  heading: string;
  rows: UsageRow[];
}

type Named = UsageTotals & { name: string; board?: number };

function table(heading: string, all: readonly Named[], opens: ReadonlySet<number>): UsageTable {
  const named = all.slice(0, MOST_NAMED);
  const rest = all.slice(MOST_NAMED);
  if (rest.length > 0) {
    const sum: Named = { ...NONE, name: `${count(rest.length)} more` };
    // Not the runs: one that used two models is in the row of each, and would count twice.
    for (const r of rest) for (const k of ["calls", "input", "cache_read", "cache_write", "output", "cost_usd_micros"] as const) sum[k] += r[k];
    named.push(sum);
  }
  const parts = shares(named.map((r) => r.cost_usd_micros));
  const free = named.every((r) => r.cost_usd_micros === 0);
  return {
    heading,
    rows: named.map((r, i) => ({
      name: r.name,
      cost: usd(r.cost_usd_micros),
      share: parts[i]!,
      shareText: free ? "-" : `${parts[i]!}%`,
      line: `${some(r.calls, "call")} · ${count(inputSide(r))} tokens in · ${count(r.output)} out`,
      hover: `${r.name}\n${amounts(r)}\n${readParts(r)}`,
      board: r.board !== undefined && opens.has(r.board) ? r.board : null,
    })),
  };
}

// ------------------------------------------------------------ the whole report

/** A table of cells: its head, then its rows. The first column is text, the rest numbers. */
export interface CellTable {
  head: string[];
  rows: string[][];
}

/** What started a run, in the CLI's words. */
const CAUSES: Record<string, string> = {
  human: "a post of the human",
  member: "a post of a member",
  system: "a post of the daemon",
  resumed: "an interrupted run",
};

function causeTable(u: UsageReport): CellTable {
  return {
    head: ["run started by", "runs", "calls", "input", "cache write", "cache read", "output", "cost", "from cache"],
    rows: u.by_cause.map((r) => [
      CAUSES[r.cause] ?? r.cause,
      ...[r.runs, r.calls, r.input, r.cache_write, r.cache_read, r.output].map(count),
      usd(r.cost_usd_micros),
      percent(r.cache_read, inputSide(r)),
    ]),
  };
}

function idleTable(u: UsageReport): CellTable {
  const rows: [string, UsageIdle][] = [
    ["a member's first call", u.idle.first],
    ["up to 5 minutes", u.idle.within_5m],
    ["5 to 60 minutes", u.idle.within_1h],
    ["over 60 minutes", u.idle.over_1h],
  ];
  return {
    // "written": large after a pause means the cache had expired and the conversation was written again.
    head: ["time since the member's call before", "calls", "read", "written", "from cache"],
    rows: rows.map(([label, i]) => [label, count(i.calls), count(i.input_side), i.cache_write === undefined ? "-" : count(i.cache_write), percent(i.cache_read, i.input_side)]),
  };
}

/** The report as the dialog shows it, top to bottom. */
export interface UsageView {
  /** What the numbers are of, which is not the range just picked while that one is still read. */
  span: string;
  cost: string;
  line: string;
  days: DaysView;
  tables: UsageTable[];
  causes: CellTable;
  idle: CellTable;
}

/**
 * `now`: when the report was read. `opens`: the boards a click can open, which are those the board
 * list shows. A report with no model reply in it is one line of text.
 */
export function usageView(u: UsageReport, now: number, opens: ReadonlySet<number>): UsageView | string {
  const span = u.since_ms === null ? "of all time" : `since ${localDay(u.since_ms)}`;
  if (u.total.runs === 0) return u.since_ms === null ? "No model reply yet." : `No model reply ${span}.`;
  return {
    span: `Usage ${span}`,
    cost: usd(u.total.cost_usd_micros),
    line: `${some(u.boards, "board")} · ${amounts(u.total)}`,
    days: daysView(u, now),
    tables: [
      table("By model", u.by_model.map((r) => ({ ...r, name: modelLabel(r.model.startsWith("claude/") ? "claude" : null, r.model) })), opens),
      table("By board", u.by_board.map((r) => ({ ...r, name: r.title === null || r.title.trim() === "" ? `b${r.board}` : oneLine(r.title) })), opens),
      table("By driver", u.by_driver.map((r) => ({ ...r, name: r.driver === "claude" ? "Claude Code" : r.driver })), opens),
    ],
    causes: causeTable(u),
    idle: idleTable(u),
  };
}
