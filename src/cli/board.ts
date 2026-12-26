/**
 * The board commands of the CLI. Each returns its exit code and prints only through `Output`.
 * Exit codes: 0 fine, 1 refused or failed, 2 usage or the daemon cannot be reached.
 */
import { closeSync, fchmodSync, fstatSync, openSync, writeFileSync } from "node:fs";
import type { StatePaths } from "../paths.js";
import { BoardEventSchema, formatBoardId, type BoardEnvelope, type BoardId, type BoardLedger, type Recap, type Recipe, type UsageReport } from "../proto/board.js";
import { nativeParts } from "../proto/events.js";
import { SEARCH_LIMIT_MAX, notify, type Result } from "../proto/rpc.js";
import { NO_DAEMON_MESSAGE, NoDaemon, connectDaemon } from "./connect.js";
import { describeError, withDaemon, type Output } from "./commands.js";
import { renderBoardExport } from "./export.js";

const delay = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function indent(text: string): string {
  return text
    .split("\n")
    .map((l) => `    ${l}`)
    .join("\n");
}

type Raw = Record<string, unknown>;

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** A duration as the human writes it, in ms: a whole number above 0 with a unit, `s`, `m`, `h` or `d` (`90m`). Null: it is none. */
export function parseDuration(text: string): number | null {
  const m = /^(\d+)([smhd])$/.exec(text);
  if (m === null) return null;
  const ms = Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/** A duration in ms as the human would write it, in the largest unit that holds it whole: `90m`, `1d`. */
export function durationText(ms: number): string {
  for (const unit of ["d", "h", "m", "s"] as const) if (ms % UNIT_MS[unit] === 0) return `${ms / UNIT_MS[unit]}${unit}`;
  return `${ms}ms`;
}

/**
 * A time as the human writes it, read in local time, in ms since the epoch: `HH:MM` is today, or
 * tomorrow when that time has passed at `now`; `YYYY-MM-DD HH:MM` (or with a `T`) is that day,
 * which may be in the past. Null: it is no such time, or one that does not exist (a 30th of
 * February, an hour that a change of the clocks skips).
 */
export function parseLocalTime(text: string, now: number): number | null {
  const m = /^(?:(\d{4})-(\d{2})-(\d{2})[ T])?(\d{2}):(\d{2})$/.exec(text);
  if (m === null) return null;
  const [hour, minute] = [Number(m[4]), Number(m[5])];
  const on = (year: number, month: number, day: number): number | null => {
    const d = new Date(year, month, day, hour, minute);
    // A date that names no real minute is moved to another by `Date`: the hour or the minute then differs, or the day.
    return d.getHours() === hour && d.getMinutes() === minute && (m[1] === undefined || (d.getFullYear() === year && d.getMonth() === month && d.getDate() === day)) ? d.getTime() : null;
  };
  if (m[1] !== undefined) return on(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const today = new Date(now);
  const at = on(today.getFullYear(), today.getMonth(), today.getDate());
  return at !== null && at < now ? on(today.getFullYear(), today.getMonth(), today.getDate() + 1) : at;
}

/** A time as a later post's line says it: local, to the minute, "2026-12-26 09:00". */
export function localMinute(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** A later post in a few words: `later 3 on b1: 2026-12-26 09:00, then every 1d`. */
function laterLine(board: BoardId, later: number, dueMs: number, everyMs: number | null): string {
  return `later ${later} on ${formatBoardId(board)}: ${localMinute(dueMs)}${everyMs !== null ? `, then every ${durationText(everyMs)}` : ""}`;
}

/** One board event as a readable line (or a few, for a post body). */
export function renderBoardEvent(raw: Raw, slugs: Map<number, string>): string {
  const seq = raw["seq"] as number;
  const e = (raw["event"] ?? {}) as Raw;
  const at = `#${seq}`;
  switch (e["type"]) {
    case "created":
      return `${at} board created in ${String(e["cwd"])}`;
    case "thread_created":
      slugs.set(e["thread"] as number, String(e["slug"]));
      return `${at} thread #${String(e["slug"])} created by @${String(e["created_by"])}`;
    case "thread_participants_added":
      return `${at} ${(e["handles"] as string[]).map((h) => `@${h}`).join(" ")} joined #${slugs.get(e["thread"] as number) ?? e["thread"]}`;
    // Archived automatically or with the thread tool; reopened by a post or the tool.
    case "thread_archived":
      return `${at} thread #${slugs.get(e["thread"] as number) ?? e["thread"]} archived`;
    case "thread_reopened":
      return `${at} thread #${slugs.get(e["thread"] as number) ?? e["thread"]} reopened`;
    case "thread_renamed": {
      const slug = slugs.get(e["thread"] as number) ?? e["thread"];
      return typeof e["title"] === "string" ? `${at} thread #${slug} renamed "${oneLine(e["title"])}"` : `${at} thread #${slug} title cleared`;
    }
    case "member_added": {
      const opts = (e["options"] ?? {}) as Raw;
      const owner = e["owner"] ? `, owner @${String(e["owner"])}` : "";
      const model = typeof opts["model"] === "string" ? `, ${opts["model"]}` : "";
      return `${at} + @${String(e["handle"])} (${String(e["permission"])}${owner}${model})`;
    }
    case "member_retired":
      return `${at} - @${String(e["handle"])} retired by @${String(e["by"])} (${String(e["reason"])})`;
    case "archived":
      return `${at} board archived by @${String(e["by"])}`;
    case "restored":
      return `${at} board restored by @${String(e["by"])}`;
    case "budget_set":
      return `${at} @${String(e["by"])} ${e["usd_micros"] === null ? "removed the board's budget" : `set the board's budget to ${dollars(Number(e["usd_micros"]))}`}`;
    case "recipe_set":
      return `${at} @${String(e["by"])} ${e["recipe"] === null ? "took the board's recipe away" : `set the board's recipe to ${String(e["recipe"])}`}`;
    case "branch_merged":
      return `${at} @${String(e["by"])} merged ${String(e["branch"])} (@${String(e["handle"])}) into ${String(e["target"])}`;
    case "branches_check_started":
      return `${at} @${String(e["by"])} started a check of the branches: ${String(e["command"])}`;
    case "branches_checked": {
      const results = Array.isArray(e["results"]) ? (e["results"] as { ended?: unknown; exit_code?: unknown }[]) : [];
      const passed = results.filter((r) => r.ended === "exited" && r.exit_code === 0).length;
      return e["interrupted"] === true ? `${at} the check of the branches was interrupted by a restart` : `${at} the check of the branches ended: ${passed} of ${results.length} passed`;
    }
    case "budget_reached":
      return `${at} budget reached: ${dollars(Number(e["spent_usd_micros"]))} of ${dollars(Number(e["limit_usd_micros"]))}; no new run starts`;
    case "human_seen":
      return `${at} @human has seen what waited for them through #${String(e["through"])}`;
    case "posted": {
      const wake = (e["wake"] as string[] | undefined) ?? [];
      const to = wake.length > 0 ? ` -> ${wake.map((h) => `@${h}`).join(" ")}` : "";
      const kind = e["kind"] && e["kind"] !== "chat" ? ` (${String(e["kind"])})` : "";
      const slug = slugs.get(e["thread"] as number) ?? `t${String(e["thread"])}`;
      // A post from the log says whether it was pinned as posted; one from `board show` whether it is pinned now.
      const marks = [
        ...(e["pinned"] === true ? ["pinned"] : []),
        ...(typeof e["supersedes"] === "number" ? [`supersedes #${e["supersedes"]}`] : []),
        ...(typeof e["superseded_by"] === "number" ? [`superseded by #${e["superseded_by"]}`] : []),
      ].map((m) => ` · ${m}`);
      return `${at} [#${slug}] @${String(e["author"])}${kind}${marks.join("")}${to}\n${indent(String(e["body"] ?? ""))}`;
    }
    case "pin_changed":
      return `${at} @${String(e["by"])} ${e["pinned"] === true ? "pinned" : "unpinned"} #${String(e["target"])}`;
    case "job_spawned":
      return `${at} job j${String(e["job"])} started by @${String(e["owner"])}${e["foreground"] === false ? " in the background" : ""}: ${oneLine(String(e["command"] ?? ""), 100)}`;
    case "job_moved":
      return `${at} job j${String(e["job"])} moved to the background after ${seconds(Number(e["after_ms"]))} (${e["why"] === "caller_gone" ? "its caller went away" : "the wait was cut"})`;
    case "job_joined":
      return `${at} @${String(e["member"])} joined job j${String(e["job"])}`;
    case "job_stop":
      return `${at} job j${String(e["job"])} is being stopped by @${String(e["by"])}: ${String(e["reason"])}`;
    case "job_ended": {
      // Like a post's wake list: the members this end is sent to as a message.
      const owed = ((e["owed"] as string[] | undefined) ?? []).map((h) => `@${h}`);
      return `${at} job j${String(e["job"])} ended: ${jobEnd(e)}${e["ms"] === null || e["ms"] === undefined ? "" : ` after ${seconds(Number(e["ms"]))}`}${owed.length > 0 ? ` -> ${owed.join(" ")}` : ""}`;
    }
    case "job_delivered":
      return `${at} @${String(e["member"])} asked for the end of job j${String(e["job"])} and was given it`;
    case "wait_armed": {
      const limit = typeof e["timeout_ms"] === "number" ? ` (at most ${seconds(e["timeout_ms"])})` : "";
      return `${at} @${String(e["member"])} waits for ${handles(e["members"])} to stop${limit}`;
    }
    case "wait_ended": {
      const who = `@${String(e["member"])}`;
      switch (e["why"]) {
        case "met":
          return `${at} ${who}'s wait is over: ${handles(e["members"])} have stopped -> ${who}`;
        case "timed_out":
          return `${at} ${who}'s wait timed out; still working: ${handles(e["working"])} -> ${who}`;
        case "woken":
          return `${at} ${who}'s wait ended: something it did not wait for woke it`;
        default:
          return `${at} ${who}'s wait ended: it passed without one`;
      }
    }
    // A later post: set with its whole text, as a post is shown; then one line per post made of it.
    case "later_set": {
      const wake = (e["wake"] as string[] | undefined) ?? [];
      const to = wake.length > 0 ? ` -> ${handles(wake)}` : "";
      const slug = slugs.get(e["thread"] as number) ?? `t${String(e["thread"])}`;
      const every = typeof e["every_ms"] === "number" ? `, then every ${durationText(e["every_ms"])}` : "";
      return `${at} @${String(e["by"])} set later ${String(e["later"])}: ${localMinute(Number(e["due_ms"]))}${every} [#${slug}]${to}\n${indent(String(e["body"] ?? ""))}`;
    }
    case "later_fired":
      return `${at} later ${String(e["later"])} posted as #${String(e["post"])}, for ${localMinute(Number(e["slot_ms"]))}`;
    case "later_cancelled":
      return `${at} @${String(e["by"])} cancelled later ${String(e["later"])}`;
    default:
      return `${at} ${String(e["type"])}`;
  }
}

/** How a job ended, in a few words. */
function jobEnd(e: Raw): string {
  const who = e["stopped_by"] ? ` by @${String(e["stopped_by"])}` : "";
  const why = e["reason"] ? ` (${String(e["reason"])})` : "";
  switch (e["ended"]) {
    case "exited":
      return `exit ${String(e["exit_code"])}`;
    case "signalled":
      return `killed by ${String(e["signal"])}`;
    case "stopped":
      return `stopped${who}${why}`;
    case "timed_out":
      return `timed out and was stopped${why}`;
    default:
      return `not known${why}`;
  }
}

/** One trace event as a readable line. */
export function renderTraceEvent(raw: Raw): string {
  const e = (raw["event"] ?? {}) as Raw;
  switch (e["type"]) {
    case "run_started": {
      const t = (e["trigger"] ?? {}) as Raw;
      return `run ${String(e["run"])} started: ${String(t["kind"])} by @${String(t["from"])} (post #${String(t["seq"])}), posts ${String(e["from_board_seq"])}..${String(e["to_board_seq"])}`;
    }
    case "context":
      return `  < ${String(e["kind"])}: ${oneLine(String(e["text"] ?? ""))}`;
    case "assistant_message": {
      const parts: string[] = [];
      for (const c of (e["content"] as Raw[] | undefined) ?? []) {
        if (c["type"] === "text" && String(c["text"]).trim() !== "") parts.push(`  model: ${oneLine(String(c["text"]))}`);
        if (c["type"] === "tool_call") {
          const native = nativeParts(String(c["code"]));
          parts.push(`  -> ${native?.name ?? "?"} ${oneLine(JSON.stringify(native?.args ?? {}), 120)}`);
        }
      }
      return parts.length > 0 ? parts.join("\n") : "  model: (empty)";
    }
    case "tool_result": {
      const text = ((e["content"] as Raw[] | undefined) ?? []).map((c) => String(c["text"] ?? "")).join("");
      return `  <- ${e["is_error"] ? "error" : "ok"} (${String(e["ms"])} ms): ${oneLine(text, 120)}`;
    }
    case "inbox":
      return `  >> new posts ${String(e["from_board_seq"])}..${String(e["to_board_seq"])} delivered mid-run: ${oneLine(String(e["text"]), 100)}`;
    case "wake_sections": {
      const sections = ((e["sections"] as Raw[] | undefined) ?? []).map((x) => `${String(x["name"])} ${String(x["bytes"])}`).join(", ");
      const p = (e["posts"] ?? {}) as Raw;
      const posts = `${String(p["bodies"])} in full, ${String(p["headlines"])} as headlines, ${String(p["noted"])} in the closing note, ${String(p["other_threads"])} of threads it is not in`;
      return `  < ${e["at"] === "inbox" ? "mid-run delivery" : "wake"}: ${String(e["bytes"])} bytes (${sections}); posts: ${posts}`;
    }
    case "compacted":
      return `  == compacted ~${String(e["tokens_before"])} tokens into a ${String(e["summary"]).length}-char summary: ${oneLine(String(e["summary"]), 100)}`;
    case "claude_compacted": {
      const how = [e["trigger"] !== undefined ? String(e["trigger"]) : null, e["tokens_before"] !== undefined ? `~${String(e["tokens_before"])} tokens before` : null].filter((x) => x !== null).join(", ");
      return `  == Claude Code compacted its session${how !== "" ? ` (${how})` : ""}; the next run is given everything again`;
    }
    case "model_switched":
      return `  !! ${String(e["from"])} failed; the rest of run ${String(e["run"])} uses ${String(e["to"])} (${oneLine(String(e["error"]), 100)})`;
    case "retire_armed":
      return `  .. passed with retire: it retires when run ${String(e["run"])} settles, unless work for it arrives after board seq ${String(e["board_seq"])}`;
    case "run_settled":
      return `run ${String(e["run"])} settled: ${String(e["reason"])}${e["error"] ? ` (${String(e["error"])})` : ""}`;
    default:
      return `  ${String(e["type"])}`;
  }
}

// ------------------------------------------------------------ commands

export async function boardNew(
  paths: StatePaths,
  opts: { cwd: string; model?: string; title?: string; lead: boolean; text?: string; driver?: "daemon" | "claude"; recipe?: Recipe },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { board, defaults } = await client.call("board.create", {
      cwd: opts.cwd,
      lead: opts.lead,
      ...(opts.recipe !== undefined ? { recipe: opts.recipe } : {}),
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.driver !== undefined ? { driver: opts.driver } : {}),
      ...(opts.title !== undefined ? { title: opts.title } : {}),
      ...(opts.text !== undefined ? { text: opts.text } : {}),
    });
    output.out(formatBoardId(board.id));
    // On stderr, so a script that reads the board id from stdout still gets only that.
    if (defaults !== undefined) {
      const say = (d: { model: string; effort: string | null } | null): string => (d === null ? "none" : `${d.model}, effort ${d.effort ?? "default"}`);
      output.err(`lead: ${say(defaults.lead)}; workers by default: ${say(defaults.worker)}`);
    }
    return 0;
  });
}

