/**
 * Pure helpers for what the app shows: no DOM, no Tauri, so they are tested on their own.
 */
import type { AttentionItem } from "./api.ts";
import type { BoardInfo, BoardLedger, BranchChanges, BranchCheck, BranchView, ChangedFile, FileDiff, JobLog, JobView, LedgerRun, MergeCheck } from "./api.ts";

export type TraceLineKind = "run" | "context" | "model" | "call" | "result" | "error" | "note";

export interface TraceLine {
  kind: TraceLineKind;
  /** The short line. */
  text: string;
  /** The whole text, when the line is cut (shown on click). */
  full?: string;
  run?: number;
}

type Raw = Record<string, unknown>;

const NATIVE_PREFIX = "$daemon-native ";

export function oneLine(text: string, max = 160): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}

function call(code: string): { name: string; args: unknown } {
  if (!code.startsWith(NATIVE_PREFIX)) return { name: "js", args: code };
  try {
    const v = JSON.parse(code.slice(NATIVE_PREFIX.length)) as { name?: string; args?: unknown };
    return { name: String(v.name ?? "?"), args: v.args ?? {} };
  } catch {
    return { name: "?", args: code };
  }
}

/** One trace event as lines for the diary view. */
export function traceLines(event: Raw): TraceLine[] {
  const run = typeof event["run"] === "number" ? event["run"] : undefined;
  const at = (l: TraceLine): TraceLine => (run === undefined ? l : { ...l, run });
  switch (event["type"]) {
    case "run_started": {
      const t = (event["trigger"] ?? {}) as Raw;
      const how = t["kind"] === "resumed" ? "resumed after an interruption" : `woken by @${String(t["from"])}`;
      return [at({ kind: "run", text: `Run ${String(run)} started: ${how} (post #${String(t["seq"])})` })];
    }
    case "context": {
      const text = String(event["text"] ?? "");
      const kind = String(event["kind"]);
      // The end of a job the member started or joined: the daemon's message says it all.
      if (kind === "job_end") return [{ kind: "context", text: `Told that a job ended: ${oneLine(text, 120)}`, full: text }];
      const labels: Record<string, string> = {
        wake: "Read the new posts",
        claude_session: "Claude Code session",
        threads: "Read the board's threads",
        roster: "Read who is on the board",
      };
      const label = labels[kind] ?? `Read ${kind}`;
      return [{ kind: "context", text: `${label}: ${oneLine(text, 120)}`, full: text }];
    }
    case "assistant_message": {
      const out: TraceLine[] = [];
      for (const c of (event["content"] as Raw[] | undefined) ?? []) {
        if (c["type"] === "text" && String(c["text"]).trim() !== "") {
          const text = String(c["text"]);
          out.push(at({ kind: "model", text: oneLine(text), full: text }));
        } else if (c["type"] === "tool_call") {
          const { name, args } = call(String(c["code"]));
          const shown = typeof args === "string" ? args : JSON.stringify(args);
          out.push(at({ kind: "call", text: `→ ${name} ${oneLine(shown, 140)}`, full: shown }));
        }
      }
      return out.length > 0 ? out : [at({ kind: "model", text: "(empty reply)" })];
    }
    case "tool_result": {
      const text = ((event["content"] as Raw[] | undefined) ?? []).map((c) => String(c["text"] ?? "")).join("");
      const ok = event["is_error"] !== true;
      return [{ kind: ok ? "result" : "error", text: `${ok ? "←" : "✗"} ${oneLine(text, 140)} (${String(event["ms"])} ms)`, full: text }];
    }
    case "inbox": {
      // A job's end reaches a running member the same way a post does, in a row of its own.
      const text = String(event["text"]);
      const what = /^Job j\d+ has ended/.test(text) ? "A job ended mid-run" : "New posts arrived mid-run";
      return [at({ kind: "note", text: `${what}: ${oneLine(text, 120)}`, full: text })];
    }
    case "wake_sections": {
      // What it was given, by section: the sizes, and how the posts came.
      const p = (event["posts"] ?? {}) as Raw;
      const sections = ((event["sections"] as Raw[] | undefined) ?? []).map((x) => `${String(x["name"])}: ${String(x["bytes"])} bytes`).join("\n");
      const what = event["at"] === "inbox" ? "Given mid-run" : "Given at the start";
      const posts = `${String(p["bodies"])} posts in full, ${String(p["headlines"])} as headlines, ${String(p["noted"])} only counted`;
      return [at({ kind: "note", text: `${what}: ${String(event["bytes"])} bytes; ${posts}`, full: sections })];
    }
    case "compacted":
      return [at({ kind: "note", text: `Summarised its history (~${String(event["tokens_before"])} tokens)`, full: String(event["summary"]) })];
    case "claude_compacted":
      return [at({ kind: "note", text: `Claude Code compacted its session${event["tokens_before"] !== undefined ? ` (~${String(event["tokens_before"])} tokens)` : ""}; its next run is given everything again` })];
    case "model_switched":
      return [at({ kind: "note", text: `${String(event["from"])} failed; switched to ${String(event["to"])}`, full: String(event["error"]) })];
    case "retire_armed":
      return [at({ kind: "note", text: "Passed with retire: it retires when this run ends, unless new work for it arrives first" })];
    case "run_settled": {
      if (typeof event["held_through"] === "number") {
        const until = typeof event["held_until"] === "number" ? `until about ${clock(event["held_until"])}, or until` : "until";
        return [at({ kind: "error", text: `Run ${String(run)} stopped at a usage limit; on hold ${until} someone wakes it`, full: String(event["error"] ?? "") })];
      }
      const reason = String(event["reason"]);
      const err = event["error"] ? `: ${String(event["error"])}` : "";
      return [at({ kind: reason === "done" ? "run" : "error", text: `Run ${String(run)} ${reason === "done" ? "finished" : reason}${err}` })];
    }
    default:
      return [{ kind: "note", text: String(event["type"]) }];
  }
}

