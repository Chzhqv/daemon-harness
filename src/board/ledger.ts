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

/** One command a member started, as the board's log has it: its job's start, and its time once it has ended. */
export interface LedgerJob {
  command: string;
  spawned_ms: number;
  ended: boolean;
  /** From its start to its end, in the background too. Null: not ended, or how long it ran is not known. */
  ms: number | null;
}

/**
 * A row of a member's trace. A reader that leaves rows out (`BoardStore.replyEnvelopes`) says in
 * `before_ms` when the row before it in the whole trace was written; with the whole trace given,
 * the ledger sees that itself.
 */
export type LedgerRow = TraceEnvelope & { before_ms?: number | null };

export interface LedgerMember {
  handle: Handle;
  driver: string | null;
  trace: readonly LedgerRow[];
  /** The jobs this member started. Without them a command's time is read from the trace alone. */
  jobs?: readonly LedgerJob[];
}

const SHELL_COUNTS = ["failed_exit", "failed_killed", "failed_refused", "shell_calls", "shell_reads", "shell_cd", "shell_long", "shell_repeats"] as const;
const noShellCounts = (): Record<(typeof SHELL_COUNTS)[number], number> => ({ failed_exit: 0, failed_killed: 0, failed_refused: 0, shell_calls: 0, shell_reads: 0, shell_cd: 0, shell_long: 0, shell_repeats: 0 });

/** The shell tools: the daemon driver's and Claude Code's. */
const SHELL_TOOLS = new Set(["shell", "Bash"]);
/** A command that ran longer than this blocked its member. */
export const LONG_COMMAND_MS = 60_000;
const READ_COMMANDS = new Set(["cat", "sed", "head", "tail", "rg", "grep", "find", "ls"]);
const CD_PREFIX = /^\s*cd\s+(?:"[^"]*"|'[^']*'|\S+)\s*&&\s*/;

/** The name and the shell command of a recorded tool call; null for one that cannot be read. */
function readCall(code: string): { name: string; command: string | null } | null {
  try {
    const call = JSON.parse(code.replace(/^\$daemon-native /, "")) as { name?: unknown; args?: { command?: unknown } };
    if (typeof call.name !== "string") return null;
    return { name: call.name, command: typeof call.args?.command === "string" ? call.args.command : null };
  } catch {
    return null;
  }
}

/** `cd <dir> && ...`: the model moves there on every call because the shell does not stay. */
export function startsWithCd(command: string): boolean {
  return CD_PREFIX.test(command);
}

/**
 * A command that only reads or searches: after a leading `cd <dir> &&`, every part of it (between
 * `&&`, `||`, `;` and `|`) starts with cat, sed, head, tail, rg, grep, find or ls, and nothing is
 * written (no `sed -i`, no `>` to a file, no `find -delete` or `-exec`).
 */
export function onlyReads(command: string): boolean {
  const rest = command.replace(CD_PREFIX, "");
  if (/(^|[^0-9&>])>{1,2}(?!&)\s*(?!\/dev\/null)\S/.test(rest.replace(/2>&1|[0-9]?>\s*\/dev\/null/g, ""))) return false;
  const parts = rest.split(/&&|\|\||[;|\n]/).map((p) => p.trim()).filter((p) => p !== "");
  if (parts.length === 0) return false;
  return parts.every((p) => {
    const words = p.split(/\s+/);
    const name = words[0]!;
    if (!READ_COMMANDS.has(name)) return false;
    if (name === "sed" && words.some((w) => /^-[a-zA-Z]*i/.test(w) || w === "--in-place")) return false;
    if (name === "find" && words.some((w) => ["-delete", "-exec", "-execdir", "-ok"].includes(w))) return false;
    return true;
  });
}

/** How a failed call failed: see `ShellCountsShape` in proto/board.ts. */
export function failureKind(tool: string | null, text: string): "failed_exit" | "failed_killed" | "failed_refused" {
  if (tool === null || !SHELL_TOOLS.has(tool)) return "failed_refused";
  // The daemon's shell says `exit 2`; Claude Code's says `Exit code 2`. Killed and timed out say neither.
  return /^(?:<tool_use_error>)?\s*(?:exit|Exit code) [1-9]\d*\b/.test(text) ? "failed_exit" : "failed_killed";
}

/** One shell command of a member, for the board-wide count of repeats. */
interface ShellUse {
  at_ms: number;
  run: LedgerRun;
  command: string;
}

/** What one row of a trace adds to its member's cost, in micro-dollars: the sum of a trace's rows is the ledger's total. */
export function rowCost(event: TraceEnvelope["event"]): number {
  return event.type === "assistant_message" || event.type === "compacted" ? event.usage.cost_usd_micros : 0;
}

function emptyTotals(): LedgerTotals {
  return { runs: 0, calls: 0, tool_calls: 0, failed_calls: 0, ...noShellCounts(), input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: 0, duration_ms: 0 };
}