export async function boardList(paths: StatePaths, opts: { json: boolean; all?: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { boards: every } = await client.call("board.list", {});
    const boards = opts.all === true ? every : every.filter((b) => !b.archived);
    if (opts.json) {
      output.out(JSON.stringify(boards));
      return 0;
    }
    for (const b of boards) {
      const state = b.archived ? "archived" : (b.budget?.waiting ?? 0) > 0 && b.working === 0 ? "held at its budget" : b.working > 0 ? `${b.working} working` : "idle";
      output.out(`${formatBoardId(b.id)}  ${state}  ${b.title ?? ""}  ${b.cwd}`);
    }
    const hidden = every.length - boards.length;
    if (hidden > 0 && !opts.json) output.out(`(${hidden} archived; --all shows them)`);
    return 0;
  });
}

const thousands = (n: number): string => n.toLocaleString("en-US");
const dollars = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;
const seconds = (ms: number | null): string => (ms === null ? "-" : `${(ms / 1000).toFixed(1)}s`);
/** A list of handles as `@a @b`. */
const handles = (list: unknown): string => ((list as string[] | undefined) ?? []).map((h) => `@${h}`).join(" ");

/**
 * The ledger as a table: one line per run, one per member, and the board's total, then one line on
 * how the shell was used. Failed tool calls are in three columns: `exit` (a command that ran and
 * exited non-zero), `killed` (one that could not run, was killed or timed out) and `refused` (a
 * board, file or other tool that was refused or called wrongly).
 */
