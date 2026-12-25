/**
 * The recap: what happened on a board in a window of time, and the board's state now.
 *
 * It is a pure reading of the board's log and its members' traces, as the ledger is: it calls no
 * model, keeps nothing and is right after a crash. Each fact is counted at its own time: a post, a
 * job's end, a run's start, a run's end and a model call are in the window when their own row is.
 * So a run that started before the window and ended in it is not among the runs started; its end is
 * counted, and so are the calls it made in the window, not those before.
 */
import { SYSTEM, type BoardEnvelope, type BoardId, type BoardRecap, type PostView, type PostedEvent, type Recap, type RecapState, type TraceEnvelope } from "../proto/board.js";
import { BoardFold } from "./fold.js";
import { boardLedger, type LedgerMember } from "./ledger.js";
import { waitsOnHuman } from "./retire.js";

/** A quoted post is one line of at most this many characters. */
export const RECAP_POST_CHARS = 200;

/** The daemon's posts that say what went wrong. */
const ALERT = /^\[(?:health|budget)\]/;
/** The one of them that says the board's budget is spent. */
const BUDGET_ALERT = /^\[budget\]/;

/** What the board knows now of its runs and no row of the window says: `BoardRuntime` gathers them. */
export interface RecapFacts {
  /** Members in a run. */
  working: number;
  /** Active members held at a usage limit (`Holds`). */
  held: number;
  /** Members in no run that have one still to come (`BoardInfo.due`). */
  due: number;
  /**
   * Members in no run with something waiting for them that the board's spent budget keeps from
   * starting (`BoardInfo.budget.waiting`). They are not in `due`, which is 0 at a spent budget.
   */
  overBudget: number;
  /** A run has started on the board, at any time. */
  ran: boolean;
}

export interface RecapInput {
  board: BoardId;
  /** The board's whole log: the window's events are counted, and all of it says who is a client and what waits for the human. */
  events: readonly BoardEnvelope[];
  /** Each member's trace: whole, or from the window's start on (`BoardStore.traceSince`). */
  members: readonly Pick<LedgerMember, "handle" | "driver" | "trace">[];
  facts: RecapFacts;
  /** The window's start: a row written at this time is in, one a millisecond before is out. */
  since: number;
  now: number;
}

/**
 * The rows of `trace` from `since` on, and before them the `run_started` of the run that was open
 * then, when one was: the ledger books a row only to a run it has seen start.
 */
export function traceSince(trace: readonly TraceEnvelope[], since: number): TraceEnvelope[] {
  const rows: TraceEnvelope[] = [];
  let open: TraceEnvelope | undefined;
  for (const t of trace) {
    if (t.at_ms >= since) rows.push(t);
    else if (t.event.type === "run_started") open = t;
    else if (t.event.type === "run_settled") open = undefined;
  }
  return open === undefined ? rows : [open, ...rows];
}

/** `text` as one line of at most `max` characters; a cut one ends with `…`. */
function oneLine(text: string, max = RECAP_POST_CHARS): string {
  // By code point, so that no character is cut in half.
  const flat = [...text.replace(/\s+/g, " ").trim()];
  return flat.length > max ? `${flat.slice(0, max - 1).join("")}…` : flat.join("");
}

/** The board's state now: the first that holds (`RecapStateSchema`). */
function stateNow(fold: BoardFold, facts: RecapFacts): RecapState {
  if (fold.archived) return "archived";
  if (facts.working > 0) return "working";
  // The daemon's `[budget]` post is answered with `daemon board budget`, not with a post: once a
  // budget has been set since (`budget_set` clears `budgetReached`), it no longer waits.
  const budgetSet = (p: PostView): boolean => fold.budgetReached === null && p.author === SYSTEM && BUDGET_ALERT.test(p.body);
  if ([...fold.threads.keys()].some((t) => waitsOnHuman(fold, t, budgetSet))) return "waits for you";
  // Before `due`: a member on hold until a time has a run still to come. A board at its budget
  // holds its members' runs back in the same way, until the budget is raised.
  if (facts.held > 0 || facts.overBudget > 0) return "on hold";
  // A job that still runs wakes its member when it ends: a run is to come then too.
  if (facts.due > 0 || fold.jobs.size > 0) return "working";
  return facts.ran ? "finished" : "idle";
}