function addRun(t: LedgerTotals, r: LedgerRun, now: number): void {
  t.runs += 1;
  t.calls += r.calls;
  t.tool_calls += r.tool_calls;
  t.failed_calls += r.failed_calls;
  for (const k of SHELL_COUNTS) t[k] += r[k];
  t.input += r.input;
  t.cache_read += r.cache_read;
  t.cache_write += r.cache_write;
  t.output += r.output;
  t.cost_usd_micros += r.cost_usd_micros;
  t.duration_ms += r.duration_ms ?? Math.max(0, now - r.started_ms);
}

/**
 * The runs of one member, oldest first. `shell_repeats` counts a command the same member ran before;
 * `boardLedger` counts it over the whole board.
 */
export function memberRuns(member: LedgerMember, now = Date.now()): LedgerRun[] {
  const { runs, shell } = readMember(member, now);
  countRepeats(shell);
  return runs;
}

/** Marks each command that is identical to an earlier one in `shell` (taken in time order). */
function countRepeats(shell: ShellUse[]): void {
  const seen = new Set<string>();
  for (const s of [...shell].sort((a, b) => a.at_ms - b.at_ms)) {
    const key = s.command.trim();
    if (seen.has(key)) s.run.shell_repeats += 1;
    else seen.add(key);
  }
}

/**
 * One recorded reply of a member's model, counted as the ledger counts it. A row that repeats the
 * call before it, or that has no input side, is no call of its own (`call` is false): it carries
 * only what the ledger adds for it, its cost and, when it is not a repeat, its output.
 */
export interface LedgerCall {
  /** When the reply's row was written. Claude Code's driver writes a reply at the event after it, a tool's result as a rule, so this can be long after the reply. */
  at_ms: number;
  /**
   * About when the call's request went out: when the row before the reply's was written (the run's
   * start, the context, the result of the last tool). The reply's own time for a trace's first row.
   */
  asked_ms: number;
  run: number;
  model: string;
  call: boolean;
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  cost_usd_micros: number;
}

/** Every recorded reply of one member's model, oldest first. Their sums are the ledger's. */
export function memberCalls(member: LedgerMember): LedgerCall[] {
  return readMember(member, 0).calls;
}