export function renderLedger(l: BoardLedger): string[] {
  // "prompt": what the model was given to read at the last call (input, cache write and cache read
  // of that one call), which is how full the member's context was. The board's own row has none.
  const head = ["member", "run", "model", "calls", "tools", "exit", "killed", "refused", "input", "cache write", "cache read", "output", "prompt", "cost", "time", "outcome"];
  const tokens = (
    t: { calls: number; tool_calls: number; failed_exit: number; failed_killed: number; failed_refused: number; input: number; cache_write: number; cache_read: number; output: number; cost_usd_micros: number },
    prompt: number | null,
  ): string[] => [
    thousands(t.calls),
    thousands(t.tool_calls),
    thousands(t.failed_exit),
    thousands(t.failed_killed),
    thousands(t.failed_refused),
    thousands(t.input),
    thousands(t.cache_write),
    thousands(t.cache_read),
    thousands(t.output),
    prompt === null ? "" : thousands(prompt),
    dollars(t.cost_usd_micros),
  ];
  const rows: string[][] = [head];
  for (const r of l.runs) {
    const notes = [
      r.outcome,
      ...(r.resumed ? ["resumed"] : []),
      ...(r.model_switches > 0 ? ["fallback"] : []),
      ...(r.compactions > 0 ? ["compacted"] : []),
      ...(r.cost_unreported ? ["cost not reported"] : []),
    ];
    rows.push([`@${r.handle}`, String(r.run), r.model ?? "-", ...tokens(r, r.prompt_last), seconds(r.duration_ms), notes.join(", ")]);
  }
  if (l.members.length > 1) {
    for (const m of l.members) rows.push([`@${m.handle}`, "all", m.model ?? "-", ...tokens(m, m.prompt_last), seconds(m.duration_ms), `${m.runs} run${m.runs === 1 ? "" : "s"}`]);
  }
  const t = l.total;
  const odd = [
    ...(t.running > 0 ? [`${t.running} running`] : []),
    ...(t.errors > 0 ? [`${t.errors} failed`] : []),
    ...(t.interrupted > 0 ? [`${t.interrupted} interrupted`] : []),
    ...(t.held > 0 ? [`${t.held} held`] : []),
    ...(t.resumed > 0 ? [`${t.resumed} resumed`] : []),
    ...(t.cost_unreported > 0 ? [`${t.cost_unreported} with cost not reported`] : []),
  ];
  rows.push([formatBoardId(l.board), "all", "", ...tokens(t, null), seconds(t.duration_ms), [`${t.runs} run${t.runs === 1 ? "" : "s"}`, ...odd].join(", ")]);
  const numeric = new Set([1, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]);
  const width = head.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  const table = rows.map((r) => r.map((c, i) => (numeric.has(i) ? c.padStart(width[i]!) : c.padEnd(width[i]!))).join("  ").trimEnd());
  // The largest prompt each member was given, where it is more than the last: a compaction made it small again.
  const peaks = l.members.filter((m) => m.prompt_max > m.prompt_last).map((m) => `@${m.handle} ${thousands(m.prompt_max)}`);
  return [...table, ...(peaks.length > 0 ? [`largest prompt: ${peaks.join("; ")}`] : []), `shell: ${thousands(t.shell_calls)} commands; ${thousands(t.shell_reads)} only read or search; ${thousands(t.shell_cd)} start with cd; ${thousands(t.shell_long)} ran over 60 s; ${thousands(t.shell_repeats)} repeat an earlier one`];
}

/** `daemon board cost`: where a board's tokens, money and time went. */
export async function boardCost(paths: StatePaths, opts: { board: BoardId; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { ledger } = await client.call("board.cost", { board: opts.board });
    if (opts.json) output.out(JSON.stringify(ledger));
    else for (const line of renderLedger(ledger)) output.out(line);
    return 0;
  });
}