/** Dollars spent in these trace events (`cost_usd_micros` of model replies and summaries). */
export function costOf(events: readonly Raw[]): number {
  let micros = 0;
  for (const e of events) {
    if (e["type"] !== "assistant_message" && e["type"] !== "compacted") continue;
    const usage = (e["usage"] ?? {}) as Raw;
    if (typeof usage["cost_usd_micros"] === "number") micros += usage["cost_usd_micros"];
  }
  return micros / 1_000_000;
}

export function money(usd: number): string {
  return usd === 0 ? "$0" : usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

export function clock(ms: number, now = Date.now()): string {
  const d = new Date(ms);
  const time = d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  return Math.abs(now - ms) < 20 * 60 * 60 * 1000 ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
}

/** The member's model, as people say it: "claude/sonnet" → "Claude Code · sonnet". */
export function modelLabel(driver: string | null, model: unknown): string {
  const m = typeof model === "string" ? model : "default model";
  if (driver === "claude") return `Claude Code · ${m.replace(/^claude\//, "")}`;
  return m.replace(/^openrouter\//, "");
}

/** Who a post in this thread wakes by default: the lead in #main, nobody elsewhere. */
export function defaultWake(threadSlug: string, members: readonly { handle: string; permission: string; status: { state: string } }[]): string[] {
  if (threadSlug !== "main") return [];
  return members.filter((m) => m.permission === "orchestrator" && m.status.state !== "retired").map((m) => m.handle);
}

/**
 * Who an answer to a waiting post wakes: the thread's default, and the member that asked when it is
 * still on the board. A post of the daemon itself (`system`) has nobody to answer.
 */
export function replyWake(threadSlug: string, members: readonly { handle: string; permission: string; status: { state: string } }[], from: string): string[] {
  const wake = defaultWake(threadSlug, members);
  const asked = members.some((m) => m.handle === from && m.status.state !== "retired");
  return asked && !wake.includes(from) ? [...wake, from] : wake;
}

/** The steps of a path, for breadcrumbs: "/home/me/x" → "/", "home", "me", "x" (each with its full path). */
export function crumbs(path: string): { name: string; path: string }[] {
  const out = [{ name: "/", path: "/" }];
  let at = "";
  for (const part of path.split("/").filter((p) => p !== "")) {
    at += `/${part}`;
    out.push({ name: part, path: at });
  }
  return out;
}

/** Folders whose name contains the filter text, ignoring case. */
export function filterFolders<T extends { name: string }>(folders: readonly T[], filter: string): T[] {
  const f = filter.trim().toLowerCase();
  return f === "" ? [...folders] : folders.filter((x) => x.name.toLowerCase().includes(f));
}

/** The last step of a path: a board title suggestion. */
export function baseName(path: string): string {
  return path.split("/").filter((p) => p !== "").pop() ?? path;
}

/**
 * Multi-select in a list, like a file manager: Ctrl (or Cmd) toggles one item, Shift adds the run
 * from the anchor (the last item clicked) to this one. `order` is the list as shown.
 */
export function selectClick(selected: ReadonlySet<number>, order: readonly number[], id: number, mode: "toggle" | "range", anchor: number | null): Set<number> {
  const next = new Set(selected);
  if (mode === "range" && anchor !== null && order.includes(anchor) && order.includes(id)) {
    const [a, b] = [order.indexOf(anchor), order.indexOf(id)].sort((x, y) => x - y);
    for (const x of order.slice(a, b! + 1)) next.add(x);
    return next;
  }
  if (next.has(id)) next.delete(id);
  else next.add(id);
  return next;
}

// ------------------------------------------------------------ what waits for the human

/** How long ago, in the largest unit that fits: `just now`, `5 min ago`, `3 h ago`, `2 d ago`. The CLI's list says it the same way. */
export function ago(ms: number): string {
  const min = Math.floor(ms / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min} min ago`;
  const hours = Math.floor(min / 60);
  return hours < 48 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`;
}

/** One item of the "Waiting for you" list, in the parts its row shows. */
export interface AttentionLine {
  /** The board's title, or its id when it has none. */
  board: string;
  /** Who and where: "@w1 in #general"; for a hold, that the member is on hold and when it goes on by itself. */
  what: string;
  ago: string;
  /** The start of the post, or of what the provider said of the limit, on one line. */
  text: string;
}

/** An item as its row shows it. A hold's time is worded by `clock`, as the diary words it. */
export function attentionLine(item: AttentionItem, now: number): AttentionLine {
  let what = `@${item.from} in #${item.thread ?? "?"}`;
  if (item.kind === "hold") {
    what = `@${item.from} is on hold at a usage limit`;
    if (item.resumes_ms !== null) what += `, goes on by itself at ${clock(item.resumes_ms, now)}`;
  }
  return {
    board: item.title === null || item.title.trim() === "" ? `b${item.board}` : oneLine(item.title, 60),
    what,
    ago: ago(Math.max(0, now - item.at_ms)),
    text: oneLine(item.text, 120),
  };
}

/** How many things wait on each board, for the mark on its row in the board list. */
export function attentionByBoard(items: readonly AttentionItem[]): Map<number, number> {
  const out = new Map<number, number>();
  for (const i of items) out.set(i.board, (out.get(i.board) ?? 0) + 1);
  return out;
}

/** "1 thing waits for you", "3 things wait for you": the hover text of a count. */
export function attentionNote(n: number): string {
  return n === 1 ? "1 thing waits for you" : `${n} things wait for you`;
}

/** How many of the items are posts: what "Seen all" marks. With more than one it asks first. */
export function postsWaiting(items: readonly AttentionItem[]): number {
  return items.filter((i) => i.kind === "post").length;
}

/**
 * What "Seen all" sends: for each board, the seq of its last listed post, so a post that comes in
 * after the list was read stays. A hold is left out: it cannot be marked seen.
 */
export function seenThrough(items: readonly AttentionItem[]): { board: number; through: number }[] {
  const last = new Map<number, number>();
  for (const i of items) if (i.kind === "post") last.set(i.board, Math.max(last.get(i.board) ?? 0, i.seq));
  return [...last].map(([board, through]) => ({ board, through }));
}

/** The window's title: `(n) daemon` while n things wait, so a taskbar shows it; else the app's plain title. */
export function windowTitle(n: number, plain: string): string {
  return n > 0 ? `(${n}) daemon` : plain;
}

/** Tokens in these trace events: what the model read (fresh and cached) and wrote. Updated each step. */
export function tokensOf(events: readonly Raw[]): { read: number; written: number } {
  let read = 0;
  let written = 0;
  for (const e of events) {
    if (e["type"] !== "assistant_message" && e["type"] !== "compacted") continue;
    const u = (e["usage"] ?? {}) as Raw;
    const n = (k: string): number => (typeof u[k] === "number" ? (u[k] as number) : 0);
    read += n("input") + n("cache_read") + n("cache_write");
    written += n("output") + n("reasoning");
  }
  return { read, written };
}

/** 950, 12.3k, 4.1M. */
export function count(n: number): string {
  return n < 1000 ? String(n) : n < 1_000_000 ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k` : `${(n / 1_000_000).toFixed(1)}M`;
}

/** True while the last run in these events has started and not settled. */
export function runOpen(events: readonly Raw[]): boolean {
  let open = false;
  for (const e of events) {
    if (e["type"] === "run_started") open = true;
    else if (e["type"] === "run_settled") open = false;
  }
  return open;
}

/** What a member is doing now, for its card: its latest words and its latest tool call. */
export interface NowNote {
  /** The last thing it said, e.g. "Setup is done. Next I'm running the tests." */
  said: string | null;
  /** Its latest tool call, when made after those words: "→ shell {...}". */
  doing: string | null;
  /** Its latest run has started and not settled. */
  busy: boolean;
}

/**
 * Folds trace events (oldest first) into the "Now" note, starting from an earlier note so the app
 * reads only the new events on each refresh.
 */
export function nowNote(prev: NowNote | null, events: readonly Raw[]): NowNote | null {
  let note = prev;
  for (const e of events) {
    const base = note ?? { said: null, doing: null, busy: false };
    if (e["type"] === "run_started") note = { ...base, doing: null, busy: true };
    else if (e["type"] === "run_settled") note = { ...base, busy: false };
    else if (e["type"] === "assistant_message") {
      for (const c of (e["content"] as Raw[] | undefined) ?? []) {
        if (c["type"] === "text" && String(c["text"]).trim() !== "") note = { ...(note ?? base), said: String(c["text"]).trim(), doing: null };
        else if (c["type"] === "tool_call") {
          const { name, args } = call(String(c["code"]));
          note = { ...(note ?? base), doing: `→ ${name} ${oneLine(typeof args === "string" ? args : JSON.stringify(args), 120)}` };
        }
      }
    }
  }
  return note;
}

// ------------------------------------------------------------ the right column's tabs: cost and jobs

export type Tab = "members" | "cost" | "jobs" | "branches";

/** The tabs, in the order they are shown. */
export const TABS: readonly Tab[] = ["members", "cost", "jobs", "branches"];

/** A tab's label. The Jobs tab carries the number of running jobs when there are any. */
export function tabLabel(tab: Tab, runningJobs: number): string {
  if (tab === "jobs") return runningJobs > 0 ? `Jobs ${runningJobs}` : "Jobs";
  return tab === "cost" ? "Cost" : tab === "branches" ? "Branches" : "Members";
}

/** A time span in short words, rounded down: 0.4s, 12s, 4m 5s, 1h 12m, 2d 3h. */
export function duration(ms: number): string {
  if (ms < 10_000) return `${(Math.floor(Math.max(0, ms) / 100) / 10).toFixed(1)}s`;
  const s = Math.floor(ms / 1000);
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m ${s % 60}s`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86_400)}d ${Math.floor((s % 86_400) / 3600)}h`;
}

/** A part of a whole in whole percent, 0 to 100, rounded down: a bar's width. 0 when there is no whole. */
export function share(part: number, whole: number): number {
  return whole <= 0 ? 0 : Math.min(100, Math.max(0, Math.floor((part * 100) / whole)));
}

/** How many runs or jobs a tab lists; the rest are counted in a line under them. */
export const MOST_ROWS = 50;

/** The line under a list that was cut: "3 earlier runs". Null when nothing was left out. */
export function earlier(n: number, what: "run" | "job"): string | null {
  return n <= 0 ? null : `${count(n)} earlier ${what}${n === 1 ? "" : "s"}`;
}

export const usd = (micros: number): string => money(micros / 1_000_000);
export const some = (n: number, what: string): string => `${count(n)} ${what}${n === 1 ? "" : "s"}`;

/** The tokens the model read, exact and by kind: a hover text. */
export function readParts(t: { input: number; cache_read: number; cache_write: number }): string {
  const exact = (n: number): string => n.toLocaleString("en-US");
  return `input ${exact(t.input)} · cache read ${exact(t.cache_read)} · cache write ${exact(t.cache_write)}`;
}

/** How a run or a job stands, for its colour: going, ended well, ended in a way to look at, failed. */
export type Tone = "live" | "plain" | "warn" | "bad";

/** The board's total, as the Cost tab words it. */
export interface CostTotal {
  cost: string;
  /** "12 runs · 240 model calls · 1h 4m in runs". */
  line: string;
  /** The runs that did not end well, when any: "2 failed · 1 interrupted · 1 held". */
  odd: string | null;
}

export function costTotal(l: BoardLedger): CostTotal {
  const t = l.total;
  const unreported = t.cost_unreported ?? 0;
  const odd = [
    ...(t.errors > 0 ? [`${count(t.errors)} failed`] : []),
    ...(t.interrupted > 0 ? [`${count(t.interrupted)} interrupted`] : []),
    ...(t.held > 0 ? [`${count(t.held)} held`] : []),
    // Their cost is not in the total above: Claude Code was stopped before it said it.
    ...(unreported > 0 ? [`${count(unreported)} with cost not reported`] : []),
  ];
  return {
    cost: usd(t.cost_usd_micros),
    line: `${some(t.runs, "run")} · ${some(t.calls, "model call")} · ${duration(t.duration_ms)} in runs`,
    odd: odd.length > 0 ? odd.join(" · ") : null,
  };
}

/** A board's budget, as the Cost tab words it. */
export interface BudgetLine {
  /** How much of it is spent, in whole percent: the bar's width. */
  share: number;
  spent: string;
  /** What happens when it is spent, or that it is. */
  note: string;
  held: boolean;
}

/** Null for a board with no budget. The numbers are the daemon's (`BoardInfo.budget`), not sums of the ledger. */
export function budgetLine(board: Pick<BoardInfo, "id" | "budget">): BudgetLine | null {
  const b = board.budget;
  if (b === undefined || b === null) return null;
  return {
    share: share(b.spent_usd_micros, b.limit_usd_micros),
    spent: `${usd(b.spent_usd_micros)} of the ${usd(b.limit_usd_micros)} budget spent`,
    note: b.held ? `It is spent, so no new run starts. Raise it with: daemon board budget b${board.id} <usd>` : "No new run starts once it is spent.",
    held: b.held,
  };
}

/** One member that has run, as the Cost tab words it. */
export interface CostRow {
  handle: string;
  model: string;
  runs: string;
  /** Model calls. */
  calls: string;
  /** Tokens the model read: input, cache-read and cache-write together; `readParts` has the three apart. */
  read: string;
  readParts: string;
  /** Tokens the model wrote. */
  written: string;
  cost: string;
  time: string;
  /** Its share of the board's cost, in whole percent: the bar's width, and the bar's hover text. */
  share: number;
  shareText: string;
}

export function costRows(l: BoardLedger): CostRow[] {
  return l.members.map((m) => {
    const part = share(m.cost_usd_micros, l.total.cost_usd_micros);
    return {
      handle: m.handle,
      model: m.model === null ? "no model call yet" : modelLabel(m.driver, m.model),
      runs: count(m.runs),
      calls: count(m.calls),
      read: count(m.input + m.cache_read + m.cache_write),
      readParts: readParts(m),
      written: count(m.output),
      cost: usd(m.cost_usd_micros),
      time: duration(m.duration_ms),
      share: part,
      shareText: `${part}% of the board's cost`,
    };
  });
}