function readMember(member: LedgerMember, now: number): { runs: LedgerRun[]; shell: ShellUse[]; calls: LedgerCall[] } {
  const shell: ShellUse[] = [];
  const replies: LedgerCall[] = [];
  // Each shell call takes the first job of its member with its command that no earlier call took
  // and that had started when the result was recorded. A call that joined a job finds none.
  const jobs = [...(member.jobs ?? [])].sort((a, b) => a.spawned_ms - b.spawned_ms);
  const taken = new Set<LedgerJob>();
  const jobOf = (command: string, at_ms: number): LedgerJob | undefined => {
    const job = jobs.find((j) => !taken.has(j) && j.command === command && j.spawned_ms <= at_ms);
    if (job !== undefined) taken.add(job);
    return job;
  };
  /** Each recorded call by id: its tool, its shell command, and when it was recorded. */
  const calls = new Map<string, { name: string; command: string | null; at_ms: number; before: number }>();
  let lastAt = 0;
  const runs = new Map<number, LedgerRun>();
  /** The input side of the last counted call of each run, to spot a call recorded twice. */
  const lastCall = new Map<number, string>();
  const count = (
    { at_ms, asked_ms }: { at_ms: number; asked_ms: number },
    run: number,
    model: string,
    usage: { input: number; cache_read: number; cache_write: number; output: number; cost_usd_micros: number },
    old = false,
    /** The row is one model call, so its input side is one prompt. A Claude Code row without a message id can hold several calls' tokens together. */
    one = true,
  ): void => {
    const r = runs.get(run);
    if (r === undefined) return; // a row of no run we know: nothing to book it to
    r.cost_usd_micros += usage.cost_usd_micros;
    r.model = model;
    const inputSide = usage.input + usage.cache_read + usage.cache_write;
    const key = `${usage.input}/${usage.cache_read}/${usage.cache_write}`;
    const reply = { at_ms, asked_ms, run, model, call: false, input: 0, cache_read: 0, cache_write: 0, output: 0, cost_usd_micros: usage.cost_usd_micros };
    replies.push(reply);
    if (old && inputSide > 0 && lastCall.get(run) === key) return; // the same call, recorded twice
    if (inputSide > 0) {
      lastCall.set(run, key);
      r.calls += 1;
      reply.call = true;
      // What the model was given to read at this call: how full the member's context was.
      if (one) {
        r.prompt_last = inputSide;
        r.prompt_max = Math.max(r.prompt_max, inputSide);
      }
    }
    r.input += usage.input;
    r.cache_read += usage.cache_read;
    r.cache_write += usage.cache_write;
    r.output += usage.output;
    Object.assign(reply, { input: usage.input, cache_read: usage.cache_read, cache_write: usage.cache_write, output: usage.output });
  };
  let open: LedgerRun | undefined; // a tool result names no run: it belongs to the one that is open
  for (const row of member.trace) {
    const { at_ms, event: e } = row;
    const before = lastAt;
    lastAt = at_ms;
    const when = { at_ms, asked_ms: row.before_ms ?? (before > 0 ? before : at_ms) };
    switch (e.type) {
      case "tool_result":
        if (open !== undefined) {
          const call = calls.get(e.call_id) ?? null;
          open.tool_calls += 1;
          if (e.is_error) {
            open.failed_calls += 1;
            open[failureKind(call?.name ?? null, e.content.map((c) => (c.type === "text" ? c.text : "")).join(""))] += 1;
          }
          if (call !== null && SHELL_TOOLS.has(call.name) && call.command !== null) {
            open.shell_calls += 1;
            if (onlyReads(call.command)) open.shell_reads += 1;
            if (startsWithCd(call.command)) open.shell_cd += 1;
            // The command's time is its job's: from its start to its end, however the call was
            // recorded and whether or not the call waited for all of it. A job that still runs has
            // run until now; one whose end nobody saw has no time.
            const job = jobOf(call.command, at_ms);
            // A call with no job (a board from before commands were jobs): the tool's own time
            // where it is measured, or the time between the call and its result. A Claude Code
            // member's calls made from a script were recorded together when the script ended, with
            // no time of their own: then the time since the row before the call.
            const together = e.ms === 0 && at_ms - call.at_ms <= 1 && call.before > 0;
            const took =
              job !== undefined ? (job.ended ? (job.ms ?? 0) : Math.max(0, now - job.spawned_ms)) : Math.max(e.ms, at_ms - call.at_ms, together ? call.at_ms - call.before : 0);
            if (took > LONG_COMMAND_MS) open.shell_long += 1;
            shell.push({ at_ms, run: open, command: call.command });
          }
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
          ...noShellCounts(),
          input: 0,
          cache_read: 0,
          cache_write: 0,
          output: 0,
          cost_usd_micros: 0,
          cost_unreported: false,
          prompt_last: 0,
          prompt_max: 0,
          outcome: "running",
          resumed: e.trigger.kind === "resumed",
          model_switches: 0,
          compactions: 0,
          error: null,
        });
        open = runs.get(e.run);
        break;
      case "assistant_message": {
        // A Claude Code row names its model call by a message id. One without (the calls of a turn
        // that had no line of their own, or a trace from before ids were kept) is no single call.
        const unnamed = member.driver === "claude" && e["message_id"] === undefined;
        count(when, e.run, e.model, e.usage, unnamed, !unnamed);
        for (const c of e.content) {
          if (c.type !== "tool_call") continue;
          const call = readCall(c.code);
          if (call !== null) calls.set(c.id, { ...call, at_ms, before });
        }
        break;
      }
      case "compacted": {
        count(when, e.run, e.model, e.usage);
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
  // Claude Code says what a turn cost only in its result. A run that was stopped before one has
  // its tokens, from the stream, and no cost: say so, or its 0 reads as "free".
  if (member.driver === "claude") {
    for (const r of runs.values()) {
      r.cost_unreported = r.outcome !== "running" && r.cost_usd_micros === 0 && r.input + r.cache_read + r.cache_write + r.output > 0;
    }
  }
  return { runs: [...runs.values()], shell, calls: replies };
}

/** The whole board: every run in the order it started, each member's sum, and the board's. */
export function boardLedger(board: BoardId, members: readonly LedgerMember[], now = Date.now()): BoardLedger {
  const read = members.map((m) => readMember(m, now));
  countRepeats(read.flatMap((m) => m.shell)); // over the whole board: one member repeating another's command counts
  const runs = read.flatMap((m) => m.runs).sort((a, b) => a.started_ms - b.started_ms || a.handle.localeCompare(b.handle) || a.run - b.run);
  const total = { ...emptyTotals(), errors: 0, interrupted: 0, held: 0, running: 0, resumed: 0, cost_unreported: 0 };
  const perMember = new Map<Handle, LedgerTotals & { handle: Handle; driver: string | null; model: string | null; prompt_last: number; prompt_max: number }>();
  for (const m of members) perMember.set(m.handle, { handle: m.handle, driver: m.driver, model: null, ...emptyTotals(), prompt_last: 0, prompt_max: 0 });
  for (const r of runs) {
    addRun(total, r, now);
    const m = perMember.get(r.handle)!;
    addRun(m, r, now);
    if (r.model !== null) m.model = r.model;
    // The runs come oldest first, so the last one that says a prompt's size says how full the member's context is now.
    if (r.prompt_last > 0) m.prompt_last = r.prompt_last;
    m.prompt_max = Math.max(m.prompt_max, r.prompt_max);
    if (r.outcome === "error") total.errors += 1;
    if (r.outcome === "interrupted") total.interrupted += 1;
    if (r.outcome === "held") total.held += 1;
    if (r.outcome === "running") total.running += 1;
    if (r.resumed) total.resumed += 1;
    if (r.cost_unreported) total.cost_unreported += 1;
  }
  return { board, runs, members: [...perMember.values()].filter((m) => m.runs > 0), total };
}
