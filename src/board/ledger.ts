/**
 * The board's ledger: where its tokens, money and time went, run by run.
 *
 * It is a pure reading of the members' traces, so it holds nothing of its own and is right after a
 * crash: an open run shows as `running`, an interrupted one as `interrupted` with what it had spent.
 *
 * A model call is counted once. A Claude Code member's rows now carry `message_id` and only the first
 * row of a call holds its tokens. Rows written before that have no `message_id` and can hold one call
 * twice: two rows of one run, one after the other, with the same input, cache-read and cache-write
 * tokens. Two different calls never have those (each call reads what the one before it wrote), so
 * such a row's tokens are left out. Its cost is always kept: cost was never written twice.
 */
import type { BoardId, BoardLedger, Handle, LedgerRun, LedgerTotals, TraceEnvelope } from "../proto/board.js";

export interface LedgerMember {
  handle: Handle;
  driver: string | null;
  trace: readonly TraceEnvelope[];
}

function emptyTotals(): LedgerTotals {
  return { runs: 0, calls: 0, tool_calls: 0, failed_calls: 0, input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: 0, duration_ms: 0 };
}

function addRun(t: LedgerTotals, r: LedgerRun, now: number): void {
  t.runs += 1;
  t.calls += r.calls;
  t.tool_calls += r.tool_calls;
  t.failed_calls += r.failed_calls;
  t.input += r.input;
  t.cache_read += r.cache_read;
  t.cache_write += r.cache_write;
  t.output += r.output;
  t.cost_usd_micros += r.cost_usd_micros;
  t.duration_ms += r.duration_ms ?? Math.max(0, now - r.started_ms);
}

/** The runs of one member, oldest first. */
export function memberRuns(member: LedgerMember): LedgerRun[] {
  const runs = new Map<number, LedgerRun>();
  /** The input side of the last counted call of each run, to spot a call recorded twice. */
  const lastCall = new Map<number, string>();
  const count = (
    run: number,
    model: string,
    usage: { input: number; cache_read: number; cache_write: number; output: number; cost_usd_micros: number },
    old = false,
  ): void => {
    const r = runs.get(run);
    if (r === undefined) return; // a row of no run we know: nothing to book it to
    r.cost_usd_micros += usage.cost_usd_micros;
    r.model = model;
    const inputSide = usage.input + usage.cache_read + usage.cache_write;
    const key = `${usage.input}/${usage.cache_read}/${usage.cache_write}`;
    if (old && inputSide > 0 && lastCall.get(run) === key) return; // the same call, recorded twice
    if (inputSide > 0) {
      lastCall.set(run, key);
      r.calls += 1;
    }
    r.input += usage.input;
    r.cache_read += usage.cache_read;
    r.cache_write += usage.cache_write;
    r.output += usage.output;
  };
  let open: LedgerRun | undefined; // a tool result names no run: it belongs to the one that is open
  for (const { at_ms, event: e } of member.trace) {
    switch (e.type) {
      case "tool_result":
        if (open !== undefined) {
          open.tool_calls += 1;
          if (e.is_error) open.failed_calls += 1;
        }
        break;
      case "run_started":
        runs.set(e.run, {
          handle: member.handle,
          run: e.run,
          driver: member.driver,
          model: null,
          started_ms: at_ms,
          duration_ms: null,
          calls: 0,
          tool_calls: 0,
          failed_calls: 0,
          input: 0,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          cost_usd_micros: 0,
          outcome: "running",
          resumed: e.trigger.kind === "resumed",
          model_switches: 0,
          compactions: 0,
          error: null,
        });
        open = runs.get(e.run);
        break;
      case "assistant_message":
        count(e.run, e.model, e.usage, member.driver === "claude" && e["message_id"] === undefined);
        break;
      case "compacted": {
        count(e.run, e.model, e.usage);
        const r = runs.get(e.run);
        if (r !== undefined) r.compactions += 1;
        break;
      }
      case "model_switched": {
        const r = runs.get(e.run);
        if (r !== undefined) r.model_switches += 1;
        break;
      }
      case "run_settled": {
        const r = runs.get(e.run);
        if (r === undefined) break;
        r.duration_ms = Math.max(0, at_ms - r.started_ms);
        r.outcome = typeof e["held_through"] === "number" ? "held" : e.reason;
        r.error = e.error ?? null;
        if (open === r) open = undefined;
        break;
      }
      default:
        break;
    }
  }
  return [...runs.values()];
}

/** The whole board: every run in the order it started, each member's sum, and the board's. */
export function boardLedger(board: BoardId, members: readonly LedgerMember[], now = Date.now()): BoardLedger {
  const runs = members.flatMap(memberRuns).sort((a, b) => a.started_ms - b.started_ms || a.handle.localeCompare(b.handle) || a.run - b.run);
  const total = { ...emptyTotals(), errors: 0, interrupted: 0, held: 0, running: 0, resumed: 0 };
  const perMember = new Map<Handle, LedgerTotals & { handle: Handle; driver: string | null; model: string | null }>();
  for (const m of members) perMember.set(m.handle, { handle: m.handle, driver: m.driver, model: null, ...emptyTotals() });
  for (const r of runs) {
    addRun(total, r, now);
    const m = perMember.get(r.handle)!;
    addRun(m, r, now);
    if (r.model !== null) m.model = r.model;
    if (r.outcome === "error") total.errors += 1;
    if (r.outcome === "interrupted") total.interrupted += 1;
    if (r.outcome === "held") total.held += 1;
    if (r.outcome === "running") total.running += 1;
    if (r.resumed) total.resumed += 1;
  }
  return { board, runs, members: [...perMember.values()].filter((m) => m.runs > 0), total };
}