/** One run, as the Cost tab words it. */
export interface RunRow {
  handle: string;
  run: number;
  /** How it ended, in the daemon's word: `done`, `aborted`, `error`, `interrupted`, `held`, or `running`. */
  outcome: string;
  tone: Tone;
  /** The error's text, for the hover text; a held run has the usage limit's message here. */
  error: string | null;
  cost: string;
  time: string;
  started: string;
}

/** `now`: when the ledger was read. A run still going is timed up to then. */
export function runRow(r: LedgerRun, now: number): RunRow {
  return {
    handle: r.handle,
    run: r.run,
    outcome: r.outcome,
    tone: r.outcome === "running" ? "live" : r.outcome === "done" ? "plain" : r.outcome === "error" ? "bad" : "warn",
    error: r.error,
    cost: usd(r.cost_usd_micros),
    time: duration(r.duration_ms ?? Math.max(0, now - r.started_ms)),
    started: clock(r.started_ms, now),
  };
}

/** The runs newest first, at most 50, and how many earlier ones are left out. */
export function runRows(l: BoardLedger, now: number): { rows: RunRow[]; earlier: number } {
  const newest = [...l.runs].reverse();
  return { rows: newest.slice(0, MOST_ROWS).map((r) => runRow(r, now)), earlier: Math.max(0, newest.length - MOST_ROWS) };
}