/** How many boards and days the usage report prints; `--json` has them all. */
const USAGE_BOARDS = 10;
const USAGE_DAYS = 14;

/** `YYYY-MM-DD` in local time. */
function localDay(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}

/** The start of the local day `days - 1` days before today: `--days 1` is today. So many days that it is before 1970: 0, everything. */
export function sinceDays(days: number, now = Date.now()): number {
  const d = new Date(now);
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  const at = d.getTime();
  return Number.isFinite(at) && at > 0 ? at : 0;
}

/** The share of `part` in `whole` as `12.3%`; `-` of nothing. */
const share = (part: number, whole: number): string => (whole === 0 ? "-" : `${((100 * part) / whole).toFixed(1)}%`);

/** Rows as a table: the first column to the left, the rest to the right. */
function columns(rows: string[][]): string[] {
  const width = rows[0]!.map((_, i) => Math.max(...rows.map((r) => r[i]!.length)));
  return rows.map((r) => r.map((c, i) => (i === 0 ? c.padEnd(width[i]!) : c.padStart(width[i]!))).join("  ").trimEnd());
}

/**
 * The usage report as text: one line that sums it up, then a table by driver, by model, by board
 * (the costliest) and by day (the newest), and how much of the input the prompt cache gave by the
 * time since the member's call before.
 */
export function renderUsage(u: UsageReport): string[] {
  const t = u.total;
  const span = u.since_ms === null ? "of all time" : `since ${localDay(u.since_ms)}`;
  const s = (n: number, word: string): string => `${thousands(n)} ${word}${n === 1 ? "" : "s"}`;
  const out = [`usage ${span}: ${s(u.boards, "board")}, ${s(t.runs, "run")}, ${s(t.calls, "model call")}, ${dollars(t.cost_usd_micros)}`];
  if (t.runs === 0) return out;

  type Totals = UsageReport["total"];
  const cells = (r: Totals): string[] => [
    thousands(r.runs),
    thousands(r.calls),
    thousands(r.input),
    thousands(r.cache_write),
    thousands(r.cache_read),
    thousands(r.output),
    dollars(r.cost_usd_micros),
    share(r.cache_read, r.input + r.cache_write + r.cache_read),
  ];
  const table = (name: string, rows: [string, Totals][]): void => {
    out.push("", ...columns([[name, "runs", "calls", "input", "cache write", "cache read", "output", "cost", "from cache"], ...rows.map(([label, r]) => [label, ...cells(r)])]));
  };
  table("driver", u.by_driver.map((r) => [r.driver, r]));
  table("model", u.by_model.map((r) => [r.model, r]));
  table("board", u.by_board.slice(0, USAGE_BOARDS).map((r) => [oneLine(`${formatBoardId(r.board)} ${r.title ?? ""}`, 40), r]));
  if (u.by_board.length > USAGE_BOARDS) out.push(`(the ${USAGE_BOARDS} boards that cost most, of ${u.by_board.length})`);
  table("day", u.by_day.slice(-USAGE_DAYS).map((r) => [r.day, r]));
  if (u.by_day.length > USAGE_DAYS) out.push(`(the last ${USAGE_DAYS} days with a run, of ${u.by_day.length})`);
  const causes: Record<UsageReport["by_cause"][number]["cause"], string> = {
    human: "a post of the human",
    member: "a post of a member",
    system: "a post of the daemon",
    resumed: "an interrupted run",
  };
  table("run started by", u.by_cause.map((r) => [causes[r.cause], r]));

  const idle: [string, UsageReport["idle"]["first"]][] = [
    ["a member's first call", u.idle.first],
    ["up to 5 minutes", u.idle.within_5m],
    ["5 to 60 minutes", u.idle.within_1h],
    ["over 60 minutes", u.idle.over_1h],
  ];
  out.push(
    "",
    ...columns([
      // "written": what these calls put into the cache. Large after a pause: the cache had
      // expired, and the whole conversation was written again.
      ["time since the member's call before", "calls", "read", "written", "from cache"],
      ...idle.map(([label, i]) => [label, thousands(i.calls), thousands(i.input_side), thousands(i.cache_write), share(i.cache_read, i.input_side)]),
    ]),
  );
  return out;
}

/** `daemon board usage`: where the tokens and the money went over every board. */
export async function boardUsage(paths: StatePaths, opts: { days?: number; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { usage } = await client.call("board.usage", opts.days !== undefined ? { since_ms: sinceDays(opts.days) } : {});
    if (opts.json) output.out(JSON.stringify(usage));
    else for (const line of renderUsage(usage)) output.out(line);
    return 0;
  });
}

/**
 * `daemon board export`: the whole board as one Markdown document (`export.ts`), on standard output
 * or in the file `out`. The file is made with mode 0600; one that is there is replaced only with
 * `force`, and without it nothing is written and the exit code is 1. An archived board is exported
 * as any other.
 */
export async function boardExport(paths: StatePaths, opts: { board: BoardId; out?: string; force: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    // The ledger first: every member it names is then in the events read after it.
    const { ledger } = await client.call("board.cost", { board: opts.board });
    const events: BoardEnvelope[] = [];
    let after = 0;
    for (;;) {
      const page = (await client.call("board.events", { board: opts.board, after_seq: after, limit: 500 })).events;
      if (page.length === 0) break;
      for (const raw of page) {
        after = raw.seq;
        // An event of a type this build does not know is skipped, as the daemon's own read of the log skips it.
        const parsed = BoardEventSchema.safeParse(raw.event);
        if (parsed.success) events.push({ board: raw.board, seq: raw.seq, at_ms: raw.at_ms, event: parsed.data });
      }
    }
    const text = renderBoardExport({ events, ledger });
    if (opts.out === undefined) {
      output.out(text);
      return 0;
    }
    try {
      const fd = openSync(opts.out, opts.force ? "w" : "wx", 0o600);
      try {
        // A file that was there keeps its mode when it is opened: set it before anything is written.
        // Not on a device such as /dev/null, whose mode is not this command's to change.
        if (fstatSync(fd).isFile()) fchmodSync(fd, 0o600);
        writeFileSync(fd, `${text}\n`);
      } finally {
        closeSync(fd);
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") {
        output.err(`daemon board export: ${opts.out} exists; give --force to replace it`);
        return 1;
      }
      output.err(`daemon board export: cannot write ${opts.out}: ${describeError(err)}`);
      return 1;
    }
    const posts = events.filter((e) => e.event.type === "posted").length;
    output.out(`${formatBoardId(opts.board)} exported to ${opts.out}: ${posts} post${posts === 1 ? "" : "s"}`);
    return 0;
  });
}

/** `1 run`, `2 runs`. */
const plural = (n: number, one: string): string => `${thousands(n)} ${one}${n === 1 ? "" : "s"}`;

