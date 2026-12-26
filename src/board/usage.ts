/**
 * Usage over every board: where the tokens and the money went, by driver, model, board and day, and
 * how much of the input the provider's prompt cache gave.
 *
 * Like the ledger it is built on, it is a pure reading of the members' traces: it holds nothing of
 * its own, and a model call is counted by the ledger's rules (`memberCalls`).
 */
import { HUMAN, SYSTEM, type BoardId, type Handle, type UsageReport, type UsageTotals } from "../proto/board.js";
import { memberCalls, type LedgerRow } from "./ledger.js";

type Cause = UsageReport["by_cause"][number]["cause"];

export interface UsageMember {
  board: BoardId;
  title: string | null;
  handle: Handle;
  driver: string | null;
  /**
   * The member's trace, or at least its runs' starts and its model's replies, each of which then
   * says when the row before it was written (`BoardStore.replyEnvelopes`).
   */
  trace: readonly LedgerRow[];
  /** The board's clients: a person's own tool (their Claude Code session), which posts under its own handle. */
  clients?: ReadonlySet<Handle>;
}

/** The two lifetimes a provider keeps a cached prompt for after its last use. */
export const CACHE_SHORT_MS = 5 * 60_000;
export const CACHE_LONG_MS = 60 * 60_000;

/** `YYYY-MM-DD` in local time. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

interface Bucket {
  totals: UsageTotals;
  runs: Set<string>;
}

const emptyTotals = (): UsageTotals => ({ runs: 0, calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: 0 });
const emptyIdle = (): { calls: number; input_side: number; cache_read: number; cache_write: number } => ({ calls: 0, input_side: 0, cache_read: 0, cache_write: 0 });

/**
 * The report over `members`. With `since_ms`, only replies recorded at or after it are counted; the
 * time since a member's call before is still measured from a call before that moment.
 */
export function usageReport(members: readonly UsageMember[], options: { since_ms?: number | null } = {}): UsageReport {
  const since = options.since_ms ?? null;
  const total: Bucket = { totals: emptyTotals(), runs: new Set() };
  const byDriver = new Map<string, Bucket>();
  const byModel = new Map<string, Bucket>();
  const byBoard = new Map<BoardId, Bucket & { title: string | null }>();
  const byDay = new Map<string, Bucket>();
  const byCause = new Map<Cause, Bucket>();
  const idle = { first: emptyIdle(), within_5m: emptyIdle(), within_1h: emptyIdle(), over_1h: emptyIdle() };

  const bucket = <K>(map: Map<K, Bucket>, key: K): Bucket => {
    let b = map.get(key);
    if (b === undefined) {
      b = { totals: emptyTotals(), runs: new Set() };
      map.set(key, b);
    }
    return b;
  };

  for (const m of members) {
    // What started each run. The run that redoes an interrupted one is a run of its own, started
    // as `resumed`. What the human writes through a session of their own is the human's.
    const causes = new Map<number, Cause>();
    for (const { event } of m.trace) {
      if (event.type !== "run_started") continue;
      const { kind, from } = event.trigger;
      const person = from === HUMAN || m.clients?.has(from) === true;
      causes.set(event.run, kind === "resumed" ? "resumed" : person ? "human" : from === SYSTEM ? "system" : "member");
    }
    // A cached prompt lives from one request to the next, so the time since the call before is
    // measured between the two requests, not between the rows of their replies: Claude Code's
    // driver writes a reply's row only when the reply's first tool has ended.
    let lastAskedAt: number | null = null;
    for (const reply of memberCalls({ handle: m.handle, driver: m.driver, trace: m.trace })) {
      const before = lastAskedAt;
      if (reply.call) lastAskedAt = reply.asked_ms;
      if (since !== null && reply.at_ms < since) continue;

      let ofBoard = byBoard.get(m.board);
      if (ofBoard === undefined) {
        ofBoard = { totals: emptyTotals(), runs: new Set(), title: m.title };
        byBoard.set(m.board, ofBoard);
      }
      const run = `${m.board}/${m.handle}/${reply.run}`;
      const buckets = [total, bucket(byDriver, m.driver ?? "-"), bucket(byModel, reply.model), ofBoard, bucket(byDay, localDay(reply.at_ms))];
      // Always there: the ledger counts only the replies of a run whose start is in the trace.
      const cause = causes.get(reply.run);
      if (cause !== undefined) buckets.push(bucket(byCause, cause));
      for (const b of buckets) {
        b.runs.add(run);
        const t = b.totals;
        if (reply.call) t.calls += 1;
        t.input += reply.input;
        t.cache_read += reply.cache_read;
        t.cache_write += reply.cache_write;
        t.output += reply.output;
        t.cost_usd_micros += reply.cost_usd_micros;
      }

      if (!reply.call) continue;
      const gap = before === null ? null : reply.asked_ms - before;
      const kind = gap === null ? idle.first : gap <= CACHE_SHORT_MS ? idle.within_5m : gap <= CACHE_LONG_MS ? idle.within_1h : idle.over_1h;
      kind.calls += 1;
      kind.input_side += reply.input + reply.cache_read + reply.cache_write;
      kind.cache_read += reply.cache_read;
      kind.cache_write += reply.cache_write;
    }
  }

  const done = (b: Bucket): UsageTotals => ({ ...b.totals, runs: b.runs.size });
  const costliest = <T extends UsageTotals>(rows: T[], name: (row: T) => string): T[] =>
    rows.sort((a, b) => b.cost_usd_micros - a.cost_usd_micros || inputSide(b) - inputSide(a) || name(a).localeCompare(name(b)));
  return {
    since_ms: since,
    boards: byBoard.size,
    total: done(total),
    by_driver: costliest([...byDriver].map(([driver, b]) => ({ driver, ...done(b) })), (r) => r.driver),
    by_model: costliest([...byModel].map(([model, b]) => ({ model, ...done(b) })), (r) => r.model),
    by_board: costliest([...byBoard].map(([board, b]) => ({ board, title: b.title, ...done(b) })), (r) => String(r.board).padStart(12, "0")),
    by_day: [...byDay].map(([day, b]) => ({ day, ...done(b) })).sort((a, b) => a.day.localeCompare(b.day)),
    by_cause: costliest([...byCause].map(([cause, b]) => ({ cause, ...done(b) })), (r) => r.cause),
    idle,
  };
}

/** Everything a call read: plain input, what came from the cache and what was written to it. */
export function inputSide(t: { input: number; cache_read: number; cache_write: number }): number {
  return t.input + t.cache_read + t.cache_write;
}