/** One board's recap; null when no event of its log and no row of its traces is in the window. */
export function boardRecap(input: RecapInput): BoardRecap | null {
  const { board, events, facts, since, now } = input;
  const members = input.members.map((m) => ({ handle: m.handle, driver: m.driver, trace: traceSince(m.trace, since) }));
  let last: number | null = null;
  const seen = (at_ms: number): void => {
    if (at_ms >= since && (last === null || at_ms > last)) last = at_ms;
  };
  for (const env of events) seen(env.at_ms);
  for (const m of members) for (const t of m.trace) seen(t.at_ms);
  if (last === null) return null;

  const fold = new BoardFold(board);
  for (const env of events) fold.apply(env);
  const quote = (seq: number, at_ms: number, e: PostedEvent): NonNullable<BoardRecap["last_post"]> => ({
    seq,
    thread: e.thread,
    slug: fold.threads.get(e.thread)?.slug ?? `t${e.thread}`,
    author: e.author,
    at_ms,
    text: oneLine(e.body),
  });
  const posts = { you: 0, members: 0, system: 0 };
  const jobs = { ended: 0, failed: 0, timed_out: 0 };
  const added = { added: 0, retired: 0 };
  let threads = 0;
  let lastPost: BoardRecap["last_post"] = null;
  const alerts: BoardRecap["alerts"] = [];
  for (const env of events) {
    if (env.at_ms < since) continue;
    const e = env.event;
    switch (e.type) {
      case "posted":
        if (e.author === SYSTEM) {
          posts.system += 1;
          if (ALERT.test(e.body)) alerts.push(quote(env.seq, env.at_ms, e));
        } else if (fold.isHumanLike(e.author)) posts.you += 1;
        else {
          posts.members += 1;
          lastPost = quote(env.seq, env.at_ms, e);
        }
        break;
      case "job_ended":
        jobs.ended += 1;
        if (e.ended === "timed_out") jobs.timed_out += 1;
        else if (e.exit_code !== null && e.exit_code !== 0) jobs.failed += 1;
        break;
      // A client is the human's own session: it is "you", not a member the board added.
      case "member_added":
        if (e.permission !== "client") added.added += 1;
        break;
      case "member_retired":
        if (fold.members.get(e.handle)?.permission !== "client") added.retired += 1;
        break;
      case "thread_created":
        threads += 1;
        break;
      default:
        break;
    }
  }

  // The ledger, given the window's rows only: its sums are the window's, and every end it saw is in it.
  const ledger = boardLedger(board, members, now);
  const runs = { started: 0, done: 0, error: 0, interrupted: 0, held: 0 };
  for (const r of ledger.runs) {
    if (r.started_ms >= since) runs.started += 1;
    if (r.outcome === "done" || r.outcome === "error" || r.outcome === "held") runs[r.outcome] += 1;
    else if (r.outcome !== "running") runs.interrupted += 1; // `aborted` too: cut before its end
  }
  const t = ledger.total;
  return {
    board,
    title: fold.title,
    state: stateNow(fold, facts),
    last_ms: last,
    posts,
    runs,
    calls: t.calls,
    tokens_in: t.input + t.cache_read + t.cache_write,
    tokens_out: t.output,
    cost_usd_micros: t.cost_usd_micros,
    jobs,
    members: added,
    threads,
    last_post: lastPost,
    alerts,
  };
}

/** The boards that had something in the window (`null`: nothing), the last active first, and their sums. */
export function recapBoards(boards: readonly (BoardRecap | null)[], since: number, now: number): Recap {
  const live = boards.filter((b) => b !== null).sort((a, b) => b.last_ms - a.last_ms || a.board - b.board);
  const total = { runs: 0, calls: 0, cost_usd_micros: 0 };
  for (const b of live) {
    total.runs += b.runs.started;
    total.calls += b.calls;
    total.cost_usd_micros += b.cost_usd_micros;
  }
  return { since_ms: since, now_ms: now, boards: live, total };
}