/**
 * Whether the Cost tab reads the ledger again when its 10 s are over. `worked`: a member works, or
 * was seen working since the last read, so a run shorter than the 10 s is not missed. A ledger that
 * shows a run still going is read again too: once nobody works, that run's end would never show.
 */
export function ledgerDue(shown: BoardLedger | null, worked: boolean): boolean {
  return worked || (shown !== null && shown.runs.some((r) => r.outcome === "running"));
}

/**
 * How a job stands, in the words of `daemon job list`: running and for how long, or how it ended
 * and how long it took. `now`: when the list was read.
 */
export function jobState(j: JobView, now: number): { text: string; tone: Tone } {
  if (j.end === null) return { text: `running ${duration(Math.max(0, now - j.started_ms))}`, tone: "live" };
  const after = j.end.ms === null ? "" : ` after ${duration(j.end.ms)}`;
  switch (j.end.ended) {
    case "exited":
      return { text: `exited ${j.end.exit_code ?? "?"}${after}`, tone: j.end.exit_code === 0 ? "plain" : j.end.exit_code === null ? "warn" : "bad" };
    case "signalled":
      return { text: `killed by ${j.end.signal ?? "a signal"}${after}`, tone: "bad" };
    case "stopped":
      return { text: `stopped by @${j.end.stopped_by ?? "?"}${after}`, tone: "warn" };
    case "timed_out":
      return { text: `stopped at its time limit${after}`, tone: "warn" };
    default:
      return { text: "ended while the daemon was not running", tone: "warn" };
  }
}