/** A time as the recap and a search result say it: local, "2026-12-25 07:42". */
function localTime(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/**
 * The recap as text: one block per board (its id, state now and title, then one line per kind of
 * fact that has a count above 0, the last post of a member and the daemon's `[health]` and
 * `[budget]` posts), and a last line with the sums. With no board in the window, one line says so.
 */
export function renderRecap(r: Recap, opts: { hours: number; board?: BoardId }): string[] {
  const window = `the last ${opts.hours} ${opts.hours === 1 ? "hour" : "hours"}`;
  if (r.boards.length === 0) return [`nothing happened on ${opts.board !== undefined ? formatBoardId(opts.board) : "any board"} in ${window}`];
  const lines: string[] = [];
  for (const b of r.boards) {
    lines.push(`${formatBoardId(b.board)}  ${b.state}  ${b.title ?? ""}`.trimEnd());
    if (b.posts.you + b.posts.members + b.posts.system > 0) lines.push(`  posts: ${b.posts.you} by you, ${b.posts.members} by members, ${b.posts.system} by the daemon`);
    const ends = (["done", "error", "interrupted", "held"] as const).filter((k) => b.runs[k] > 0).map((k) => `${b.runs[k]} ${k}`);
    if (b.runs.started > 0 || ends.length > 0) lines.push(`  runs: ${b.runs.started} started; ended: ${ends.length > 0 ? ends.join(", ") : "none"}`);
    if (b.calls > 0 || b.cost_usd_micros > 0) lines.push(`  model: ${plural(b.calls, "call")}, ${thousands(b.tokens_in)} tokens in, ${thousands(b.tokens_out)} out, ${dollars(b.cost_usd_micros)}`);
    if (b.jobs.ended > 0) lines.push(`  jobs: ${b.jobs.ended} ended, ${b.jobs.failed} with a non-zero exit code, ${b.jobs.timed_out} stopped at their time limit`);
    const made = [
      ...(b.members.added + b.members.retired > 0 ? [`members: ${b.members.added} added, ${b.members.retired} retired`] : []),
      ...(b.threads > 0 ? [`threads: ${b.threads} created`] : []),
    ];
    if (made.length > 0) lines.push(`  ${made.join("; ")}`);
    if (b.last_post !== null) lines.push(`  last post: ${localTime(b.last_post.at_ms)} @${b.last_post.author} in #${b.last_post.slug}: ${b.last_post.text}`);
    for (const a of b.alerts) lines.push(`  ${localTime(a.at_ms)} in #${a.slug}: ${a.text}`);
    lines.push("");
  }
  lines.push(`total: ${plural(r.boards.length, "board")}, ${plural(r.total.runs, "run")} started, ${plural(r.total.calls, "model call")}, ${dollars(r.total.cost_usd_micros)}`);
  return lines;
}

/** `daemon recap`: what the boards did in the last `hours`, read from the logs. */
export async function boardsRecap(paths: StatePaths, opts: { hours: number; board?: BoardId; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const since_ms = Date.now() - Math.round(opts.hours * 3_600_000);
    const recap = await client.call("board.recap", { since_ms, ...(opts.board !== undefined ? { board: opts.board } : {}) });
    if (opts.json) output.out(JSON.stringify(recap));
    else for (const line of renderRecap(recap, opts)) output.out(line);
    return 0;
  });
}

const size = (bytes: number | null): string => (bytes === null ? "-" : bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`);

/** What merging a branch would do, on one line. */
export function mergeLine(c: NonNullable<Result<"board.branches">["branches"][number]["merge_check"]>): string {
  if (c.state === "clean") return "merges cleanly";
  if (c.state === "unknown") return `merge not checked: ${oneLine(c.reason, 200)}`;
  if (c.files.length === 0) return "would conflict; git names no file";
  return `would conflict in ${c.files.length + c.files_more} file(s): ${c.files.map(pathText).join(", ")}${c.files_more > 0 ? ` and ${c.files_more} more` : ""}`;
}

/** `daemon board branches`: each worktree and branch of the board's members that is still there, and how to merge it. */
export async function boardBranches(paths: StatePaths, opts: { board: BoardId; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { branches, checking } = await client.call("board.branches", { board: opts.board });
    if (opts.json) {
      output.out(JSON.stringify(branches));
      return 0;
    }
    if (branches.length === 0) output.out(`${formatBoardId(opts.board)}: no member's worktree or branch is left`);
    for (const b of branches) {
      const work = [
        b.ahead > 0 ? `${b.ahead} commit(s) not in ${b.target}` : `nothing to merge into ${b.target}`,
        ...(b.uncommitted > 0 ? [`${b.uncommitted} file(s) not committed`] : []),
        ...(b.path === null ? ["worktree gone"] : [size(b.bytes)]),
      ];
      output.out(`@${b.handle}${b.retired ? " (retired)" : ""}  ${b.branch}  ${work.join(", ")}`);
      if (b.path !== null) output.out(`    ${b.path}`);
      if (b.merge !== null) output.out(`    ${b.merge}`);
      if (b.merge_check) output.out(`    ${mergeLine(b.merge_check)}`);
      if (b.check) output.out(`    ${checkLine(b.check)}`);
      if (b.retired && b.ahead === 0 && b.uncommitted === 0) output.out("    merged and clean: the next retire or daemon start removes it");
    }
    if (checking) output.out(`a check is running: ${checking}`);
    return 0;
  });
}

type BranchCheck = NonNullable<Result<"board.branches">["branches"][number]["check"]>;

/** What the board's last check said of one branch, in a line. */
export function checkLine(c: BranchCheck): string {
  const how = c.passed ? "passed" : c.ended === "exited" ? `failed (exit ${String(c.exit_code)})` : c.ended === "not_run" ? "not run" : `failed (${c.ended.replaceAll("_", " ")})`;
  const notes = [
    ...(c.uncommitted > 0 ? [`ran with ${c.uncommitted} uncommitted file(s), which a merge would not have`] : []),
    ...(c.stale ? ["the branch has changed since: check again"] : []),
  ];
  return `check ${how} in ${seconds(c.ms)}: ${c.command}${notes.length > 0 ? ` (${notes.join("; ")})` : ""}`;
}

/** `daemon board merge`: has the daemon merge a member's branch into the branch the main checkout is on. */
export async function boardMerge(paths: StatePaths, opts: { board: BoardId; handle: string }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("board.merge", { board: opts.board, handle: opts.handle });
    output.out(`merged ${r.branch} into ${r.target}${r.head !== "" ? `, now at ${r.head.slice(0, 7)}` : ""}`);
    return 0;
  });
}

/** `daemon board recipe`: shows a board's recipe, sets it or takes it away (null). */
export async function boardRecipe(paths: StatePaths, opts: { board: BoardId; recipe?: Recipe | null }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { board } =
      opts.recipe === undefined ? await client.call("board.get", { board: opts.board, posts: 0 }) : await client.call("board.recipe", { board: opts.board, recipe: opts.recipe });
    output.out(`${formatBoardId(board.id)} ${board.recipe === null ? "has no recipe" : `recipe ${board.recipe}`}`);
    return 0;
  });
}

/**
 * `daemon board check`: starts a check of the branches and waits for its end, then says how each
 * branch did. Exit 0 when at least one passed, 1 when none did or the check was cut.
 */
