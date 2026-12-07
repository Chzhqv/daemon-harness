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
      const label = kind === "wake" ? "Read the new posts" : kind === "claude_session" ? "Claude Code session" : `Read ${kind}`;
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
    case "inbox":
      return [at({ kind: "note", text: `New posts arrived mid-run: ${oneLine(String(event["text"]), 120)}`, full: String(event["text"]) })];
    case "compacted":
      return [at({ kind: "note", text: `Summarised its history (~${String(event["tokens_before"])} tokens)`, full: String(event["summary"]) })];
    case "model_switched":
      return [at({ kind: "note", text: `${String(event["from"])} failed; switched to ${String(event["to"])}`, full: String(event["error"]) })];
    case "run_settled": {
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
  return now - ms < 20 * 60 * 60 * 1000 ? time : `${d.toLocaleDateString([], { month: "short", day: "numeric" })} ${time}`;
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