/** One job, as the Jobs tab words it. */
export interface JobRow {
  id: number;
  owner: string;
  /** The command on one line, cut with an ellipsis; `full` is all of it, for the hover text. */
  command: string;
  full: string;
  running: boolean;
  state: string;
  tone: Tone;
  /** The reason given when it was stopped: the hover text of its state. */
  why: string | null;
}

export function jobRow(j: JobView, now: number): JobRow {
  const s = jobState(j, now);
  return { id: j.id, owner: j.owner, command: oneLine(j.command, 120), full: j.command, running: j.state === "running", state: s.text, tone: s.tone, why: j.end?.reason ?? null };
}

/** Running jobs first, then the ended ones, each newest first (by number); at most 50, and how many are left out. */
export function jobRows(jobs: readonly JobView[], now: number): { rows: JobRow[]; earlier: number } {
  const newest = [...jobs].sort((a, b) => b.id - a.id);
  const order = [...newest.filter((j) => j.state === "running"), ...newest.filter((j) => j.state !== "running")];
  return { rows: order.slice(0, MOST_ROWS).map((j) => jobRow(j, now)), earlier: Math.max(0, order.length - MOST_ROWS) };
}

export function runningJobs(jobs: readonly JobView[]): number {
  return jobs.filter((j) => j.state === "running").length;
}

/** What is said when a job to stop had ended before, in the words of `daemon job stop`. */
export function alreadyEnded(j: JobView, now: number): string {
  return `j${j.id} had already ended: ${jobState(j, now).text}`;
}

/** How many lines of a job's log the Jobs tab reads. */
export const LOG_LINES = 200;

/** The end of a job's log, as the block under the job shows it. */
export interface LogView {
  /** The text, without the newline that ends it; empty when there is none. */
  text: string;
  /** Why there is no text, or that earlier output was left out. Null: nothing to say. */
  note: string | null;
  /** The hover text: where the log file is, or why there is none. */
  hover: string;
}

/**
 * `running`: the job ran when its log was read. The daemon reads a file that is gone as empty, so
 * an ended job's empty log may be either: a log removed with its board's archiving still has its
 * path. Only a log the daemon removed at the job's end (no path) is known to be gone; text beside
 * no path is what the app read while the job ran (`logAfterRead`).
 */
export function logView(r: JobLog, running: boolean): LogView {
  const text = r.text.endsWith("\n") ? r.text.slice(0, -1) : r.text;
  if (r.log === null) {
    const hover = "The daemon removes a job's log at the job's end once every member that started or joined the job was given the whole output.";
    return { text, note: text === "" ? "The log is gone." : "The log is gone. This is what it held when it was last read.", hover };
  }
  const hover = `Its log file: ${r.log}`;
  if (text !== "" || r.text !== "") return { text, note: r.cut ? "Earlier output is left out." : null, hover };
  return { text: "", note: running ? "No output yet." : "No output, or the log file is gone.", hover };
}

/**
 * The log to show after `job.read` answered `next`, over `shown`. A job's end can take its log
 * away (the daemon removes one that every member concerned was given whole): what was read while
 * the job ran then stays on screen, without its path, so it is said to be the last read.
 */
export function logAfterRead(shown: JobLog | null, next: JobLog): JobLog {
  return next.log === null && shown !== null && shown.text !== "" ? { ...shown, log: null } : next;
}

// ------------------------------------------------------------ search