export async function boardCheck(paths: StatePaths, opts: { board: BoardId; command: string; timeoutS?: number }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    // Results older than this are an earlier check's (the CLI and the daemon are on one machine, so one clock).
    const from = Date.now() - 1;
    const started = await client.call("board.check", { board: opts.board, command: opts.command, ...(opts.timeoutS !== undefined ? { timeout_ms: opts.timeoutS * 1000 } : {}) });
    output.err(`checking ${started.handles.map((h) => `@${h}`).join(", ")}`);
    for (;;) {
      await delay(500);
      const { branches, checking } = await client.call("board.branches", { board: opts.board });
      if (checking) continue;
      const checked = branches.filter((b) => b.check != null && started.handles.includes(b.handle) && b.check.at_ms >= from);
      // No result though it ended: the daemon was restarted while it ran.
      if (checked.length === 0) {
        output.err("the check was interrupted and has no results; run it again");
        return 1;
      }
      for (const b of checked) output.out(`@${b.handle}  ${b.branch}  ${checkLine(b.check!)}`);
      return checked.some((b) => b.check!.passed) ? 0 : 1;
    }
  });
}

const STATE_LETTERS = { added: "A", changed: "M", deleted: "D", renamed: "R" } as const;

/** A path on one line: one that holds a newline or another control character is quoted. */
const pathText = (path: string): string => (/[\x00-\x1f\x7f]/.test(path) ? JSON.stringify(path) : path);

/** Said when the member switched its worktree away from its branch: what follows is the worktree's. */
const elsewhereLines = (c: { branch: string; elsewhere: string | null }): string[] =>
  c.elsewhere === null ? [] : [`the worktree is on ${oneLine(c.elsewhere)}, not on ${c.branch}: this is what the worktree holds, and merging ${c.branch} does not bring it`];

/** A changed file on one line: its state's letter, its line counts and its path. */
function changedFile(f: Pick<Result<"board.changes">["files"][number], "path" | "from" | "state" | "added" | "removed">): string {
  // A file with no count of its own lines, but with one of those removed, is too large to count.
  const lines = f.added !== null ? `+${f.added} -${f.removed ?? 0}` : f.removed === null ? "binary" : "not counted";
  return `${STATE_LETTERS[f.state]}  ${lines}  ${f.from !== undefined ? `${pathText(f.from)} -> ` : ""}${pathText(f.path)}`;
}

/** `daemon board changes`, as lines: the branch, its commits, its files and the totals. */
export function renderChanges(c: Result<"board.changes">): string[] {
  const head = `@${c.handle}  ${c.branch}`;
  const elsewhere = elsewhereLines(c);
  if (c.commits.length === 0 && c.files.length === 0) return [`${head}  nothing differs from ${c.target}`, ...elsewhere];
  const out = [`${head}  into ${c.target}`, ...elsewhere];
  if (c.commits.length > 0) out.push("commits:");
  for (const k of c.commits) out.push(`  ${k.sha.slice(0, 7)}  ${localDay(k.at_ms)}  ${oneLine(k.subject)}`);
  if (c.commits_more > 0) out.push(`  and ${c.commits_more} more commit(s)`);
  if (c.files.length > 0) out.push("files:");
  for (const f of c.files) out.push(`  ${changedFile(f)}${f.uncommitted ? "  (uncommitted)" : ""}`);
  if (c.files_more > 0) out.push(`  and ${c.files_more} more file(s)`);
  const sum = (key: "added" | "removed"): number => c.files.reduce((n, f) => n + (f[key] ?? 0), 0);
  const uncommitted = c.files.filter((f) => f.uncommitted).length;
  // The lines and the marks are known only of the files that are listed.
  const files = `${c.files.length + c.files_more} file(s)${c.files_more > 0 ? `; of the ${c.files.length} listed` : ""}`;
  out.push(`${c.commits.length + c.commits_more} commit(s), ${files}: +${sum("added")} -${sum("removed")}, ${uncommitted} with uncommitted changes`);
  return out;
}

/** `daemon board changes`: the commits and files of one member's branch and worktree that its target does not have. */
export async function boardChanges(paths: StatePaths, opts: { board: BoardId; handle: string; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const changes = await client.call("board.changes", { board: opts.board, handle: opts.handle });
    if (opts.json) output.out(JSON.stringify(changes));
    else for (const line of renderChanges(changes)) output.out(line);
    return 0;
  });
}

/** What a diff's line starts with, in a unified diff. */
const DIFF_SIGNS = { context: " ", added: "+", removed: "-", note: "\\ " } as const;

/** `daemon board diff`, as lines: the file, then its hunks as a unified diff. */
export function renderDiff(d: Result<"board.diff">): string[] {
  const count = (kind: "added" | "removed"): number => d.hunks.reduce((n, k) => n + k.lines.filter((l) => l.kind === kind).length, 0);
  // Of a diff that was cut the lines shown are not all the file's, so they are not counted: the
  // sum would read as the file's, beside the one `daemon board changes` prints.
  const counts = d.binary ? { added: null, removed: null } : d.cut ? { added: null, removed: 0 } : { added: count("added"), removed: count("removed") };
  return [
    changedFile({ path: d.path, from: d.from, state: d.state, ...counts }),
    ...elsewhereLines(d),
    ...(d.binary ? ["(binary)"] : []),
    ...d.hunks.flatMap((k) => [k.header, ...k.lines.map((l) => `${DIFF_SIGNS[l.kind]}${l.text}`)]),
    ...(d.cut ? ["(cut: the diff is longer)"] : []),
  ];
}

/** `daemon board diff`: one file's diff on a member's branch and worktree. */
export async function boardDiff(paths: StatePaths, opts: { board: BoardId; handle: string; path: string; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const diff = await client.call("board.diff", { board: opts.board, handle: opts.handle, path: opts.path });
    if (opts.json) output.out(JSON.stringify(diff));
    else for (const line of renderDiff(diff)) output.out(line);
    return 0;
  });
}

/** `daemon board budget`: shows a board's budget, sets it (`usdMicros`) or removes it (null). */
export async function boardBudget(paths: StatePaths, opts: { board: BoardId; usdMicros?: number | null }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { board } =
      opts.usdMicros === undefined
        ? await client.call("board.get", { board: opts.board, posts: 0 })
        : await client.call("board.budget", { board: opts.board, usd_micros: opts.usdMicros });
    const b = board.budget;
    output.out(`${formatBoardId(board.id)} ${b === null ? "has no budget" : `budget ${dollars(b.limit_usd_micros)}, spent ${dollars(b.spent_usd_micros)}${b.held ? ": reached, so no new run starts" : ""}`}`);
    return 0;
  });
}

/** Archives a board (`restore: false`) or brings one back. */
export async function boardArchive(paths: StatePaths, opts: { board: BoardId; restore: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { board } = await client.call(opts.restore ? "board.restore" : "board.archive", { board: opts.board });
    output.out(`${formatBoardId(board.id)} ${board.archived ? "archived: its runs are stopped and it is hidden from board list" : "restored"}`);
    return 0;
  });
}

