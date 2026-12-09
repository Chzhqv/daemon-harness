/**
 * `daemon monitor` and `daemon new --follow` (SPEC section 11). A monitor prints every durable event of one
 * thread after a starting seq, in order, with no gap and no duplicate, even across a daemon restart.
 *
 * The guarantee rests on one number, `MonitorState.lastSeq`, which moves only when a line is printed.
 * A reconnect subscribes with `after_seq = lastSeq`; a note at or below it is a duplicate and dropped;
 * a note past `lastSeq + 1` is a gap, and the monitor stops with exit 2 rather than print past it.
 */
import { NATIVE_CALL_PREFIX, nativeParts } from "../proto/events.js";
import type { StatePaths } from "../paths.js";
import { formatThreadId } from "../proto/ids.js";
import { EventNoteSchema, SnapshotNoteSchema, code, notify } from "../proto/rpc.js";
import { RpcError } from "../rpc/error.js";
import type { RpcClient } from "../rpc/client.js";
import { describeError, type Output } from "./commands.js";
import { NO_DAEMON_MESSAGE, NoDaemon, connectDaemon } from "./connect.js";

/** An event notification as the state machine sees it. */
export interface MonitorNote {
  /** Other fields of the notification (such as `subscription`) are allowed and kept in --json. */
  [field: string]: unknown;
  seq: number;
  at_ms: number;
  thread: number;
  event: { type: string } & Record<string, unknown>;
}

export type EventAction =
  | { action: "print" }
  | { action: "drop" }
  | { action: "gap"; expected: number; got: number }
  /** Print this event, then finish with `code`. See `MonitorState.needsHistory` for a provisional code. */
  | { action: "finish"; code: number };

export type SnapshotAction =
  | { action: "wait" }
  | { action: "finish"; code: number }
  | { action: "need-history" };

const BUSY = new Set(["running", "slot", "compacting"]);

/**
 * The decisions of a monitor, with no I/O. Events before the snapshot of a subscription are replayed
 * history: a `status` event among them says nothing about now, so they only record what they show.
 * The snapshot decides whether to finish; after it, a non-busy `status` event does.
 */
export class MonitorState {
  readonly #after: number;
  #lastSeq: number;
  #settled: string | null = null;
  #historyDone = false;
  #snapshotSeen = false;
  /** The non-busy state that decided the finish, once there is one. */
  #finalState: string | null = null;

  constructor(afterSeq: number) {
    this.#after = afterSeq;
    this.#lastSeq = afterSeq;
  }

  /** The last seq printed, or the starting seq. */
  get lastSeq(): number {
    return this.#lastSeq;
  }

  /** The reason of the last `run_settled` known so far, or null. */
  get settledReason(): string | null {
    return this.#settled;
  }

  /** Call on every (re)subscribe: the next snapshot is then the decider, and replay starts again. */
  startSubscription(): void {
    this.#snapshotSeen = false;
  }