/** How many posts the search box asks the daemon for, the newest first. */
export const SEARCH_SHOWN = 30;
/** The search box waits this long after the last key before it asks. */
export const SEARCH_WAIT_MS = 250;
/** How long a post opened from the results stays marked. */
export const FOUND_MARK_MS = 2000;

/** The text the daemon is asked for: what was typed, without the blanks around it. Empty: nothing is asked. */
export const searchText = (typed: string): string => typed.trim();

/** The forms a character is matched in, as the daemon matches it: itself, and its lower and upper case where that is one character too. */
function caseForms(ch: string): string[] {
  return [...new Set([ch, ch.toLowerCase(), ch.toUpperCase()])].filter((f) => [...f].length === 1);
}

/**
 * `line` in parts, with each match of `text` marked. The match is the daemon's (`board.search`):
 * literal text, letter case ignored. A run of blanks in the query matches any run in the line,
 * since a snippet is the body on one line. Nothing is marked for an empty query.
 */
export function highlight(line: string, text: string): { text: string; hit: boolean }[] {
  const query = searchText(text);
  if (line === "") return [];
  if (query === "") return [{ text: line, hit: false }];
  const word = (w: string): string =>
    [...w]
      .map((ch) => {
        const f = caseForms(ch);
        // Only the characters a pattern reads: with the `u` flag, escaping any other is an error.
        return f.length > 1 ? `[${f.join("")}]` : ch.replace(/[\\^$.*+?()[\]{}|]/, "\\$&");
      })
      .join("");
  const found = new RegExp(query.split(/\s+/).map(word).join("\\s+"), "gu");
  const parts: { text: string; hit: boolean }[] = [];
  let at = 0;
  for (const m of line.matchAll(found)) {
    if (m[0] === "") continue;
    if (m.index > at) parts.push({ text: line.slice(at, m.index), hit: false });
    parts.push({ text: m[0], hit: true });
    at = m.index + m[0].length;
  }
  if (at < line.length) parts.push({ text: line.slice(at), hit: false });
  return parts;
}

/** Where a found post is, for its line in the results: "#main · @lead · 12:58 PM". */
export function foundWhere(r: { thread_slug: string; author: string; at_ms: number }, now = Date.now()): string {
  return `#${r.thread_slug} · @${r.author} · ${clock(r.at_ms, now)}`;
}

/** The line over the results: how many posts have the text, and how many of them are shown. */
export function foundNote(shown: number, total: number): string {
  if (total === 0) return "No post has this text.";
  if (shown >= total) return total === 1 ? "1 post" : `${total} posts`;
  return `The newest ${shown} of ${total} posts`;
}

/** The result an arrow key moves to: from the field to the first (or up to the last), and no further than the ends. */
export function moveChoice(chosen: number | null, count: number, key: "ArrowDown" | "ArrowUp"): number | null {
  if (count === 0) return null;
  if (chosen === null) return key === "ArrowDown" ? 0 : count - 1;
  return Math.max(0, Math.min(count - 1, chosen + (key === "ArrowDown" ? 1 : -1)));
}

/**
 * Whether a key press is Ctrl+K (Cmd+K on a Mac), which goes to the search box unless a dialog is
 * open. The key is known by its place too (`code`): under a layout whose K key types another
 * letter, `key` is that letter.
 */
export function ctrlKSearches(e: { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean }, dialogOpen: boolean): boolean {
  return !dialogOpen && !e.altKey && (e.ctrlKey || e.metaKey) && (e.code === "KeyK" || e.key.toLowerCase() === "k");
}

/** Whether "/" should go to the search box: not while the human types somewhere, and not over a dialog. */
export function slashSearches(target: { tagName?: string; isContentEditable?: boolean } | null, dialogOpen: boolean): boolean {
  if (dialogOpen) return false;
  const tag = (target?.tagName ?? "").toUpperCase();
  return !(tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target?.isContentEditable === true);
}

// ------------------------------------------------------------ the Branches tab

