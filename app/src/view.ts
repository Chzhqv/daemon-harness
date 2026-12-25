/**
 * Pure helpers for what the app shows: no DOM, no Tauri, so they are tested on their own.
 */
import type { AttentionItem } from "./api.ts";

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