export async function boardShow(
  paths: StatePaths,
  opts: { board: BoardId; json: boolean; posts: number },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("board.get", { board: opts.board, posts: opts.posts });
    if (opts.json) {
      output.out(JSON.stringify(r));
      return 0;
    }
    output.out(`${formatBoardId(r.board.id)} ${r.board.title ?? ""}`.trim());
    output.out(`cwd: ${r.board.cwd}`);
    output.out(`head seq: ${r.board.head_seq}`);
    output.out("threads:");
    for (const t of r.threads) {
      const who = t.participants === "all" ? "everyone" : t.participants.map((h) => `@${h}`).join(" ");
      output.out(`  #${t.slug} (t${t.id}): ${who}`);
    }
    output.out("members:");
    for (const m of r.members) {
      const model = typeof m.options["model"] === "string" ? ` ${m.options["model"]}` : "";
      const owner = m.owner !== null ? ` owner @${m.owner}` : "";
      output.out(`  @${m.handle} ${m.permission} ${String(m.status.state)}${model}${owner} cursor ${m.board_cursor}`);
    }
    const slugs = new Map(r.threads.map((t) => [t.id, t.slug]));
    output.out(`posts (newest ${r.posts.length}):`);
    for (const p of r.posts) {
      output.out(renderBoardEvent({ seq: p.seq, event: { type: "posted", ...p } }, slugs));
    }
    return 0;
  });
}

export async function boardPost(
  paths: StatePaths,
  opts: { board: BoardId; thread: string; wake?: string[]; text: string; pinned?: boolean; supersedes?: number },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("board.post", {
      board: opts.board,
      thread: opts.thread,
      body: opts.text,
      ...(opts.wake !== undefined ? { wake: opts.wake } : {}),
      ...(opts.pinned === true ? { pinned: true } : {}),
      ...(opts.supersedes !== undefined ? { supersedes: opts.supersedes } : {}),
    });
    const woke = r.woke.length > 0 ? r.woke.map((h) => `@${h}`).join(" ") : "nobody";
    const pinned = opts.pinned === true ? ", pinned" : "";
    const replaces = opts.supersedes !== undefined ? `; #${opts.supersedes} is superseded` : "";
    output.out(`#${r.seq} posted in t${r.thread}${pinned}${replaces}; woke ${woke}`);
    return 0;
  });
}

/** What `--since <days>` starts at: the start of the local day `days - 1` days ago, so 1 is today. Undefined: before any date. */
function sinceMs(days: number): number | undefined {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() - (days - 1));
  return Number.isNaN(d.getTime()) ? undefined : d.getTime();
}

/**
 * `daemon search`: the posts whose body contains the text, newest first, one line each: the board
 * and its title, the post's seq, thread and author, when it was posted, and the body around the
 * first match. A last line says how many more match than were asked for.
 */
export async function boardSearch(
  paths: StatePaths,
  opts: { text: string; board?: BoardId; author?: string; sinceDays?: number; limit: number; all: boolean; json: boolean },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const since = opts.sinceDays !== undefined ? sinceMs(opts.sinceDays) : undefined;
    const { results, total } = await client.call("board.search", {
      text: opts.text,
      limit: opts.limit,
      all: opts.all,
      ...(opts.board !== undefined ? { board: opts.board } : {}),
      ...(opts.author !== undefined ? { author: opts.author } : {}),
      ...(since !== undefined ? { since_ms: since } : {}),
    });
    if (opts.json) {
      output.out(JSON.stringify(results));
      return 0;
    }
    if (results.length === 0) output.out("no post matches");
    for (const r of results) {
      const mark = r.superseded_by !== null ? ` · superseded by #${r.superseded_by}` : "";
      output.out(`${`${formatBoardId(r.board)} ${r.board_title ?? ""}`.trim()}  #${r.seq} [#${r.thread_slug}] @${r.author}${mark}  ${localTime(r.at_ms)}  ${r.snippet}`);
    }
    const more = total - results.length;
    if (more > 0) output.out(`(${more} more match: narrow the search, or raise --limit up to ${SEARCH_LIMIT_MAX})`);
    return 0;
  });
}

/**
 * `daemon post --in|--at|--every`: sets a later post, which the daemon makes for the human at
 * `dueMs` and, with `everyMs`, again at every interval after that. It prints the later post's
 * number and its first time.
 */
export async function postLater(
  paths: StatePaths,
  opts: { board: BoardId; thread: string; wake?: string[]; text: string; dueMs: number; everyMs: number | null },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("board.later", {
      board: opts.board,
      thread: opts.thread,
      body: opts.text,
      due_ms: opts.dueMs,
      ...(opts.wake !== undefined ? { wake: opts.wake } : {}),
      ...(opts.everyMs !== null ? { every_ms: opts.everyMs } : {}),
    });
    output.out(laterLine(opts.board, r.later, r.due_ms, opts.everyMs));
    return 0;
  });
}

/** `daemon later`: the open later posts of one board, or of every board that is not archived, soonest first. */
export async function laterList(paths: StatePaths, opts: { board?: BoardId; json: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { laters } = await client.call("board.laters", opts.board !== undefined ? { board: opts.board } : {});
    if (opts.json) {
      output.out(JSON.stringify(laters));
      return 0;
    }
    if (laters.length === 0) output.out("no later posts");
    for (const l of laters) {
      const to = l.wake.length > 0 ? ` -> ${handles(l.wake)}` : "";
      output.out(`${laterLine(l.board, l.later, l.due_ms, l.every_ms)}  [#${l.slug}]${to}  ${oneLine(l.body, 80)}`);
    }
    return 0;
  });
}

/** `daemon later cancel`: cancels one open later post. A refusal is the board's, and says which later post it is. */
export async function laterCancel(paths: StatePaths, opts: { board: BoardId; later: number }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    await client.call("board.later_cancel", { board: opts.board, later: opts.later });
    output.out(`later ${opts.later} on ${formatBoardId(opts.board)} cancelled`);
    return 0;
  });
}

/** What `daemon board thread` sends: the `thread` tool's arguments, as the human gives them. */
export type ThreadCommand =
  | { action: "new"; slug: string; title?: string; participants: string[] | "all" }
  | { action: "rename"; thread: string; title?: string }
  | { action: "archive"; thread: string; archived: boolean };

/**
 * `daemon board thread new|rename|archive`: the human makes, renames or archives a thread with the
 * `thread` tool's rules and messages. It prints the tool's reply; a refusal is the board's.
 */
export async function boardThread(paths: StatePaths, opts: { board: BoardId } & ThreadCommand, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("board.thread", opts);
    output.out(r.text);
    return 0;
  });
}

/** `daemon board pin` and `unpin`: the human pins a post into the board's dossier, or takes it out. */
export async function boardPin(paths: StatePaths, opts: { board: BoardId; seq: number; pinned: boolean }, output: Output): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const r = await client.call("board.pin", { board: opts.board, seq: opts.seq, pinned: opts.pinned });
    output.out(`#${r.target} ${r.pinned ? "pinned: every member is given it" : "unpinned"}`);
    return 0;
  });
}