/** A worktree's size, in the words of `daemon board branches`. */
export function sizeText(bytes: number): string {
  return bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.ceil(bytes / 1e6)} MB`;
}

/** One member's worktree or branch, as the Branches tab words it. */
export interface BranchRow {
  handle: string;
  retired: boolean;
  branch: string;
  /** The repository's folder name, and its whole path for the hover text. */
  repo: string;
  repoPath: string;
  /** "3 commits not in main", or "nothing to merge into main". */
  commits: string;
  /** "2 files not committed". Null: none. */
  uncommitted: string | null;
  /** The worktree's size, or "worktree gone". Null: it is there and was not measured. */
  disk: string | null;
  /** warn: it holds work that is nowhere else, commits to merge or files to commit. */
  tone: Tone;
  path: string | null;
  merge: string | null;
  /** What that merge would do. Null: nothing to merge, or the daemon does not say. */
  check: CheckLine | null;
  /** The files that would conflict, as far as the daemon names them, to mark them in the open list. */
  conflicts: readonly string[];
  /** What the board's last check of the branches said of it. Null: it was not in one, or the daemon does not say. */
  tested: CheckLine | null;
  /** The branch it would be merged into. */
  target: string;
  /** It has commits to merge and the daemon found that the merge is clean: the daemon may be asked to do it. */
  mergesCleanly: boolean;
  /** What happens to a retired member's branch that is merged and clean. Null for any other. */
  note: string | null;
  /** It holds commits to merge or files to commit, so there are changes to list. */
  changes: boolean;
}

/** What merging a branch would do, in a few words. `hover`: the files that would conflict, or why it was not checked. */
export interface CheckLine {
  text: string;
  tone: Tone;
  hover: string | null;
}

export function checkLine(c: MergeCheck | null | undefined): CheckLine | null {
  if (c === null || c === undefined) return null;
  if (c.state === "clean") return { text: "merges cleanly", tone: "live", hover: null };
  if (c.state === "unknown") return { text: "merge not checked", tone: "plain", hover: c.reason };
  // Some conflicts between renamed folders belong to no file.
  if (c.files.length === 0) return { text: "would conflict", tone: "warn", hover: "git names no file" };
  return { text: `would conflict in ${some(c.files.length + c.files_more, "file")}`, tone: "warn", hover: [...c.files, ...(c.files_more > 0 ? [`and ${count(c.files_more)} more`] : [])].join("\n") };
}

/**
 * What the board's last check said of a branch, in a few words. `hover`: the command and the end
 * of its output. A result of a branch that has changed since is said as that, in no colour.
 */
export function testedLine(c: BranchCheck | null | undefined): CheckLine | null {
  if (c === null || c === undefined) return null;
  const how = c.passed ? "check passed" : c.ended === "exited" ? `check failed (exit ${String(c.exit_code)})` : c.ended === "not_run" ? "check not run" : `check failed (${c.ended.replaceAll("_", " ")})`;
  const took = `${(c.ms / 1000).toFixed(1)} s`;
  const hover = c.tail.trim() === "" ? c.command : `${c.command}\n\n${c.tail}`;
  if (c.stale) return { text: `${how} · ${took} · the branch has changed since`, tone: "plain", hover };
  if (c.passed && c.uncommitted > 0) return { text: `${how} · ${took} · with ${some(c.uncommitted, "file")} not committed, which a merge would not have`, tone: "warn", hover };
  return { text: `${how} · ${took}`, tone: c.passed ? "live" : "bad", hover };
}

/** True when a branch holds work that is nowhere else: commits to merge, or files to commit. */
function holdsWork(b: BranchView): boolean {
  return b.ahead > 0 || b.uncommitted > 0;
}

function branchRow(b: BranchView): BranchRow {
  return {
    handle: b.handle,
    retired: b.retired,
    branch: b.branch,
    repo: baseName(b.repo),
    repoPath: b.repo,
    commits: b.ahead > 0 ? `${some(b.ahead, "commit")} not in ${b.target}` : `nothing to merge into ${b.target}`,
    uncommitted: b.uncommitted > 0 ? `${some(b.uncommitted, "file")} not committed` : null,
    disk: b.path === null ? "worktree gone" : b.bytes === null ? null : sizeText(b.bytes),
    tone: holdsWork(b) ? "warn" : "plain",
    path: b.path,
    merge: b.merge,
    check: checkLine(b.merge_check),
    conflicts: b.merge_check?.state === "conflicts" ? b.merge_check.files : [],
    tested: testedLine(b.check),
    target: b.target,
    mergesCleanly: b.merge !== null && b.merge_check?.state === "clean",
    note: awaitsRemoval(b) ? "Merged and clean: the daemon removes it when its member's retire is done, or at its next start." : null,
    changes: holdsWork(b),
  };
}

/**
 * True for a retired member's branch that holds no work: the daemon removes it at the end of that
 * member's retire, after its runs and jobs have stopped, and at every daemon start. A retire of
 * another member leaves it.
 */
export function awaitsRemoval(b: BranchView): boolean {
  return b.retired && !holdsWork(b);
}

/** After a retire the branches are read again this often, this many times at most, while one awaits its removal. */
export const BRANCH_SETTLE_MS = 3000;
export const BRANCH_SETTLE_READS = 5;

/** The Branches tab's rows: the branches that hold work first, each group in the daemon's order. */
export function branchRows(branches: readonly BranchView[]): BranchRow[] {
  return [...branches.filter(holdsWork), ...branches.filter((b) => !holdsWork(b))].map(branchRow);
}

/** One changed file, as a line of a card's open list. */
export interface FileRow {
  /** A, M, D or R, as git and `daemon board changes` have it. */
  letter: string;
  tone: Tone;
  /** The path as the daemon has it, to ask for the file's diff. */
  file: string;
  /** The path; a renamed file's as "old → new". */
  path: string;
  /** "+3 −1", "binary", or "not counted". */
  lines: string;
  uncommitted: boolean;
  /** The hover text of its mark when merging the branch would conflict in it. Null: no mark. */
  conflict: string | null;
  /** The hover text: the state in words, the whole path, and where the change is. */
  hover: string;
}

/** What `board.changes` returned, as a card's open list words it. */
export interface ChangesView {
  /** "2 commits · 3 files", or that nothing differs. */
  total: string;
  /** "1 not committed", beside the mark that such a file has. Null: none. */
  uncommitted: string | null;
  /** That the worktree is not on the member's branch, so the list is the worktree's. Null: it is. */
  elsewhere: string | null;
  commits: { sha: string; subject: string }[];
  /** "and 3 more commits", "and 12 more files". Null: the list is whole. */
  moreCommits: string | null;
  files: FileRow[];
  moreFiles: string | null;
}

/** The mark of a file that has changes in the worktree that are not committed. */
export const UNCOMMITTED_MARK = "●";
/** The mark of a file in which merging the branch would conflict. */
export const CONFLICT_MARK = "✕";

/**
 * Whether a listed file is one of those that would conflict (`conflicts`), by the name it has or
 * the one it had. Not in a worktree that left the member's branch: its files are not what is merged.
 */
export function wouldConflict(f: Pick<ChangedFile, "path" | "from">, elsewhere: string | null, conflicts: readonly string[]): boolean {
  return elsewhere === null && (conflicts.includes(f.path) || (f.from !== undefined && conflicts.includes(f.from)));
}

const FILE_STATES = {
  added: { letter: "A", tone: "live" },
  changed: { letter: "M", tone: "plain" },
  deleted: { letter: "D", tone: "bad" },
  renamed: { letter: "R", tone: "plain" },
} as const;

function fileRow(f: ChangedFile, conflict: string | null): FileRow {
  const path = f.from !== undefined ? `${f.from} → ${f.path}` : f.path;
  const where = f.uncommitted ? (f.committed ? "committed, with more changes not committed" : "not committed") : "committed";
  return {
    ...FILE_STATES[f.state],
    file: f.path,
    path,
    lines: f.added !== null ? `+${f.added} −${f.removed ?? 0}` : f.removed === null ? "binary" : "not counted",
    uncommitted: f.uncommitted,
    conflict,
    hover: `${f.state}, ${where}: ${path}`,
  };
}

/** `conflicts`: the files that merging the branch would conflict in, from the branch's row. */
export function changesView(c: BranchChanges, conflicts: readonly string[] = []): ChangesView {
  const more = (n: number, what: string): string | null => (n > 0 ? `and ${count(n)} more ${what}${n === 1 ? "" : "s"}` : null);
  const loose = c.files.filter((f) => f.uncommitted).length;
  return {
    total: c.commits.length === 0 && c.files.length === 0 ? `Nothing differs from ${c.target}.` : `${some(c.commits.length + c.commits_more, "commit")} · ${some(c.files.length + c.files_more, "file")}`,
    // Of a list that was cut, only the marks that are listed are known.
    uncommitted: loose === 0 ? null : `${count(loose)}${c.files_more > 0 ? " of those listed" : ""} not committed`,
    elsewhere: c.elsewhere === null ? null : `The worktree is on ${c.elsewhere}, not on ${c.branch}: this is what the worktree holds, and merging ${c.branch} does not bring it.`,
    commits: c.commits.map((k) => ({ sha: k.sha.slice(0, 7), subject: k.subject })),
    moreCommits: more(c.commits_more, "commit"),
    files: c.files.map((f) => fileRow(f, wouldConflict(f, c.elsewhere, conflicts) ? `would conflict when merged into ${c.target}` : null)),
    moreFiles: more(c.files_more, "file"),
  };
}

/** Whether the list open under `handle`'s card stays after the branches were read again: its card is there and still has changes. */
export function changesStay(handle: string, branches: readonly BranchView[]): boolean {
  return branches.some((b) => b.handle === handle && holdsWork(b));
}

/** One line of an open diff: a hunk's header, or a line with the sign it has in a unified diff. */
export interface DiffRow {
  kind: "header" | "context" | "added" | "removed" | "note";
  text: string;
}

/** What `board.diff` returned, as the block under a file's row shows it. */
export interface DiffView {
  rows: DiffRow[];
  /** Why there are no rows, or that they are not all. Null: nothing to say. */
  note: string | null;
}

const DIFF_SIGNS = { context: " ", added: "+", removed: "-", note: "\\ " } as const;

export function diffView(d: FileDiff): DiffView {
  const rows = d.hunks.flatMap((k): DiffRow[] => [{ kind: "header", text: k.header }, ...k.lines.map((l) => ({ kind: l.kind, text: `${DIFF_SIGNS[l.kind]}${l.text}` }))]);
  // Neither binary nor cut, and no rows: an empty file, or one with only a new name or mode.
  return { rows, note: d.binary ? "binary file" : d.cut ? "the diff is longer than is shown" : rows.length === 0 ? "no lines to show" : null };
}

/** Whether the diff open under a file's row stays after the list was read again: the file still differs. */
export function diffStays(path: string, changes: BranchChanges): boolean {
  return changes.files.some((f) => f.path === path);
}

/** What the composer holds once a member is asked about a file: `held`, then the start of a question on a line of its own. */
export function askAbout(held: string, path: string): string {
  return `${held}${held === "" || held.endsWith("\n") ? "" : "\n"}About \`${path}\` on your branch: `;
}

/** The line above the rows: "3 branches · 2 with work to merge or commit · 340 MB on disk". */
export function branchesTotal(branches: readonly BranchView[]): string {
  const work = branches.filter(holdsWork).length;
  const measured = branches.filter((b) => b.path !== null && b.bytes !== null);
  const bytes = measured.reduce((sum, b) => sum + (b.bytes ?? 0), 0);
  return [
    `${count(branches.length)} ${branches.length === 1 ? "branch" : "branches"}`,
    work > 0 ? `${count(work)} with work to merge or commit` : "nothing to merge or commit",
    ...(measured.length > 0 ? [`${sizeText(bytes)} on disk`] : []),
  ].join(" · ");
}
