/**
 * Pure helpers for what the app shows: no DOM, no Tauri, so they are tested on their own.
 */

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