export async function memberAdd(
  paths: StatePaths,
  opts: { board: BoardId; handle: string; lead: boolean; model?: string; owner?: string; worktree?: boolean; repo?: string; driver?: "daemon" | "claude"; desktop?: boolean },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { member } = await client.call("member.add", {
      board: opts.board,
      handle: opts.handle,
      permission: opts.lead ? "orchestrator" : "worker",
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      ...(opts.driver !== undefined ? { driver: opts.driver } : {}),
      ...(opts.owner !== undefined ? { owner: opts.owner } : {}),
      ...(opts.worktree === true ? { workspace: "worktree" as const } : {}),
      ...(opts.repo !== undefined ? { repo: opts.repo } : {}),
      ...(opts.desktop === true ? { desktop: true } : {}),
    });
    output.out(`@${member.handle} added (${member.permission})${opts.worktree === true ? `, working in ${member.cwd}` : ""}`);
    return 0;
  });
}

export async function memberRetire(
  paths: StatePaths,
  opts: { board: BoardId; handle: string },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    const { retired } = await client.call("member.retire", { board: opts.board, handle: opts.handle });
    output.out(retired.length > 0 ? `retired ${retired.map((h) => `@${h}`).join(", ")}` : "already retired");
    return 0;
  });
}

/**
 * `daemon board wait`: returns once no member of the board is working and none has a run still to
 * come (`due`: a wake by agent posts is held back for up to 8 s, and a spawned worker's brief is
 * such a post), seen three times in a row, 200 ms apart. A job in the background is not counted:
 * its end wakes its member later. Exit 1 on timeout.
 */
export async function boardWait(
  paths: StatePaths,
  opts: { board: BoardId; timeoutMs: number },
  output: Output,
): Promise<number> {
  return withDaemon(paths, output, 2, async ({ client }) => {
    // On the monotonic clock: a change of the wall clock neither ends the wait early nor makes it longer.
    const end = performance.now() + opts.timeoutMs;
    let quiet = 0;
    for (;;) {
      const { board } = await client.call("board.get", { board: opts.board, posts: 0 });
      quiet = board.working === 0 && board.due === 0 ? quiet + 1 : 0;
      if (quiet >= 3) {
        const waiting = board.budget?.waiting ?? 0;
        if (waiting === 0) return 0;
        output.err(`${formatBoardId(opts.board)}: held at its budget, with work waiting for ${waiting} member(s); see daemon board budget ${formatBoardId(opts.board)}`);
        return 1;
      }
      if (performance.now() > end) {
        output.err(`${formatBoardId(opts.board)}: still working after ${Math.round(opts.timeoutMs / 1000)} s`);
        return 1;
      }
      await delay(200);
    }
  });
}

/**
 * Follows a board's events (`watch`) or one member's trace (`trace --follow`) until interrupted.
 * Without follow, prints what is stored and exits.
 */
export async function followLog(
  paths: StatePaths,
  opts: { board: BoardId; handle?: string; after: number; json: boolean; follow: boolean },
  output: Output,
): Promise<number> {
  const slugs = new Map<number, string>([
    [1, "main"],
    [2, "general"],
  ]);
  const print = (raw: Raw): void => {
    if (opts.json) {
      const { subscription: _s, ...env } = raw;
      output.out(JSON.stringify(env));
    } else {
      output.out(opts.handle === undefined ? renderBoardEvent(raw, slugs) : renderTraceEvent(raw));
    }
  };

  if (!opts.follow) {
    return withDaemon(paths, output, 2, async ({ client }) => {
      let after = opts.after;
      for (;;) {
        const { events } =
          opts.handle === undefined
            ? await client.call("board.events", { board: opts.board, after_seq: after, limit: 500 })
            : await client.call("trace.events", { board: opts.board, handle: opts.handle, after_seq: after, limit: 500 });
        if (events.length === 0) return 0;
        for (const e of events) {
          print(e as Raw);
          after = e.seq;
        }
      }
    });
  }

  const method = opts.handle === undefined ? notify.BOARD_EVENT : notify.TRACE_EVENT;
  let session;
  try {
    session = await connectDaemon(paths, (m, params) => {
      if (m === method) print(params as Raw);
    });
  } catch (err) {
    if (err instanceof NoDaemon) {
      output.err(NO_DAEMON_MESSAGE);
      return 2;
    }
    output.err(`daemon: cannot reach the daemon: ${describeError(err)}`);
    return 2;
  }
  const { client } = session;
  try {
    if (opts.handle === undefined) await client.call("board.subscribe", { board: opts.board, after_seq: opts.after });
    else await client.call("trace.subscribe", { board: opts.board, handle: opts.handle, after_seq: opts.after });
  } catch (err) {
    output.err(describeError(err));
    client.close();
    return 1;
  }
  return new Promise<number>((resolve) => {
    client.onClose(() => {
      output.err("daemon: the daemon closed the connection");
      resolve(2);
    });
  });
}

/** Why a member's board-tool call could not even be asked. */
class CannotAsk extends Error {}

/** One call as the run's member, through the daemon's network door. */
async function askAsMember<T>(method: string, params: unknown): Promise<{ result?: T; error?: { message: string }; status: number }> {
  const url = process.env["DAEMON_URL"];
  const token = process.env["DAEMON_TOKEN"];
  if (url === undefined || token === undefined || url === "" || token === "") {
    throw new CannotAsk("this works only inside a member's run: DAEMON_URL and DAEMON_TOKEN are not set");
  }
  let res: Response;
  try {
    res = await fetch(`${url.replace(/\/$/, "")}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
  } catch (err) {
    throw new CannotAsk(`cannot reach the daemon at ${url}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (res.status === 401) throw new CannotAsk("the daemon refused the token: it is good only while this member's run lasts");
  const body = (await res.json().catch(() => null)) as { result?: T; error?: { message: string } } | null;
  return { ...(body?.result !== undefined ? { result: body.result } : {}), ...(body?.error !== undefined ? { error: body.error } : {}), status: res.status };
}

/** One board tool, as the run's member. */
async function callMemberTool(name: string, args: unknown): Promise<{ text: string; isError: boolean }> {
  const r = await askAsMember<{ text: string; is_error: boolean }>("member.tool", { name, args });
  if (r.result !== undefined) return { text: r.result.text, isError: r.result.is_error };
  if (r.error !== undefined) return { text: r.error.message, isError: true };
  throw new CannotAsk(`the daemon answered HTTP ${r.status}`);
}

/**
 * `daemon member-tool <tool> '<json>'`: one board tool, as the member whose run this is. It needs the
 * run's DAEMON_URL and DAEMON_TOKEN, which the daemon puts in every run's environment; Claude Code
 * members call it as `daemon-board`. `-` reads the JSON from stdin. Exit 0: done; 1: the board
 * refused or the tool failed; 2: it could not ask.
 */
export async function memberTool(opts: { name: string; args: string }, output: Output): Promise<number> {
  let text = opts.args;
  if (text === "-") {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
    text = Buffer.concat(chunks).toString("utf8");
  }
  let args: unknown;
  try {
    args = text.trim() === "" ? {} : JSON.parse(text);
  } catch {
    output.err(`the arguments are not JSON: ${text.slice(0, 200)}`);
    return 2;
  }
  try {
    const r = await callMemberTool(opts.name, args);
    if (r.isError) output.err(r.text);
    else output.out(r.text);
    return r.isError ? 1 : 0;
  } catch (err) {
    output.err(`member-tool: ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
}