  onEvent(note: MonitorNote): EventAction {
    if (note.seq <= this.#lastSeq) return { action: "drop" };
    if (note.seq !== this.#lastSeq + 1) return { action: "gap", expected: this.#lastSeq + 1, got: note.seq };
    this.#lastSeq = note.seq;
    const event = note.event;
    if (event.type === "run_settled") {
      const reason = event["reason"];
      if (typeof reason === "string") this.#settled = reason;
      return { action: "print" };
    }
    if (event.type === "status" && this.#snapshotSeen) {
      const state = statusState(event["status"]);
      if (state !== null && !BUSY.has(state)) {
        this.#finalState = state;
        return { action: "finish", code: this.#code() };
      }
    }
    return { action: "print" };
  }

  onSnapshot(snapshot: { status: { state: string } | null }): SnapshotAction {
    this.#snapshotSeen = true;
    const state = snapshot.status?.state ?? null;
    if (state !== null && BUSY.has(state)) return { action: "wait" };
    this.#finalState = state;
    if (this.needsHistory()) return { action: "need-history" };
    return { action: "finish", code: this.#code() };
  }

  /**
   * True when the exit code cannot be known yet: the monitor started past seq 0, so a `run_settled` may
   * lie before it, and none was seen since. The caller reads the log from 0 and calls `provideHistory`.
   */
  needsHistory(): boolean {
    return (
      this.#after > 0 && this.#settled === null && !this.#historyDone && this.#finalState !== "interrupted"
    );
  }

  /** The last `run_settled` reason found in the log before the start (null if there is none). */
  provideHistory(reason: string | null): void {
    this.#historyDone = true;
    if (this.#settled === null) this.#settled = reason;
  }

  /** The exit code with what is known now. Call after `provideHistory` when `needsHistory()` held. */
  finishCode(): number {
    return this.#code();
  }

  #code(): number {
    if (this.#finalState === "interrupted") return 1;
    const reason = this.#settled;
    return reason === null || reason === "done" ? 0 : 1;
  }
}

function statusState(status: unknown): string | null {
  if (typeof status !== "object" || status === null) return null;
  const state = (status as { state?: unknown }).state;
  return typeof state === "string" ? state : null;
}

// ---------------------------------------------------------------- formatting

const MAX_SUMMARY = 100;

/** One line: control characters and line separators become spaces. */
function oneLine(text: string): string {
  return text.replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
}

function firstLine(text: string): string {
  for (const line of text.split(/\r\n|[\n\r\u2028\u2029]/)) {
    const trimmed = line.trim();
    if (trimmed !== "") return truncate(oneLine(trimmed));
  }
  return "";
}

function truncate(text: string): string {
  return text.length > MAX_SUMMARY ? `${text.slice(0, MAX_SUMMARY - 1)}…` : text;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

/** The first line of the first text part of a content array. */
function contentText(content: unknown): string {
  if (!Array.isArray(content)) return "";
  for (const part of content) {
    const record = asRecord(part);
    if (record !== null && record["type"] === "text" && typeof record["text"] === "string") {
      const line = firstLine(record["text"]);
      if (line !== "") return line;
    }
  }
  return "";
}

/** Tool names of an assistant message's tool_call parts: the native name, or "js" for a cell. */
function toolNames(content: unknown): string[] {
  const names: string[] = [];
  if (!Array.isArray(content)) return names;
  for (const part of content) {
    const record = asRecord(part);
    if (record === null || record["type"] !== "tool_call") continue;
    const text = record["code"];
    if (typeof text !== "string") continue;
    const native = text.startsWith(NATIVE_CALL_PREFIX) ? nativeParts(text) : null;
    names.push(native !== null ? oneLine(native.name) : "js");
  }
  return names;
}

function summarize(event: { type: string } & Record<string, unknown>): string {
  const parts: string[] = [];
  switch (event.type) {
    case "user_message":
      parts.push(contentText(event["content"]));
      break;
    case "run_started":
      parts.push(`run ${String(event["run"])}`);
      break;
    case "assistant_message": {
      const tools = toolNames(event["content"]);
      if (tools.length > 0) parts.push(`tool ${tools.join(",")}`);
      parts.push(contentText(event["content"]));
      if (typeof event["stop"] === "string") parts.push(`(${event["stop"]})`);
      break;
    }
    case "tool_result":
      parts.push(event["is_error"] === true ? "error" : "ok");
      if (typeof event["ms"] === "number") parts.push(`${event["ms"]}ms`);
      parts.push(contentText(event["content"]));
      break;
    case "run_settled": {
      parts.push(String(event["reason"]));
      const error = event["error"];
      if (typeof error === "string") parts.push(firstLine(error));
      break;
    }
    case "status": {
      const state = statusState(event["status"]);
      if (state !== null) parts.push(state);
      break;
    }
    default:
      break;
  }
  return parts.filter((p) => p !== "").join(" ");
}

function clock(ms: number): string {
  try {
    return new Date(ms).toISOString().slice(11, 23);
  } catch {
    return "??:??:??.???";
  }
}

/** The human-readable line of a note: time, thread, seq, type and a short summary. Never has a raw newline. */
export function formatLine(note: MonitorNote): string {
  const summary = summarize(note.event);
  const line = `${clock(note.at_ms)} ${formatThreadId(note.thread)} #${note.seq} ${note.event.type}${summary === "" ? "" : ` ${summary}`}`;
  return oneLine(line);
}

/** The JSON line of a note: the Envelope fields, any other field kept, `subscription` removed. */
export function formatJson(note: MonitorNote): string {
  const rest: Record<string, unknown> = { ...note };
  delete rest["subscription"];
  delete rest["thread"];
  delete rest["seq"];
  delete rest["at_ms"];
  delete rest["event"];
  return JSON.stringify({ thread: note.thread, seq: note.seq, at_ms: note.at_ms, event: note.event, ...rest });
}

// ---------------------------------------------------------------- the monitor

export interface MonitorOptions {
  thread: number;
  after: number;
  json: boolean;
  /** How long to keep trying to reconnect after a drop. Default 30000. */
  reconnectMs?: number;
}

const DEFAULT_RECONNECT_MS = 30_000;
const RETRY_MS = 100;
const HISTORY_PAGE = 500;

type End =
  | { kind: "done"; code: number }
  | { kind: "need-history" }
  | { kind: "lost"; reason: string };

type Attempt =
  | { kind: "unreachable"; error: unknown }
  | { kind: "ended"; end: End; subscribed: boolean; client: RpcClient };

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Inbox {
  method: string;
  params: unknown;
}

/**
 * One connection: connect, subscribe after `state.lastSeq`, process notes until the monitor finishes or
 * the connection drops. Notes that arrive before the subscribe result are buffered, since the reply and
 * the first notes can come out of one socket read, before the `await` of the call continues. Notes of
 * another subscription are dropped, and nothing of an older connection ever reaches this one: each
 * attempt has its own inbox and `over` flag.
 */
async function attempt(
  paths: StatePaths,
  options: MonitorOptions,
  state: MonitorState,
  output: Output,
): Promise<Attempt> {
  let subscription: number | null = null;
  let over = false;
  const inbox: Inbox[] = [];
  let pendingSnapshot: { head_seq: number; status: { state: string } | null } | null = null;
  let resolveEnd: (end: End) => void = () => undefined;
  const ended = new Promise<End>((resolve) => {
    resolveEnd = resolve;
  });
  const end = (value: End): void => {
    if (over) return;
    over = true;
    resolveEnd(value);
  };
  const emit = (note: MonitorNote): void => {
    output.out(options.json ? formatJson(note) : formatLine(note));
  };

  const decideSnapshot = (snapshot: { status: { state: string } | null }): void => {
    const verdict = state.onSnapshot(snapshot);
    if (verdict.action === "finish") end({ kind: "done", code: verdict.code });
    else if (verdict.action === "need-history") end({ kind: "need-history" });
  };

  const handle = (item: Inbox): void => {
    if (over) return;
    if (item.method === notify.THREAD_EVENT) {
      const parsed = EventNoteSchema.safeParse(item.params);
      if (!parsed.success) {
        const sub = asRecord(item.params)?.["subscription"];
        if (sub !== subscription) return;
        output.err("daemon monitor: the daemon sent an event this client cannot read");
        end({ kind: "done", code: 2 });
        return;
      }
      const note = parsed.data;
      if (note.subscription !== subscription || note.thread !== options.thread) return;
      const verdict = state.onEvent(note);
      switch (verdict.action) {
        case "drop":
          return;
        case "gap":
          output.err(
            `daemon monitor: gap in ${formatThreadId(options.thread)}: expected seq ${verdict.expected}, got ${verdict.got}`,
          );
          end({ kind: "done", code: 2 });
          return;
        case "print":
          emit(note);
          if (pendingSnapshot !== null && state.lastSeq >= pendingSnapshot.head_seq) {
            const snapshot = pendingSnapshot;
            pendingSnapshot = null;
            decideSnapshot(snapshot);
          }
          return;
        case "finish":
          emit(note);
          if (state.needsHistory()) end({ kind: "need-history" });
          else end({ kind: "done", code: verdict.code });
          return;
      }
    }
    if (item.method === notify.THREAD_SNAPSHOT) {
      const parsed = SnapshotNoteSchema.safeParse(item.params);
      if (!parsed.success) {
        const sub = asRecord(item.params)?.["subscription"];
        if (sub !== subscription) return;
        output.err("daemon monitor: the daemon sent a snapshot this client cannot read");
        end({ kind: "done", code: 2 });
        return;
      }
      const note = parsed.data;
      if (note.subscription !== subscription || note.thread !== options.thread) return;
      const snapshot = { head_seq: note.snapshot.head_seq, status: note.snapshot.status };
      // A snapshot that is ahead of what was printed cannot decide yet: wait for the events before it.
      if (snapshot.head_seq > state.lastSeq) pendingSnapshot = snapshot;
      else decideSnapshot(snapshot);
    }
    // thread.delta is not printed; daemon.shutting_down needs nothing: the thread's events end first.
  };

  const drain = (): void => {
    while (inbox.length > 0 && !over) {
      const item = inbox.shift();
      if (item !== undefined) handle(item);
    }
  };

  let client: RpcClient;
  try {
    const session = await connectDaemon(paths, (method, params) => {
      if (over) return;
      inbox.push({ method, params });
      if (subscription !== null) drain();
    });
    client = session.client;
  } catch (error) {
    return { kind: "unreachable", error };
  }
  client.onClose(() => end({ kind: "lost", reason: "connection closed" }));

  let subscribed = false;
  try {
    const result = await client.call("thread.subscribe", { thread: options.thread, after_seq: state.lastSeq });
    if (!over) {
      subscribed = true;
      state.startSubscription();
      subscription = result.subscription;
      drain();
    }
  } catch (error) {
    if (client.isClosed || (error instanceof RpcError && error.code === code.SHUTTING_DOWN)) {
      end({ kind: "lost", reason: describeError(error) });
    } else {
      output.err(describeError(error));
      end({ kind: "done", code: 1 });
    }
  }

  return { kind: "ended", end: await ended, subscribed, client };
}

/** The reason of the last `run_settled` among the events with seq <= `upTo`, read from the log. */
async function lastSettledBefore(client: RpcClient, thread: number, upTo: number): Promise<string | null> {
  let cursor = 0;
  let reason: string | null = null;
  while (cursor < upTo) {
    const page = await client.call("thread.events", { thread, after_seq: cursor, limit: HISTORY_PAGE });
    if (page.events.length === 0) break;
    for (const envelope of page.events) {
      if (envelope.seq <= cursor) continue;
      cursor = envelope.seq;
      if (envelope.seq > upTo) return reason;
      if (envelope.event.type === "run_settled") {
        const value = envelope.event["reason"];
        if (typeof value === "string") reason = value;
      }
    }
  }
  return reason;
}

/**
 * Prints the events of `options.thread` after `options.after` and returns the exit code (SPEC 11):
 * 0 fine, 1 the run failed or the thread is unknown, 2 usage or the daemon cannot be reached or a gap.
 */
export async function monitor(paths: StatePaths, options: MonitorOptions, output: Output): Promise<number> {
  const reconnectMs = options.reconnectMs ?? DEFAULT_RECONNECT_MS;
  const state = new MonitorState(options.after);
  let first = true;
  // When the connection was lost, on the monotonic clock (`performance.now()`), as the reconnect
  // window is: a change of the wall clock neither gives it up early nor keeps it trying past it.
  let lostSince: number | null = null;
  let lastReason = "";

  for (;;) {
    const result = await attempt(paths, options, state, output);
    if (result.kind === "unreachable") {
      if (first) {
        if (result.error instanceof NoDaemon) {
          output.err(NO_DAEMON_MESSAGE);
        } else {
          output.err(`daemon: cannot reach the daemon: ${describeError(result.error)}`);
        }
        return 2;
      }
      lastReason = describeError(result.error);
    } else {
      first = false;
      const { end, client } = result;
      if (end.kind === "done") {
        client.close();
        return end.code;
      }
      if (end.kind === "need-history") {
        try {
          state.provideHistory(await lastSettledBefore(client, options.thread, options.after));
          client.close();
          return state.finishCode();
        } catch (error) {
          client.close();
          lastReason = describeError(error);
        }
      } else {
        client.close();
        lastReason = end.reason;
      }
      if (result.subscribed) lostSince = null;
    }
    first = false;

    const now = performance.now();
    if (lostSince === null) {
      lostSince = now;
      output.err(
        `daemon monitor: lost the connection to the daemon; reconnecting for up to ${reconnectMs / 1000} s (last seq ${state.lastSeq})`,
      );
    }
    const remaining = lostSince + reconnectMs - now;
    if (remaining <= 0) {
      output.err(
        `daemon monitor: gave up after ${reconnectMs / 1000} s without a daemon (last seq ${state.lastSeq}${lastReason === "" ? "" : `; ${lastReason}`})`,
      );
      return 2;
    }
    await delay(Math.min(RETRY_MS, remaining));
  }
}
