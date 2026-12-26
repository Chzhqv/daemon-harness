/**
 * The Claude Code driver: a member whose `driver` is "claude" works through the `claude` CLI instead
 * of the daemon's own model loop. Each run is one `claude -p` process:
 *
 * - The wake text (and any project context that changed) goes in as one stream-json user message.
 *   Stdin stays open for the run: a frame the daemon writes into a session that is working
 *   (`onFeed`) is read by Claude Code either inside the running turn or as a turn of its own after
 *   that turn's `result`. Claude Code replays every frame it reads (`--replay-user-messages`), the
 *   run's own message first, so the run knows which frames were read. A `result` that leaves a
 *   written frame unread, or that comes before the run's own message was read, is held for
 *   FRAME_HOLD_MS for the turn that reads it; after that it is final, and the run's process is
 *   ended at once. A final `result` closes stdin.
 * - `--resume <session>` continues the member's Claude Code session from its last run, so Claude Code
 *   keeps its own history; the session id is recorded as a `context` row of kind "claude_session".
 * - Its stream-json output becomes the member's trace: `assistant_message` and `tool_result` rows, in
 *   the same shapes as a daemon member's, with the run's cost from the final `result`.
 * - The model's output as it is written (`--include-partial-messages`: `stream_event` lines) only
 *   says that the member is working (`activity`): a piece of text, thinking or a tool call's input
 *   is not recorded anywhere.
 * - Board tools are Claude Code tools: the member plugin (`claude-plugin.ts`, `--plugin-dir`) adds
 *   them to the session under their own names and sends each call to the daemon's member socket
 *   with the run's member token.
 * - Claude Code reports the whole session's cost when a run ends; the run's own cost is that total less
 *   the total the run started from, and the total is kept in the usage as `session_cost_usd_micros`.
 * - Tokens are counted once per model call. Claude Code prints one `assistant` line per content block,
 *   each with the call's message id and the same usage, so only the first row of a message id carries
 *   the usage. That usage is read while the reply streams and holds few of its output tokens, so each
 *   `result` (whose usage is exact, for its turn) adds the output tokens the rows are short of.
 * - A run stopped by Claude Code's usage limit is marked `limited`, so the board holds the member.
 *   When the limit resets is read from its `rate_limit_event` lines (`limitResetsMs`).
 * - The process runs in its own process group, recorded like a shell command's. Claude Code gives
 *   each shell a group of its own, so the driver also looks below it every second and adds what it
 *   finds (pid and start time) to the record. However a run ends (its result, a stop, a crash of
 *   Claude Code), everything under it is stopped: SIGTERM, then SIGKILL after a grace. Every process
 *   of the run also carries a tag in its environment, so one that left the tree before it was seen
 *   (`setsid nohup ... &`) is still found. After a crash of the daemon, the next start's sweep stops
 *   what the record names, the tag included.
 * - Claude Code stays up while a background command of its runs, such as a server. So a run does not
 *   wait for it: if no new turn starts within a grace period after a final `result`, the driver
 *   ends Claude Code and everything under it, and the run settles by that result.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_SOURCE, descendants, processStartTime, processTable, RUN_TAG_VAR, recordText, stopTree, type TreeMember } from "../../agent/tools/processes.js";
import { addUsage, emptyUsage, nativeToolCall, type Content, type SettleReason, type Stop, type Usage } from "../../proto/events.js";

export const CLAUDE_SESSION_KIND = "claude_session";
const KILL_GRACE_MS = 2000;
/** How long Claude Code may stay up after a result, with no new turn, before the run ends it. */
const RESULT_GRACE_MS = 10_000;
/** How long a result that leaves a written frame unread waits for the turn that reads it, before it is final. */
const FRAME_HOLD_MS = 5000;
/** After it exits: how long something still holding its output may delay the end of the run. */
const CLOSE_WAIT_MS = 500;
/** How often the processes below Claude Code are looked up and recorded. */
const TRACK_MS = 1000;
/** Each line Claude Code prints (a tool started, say) looks again, but not more often than this. */
const TRACK_GAP_MS = DEFAULT_SOURCE === "proc" ? 100 : 250;
const STDERR_KEEP = 4000;

export interface ClaudeTraceSink {
  session(id: string): void;
  /** `id`: Claude Code's id of the model call this row is part of; none for a row that only carries a cost. */
  assistant(message: { id?: string; model: string; content: Content[]; usage: Usage; stop: Stop }): void;
  toolResult(result: { callId: string; text: string; isError: boolean; ms: number }): void;
  /**
   * Claude Code compacted the session (its `system` frame of subtype `compact_boundary`): what the
   * session was told before is a summary now. `trigger` and `tokensBefore` are the frame's
   * `compact_metadata.trigger` and `.pre_tokens`, when it has them.
   */
  compacted?(compaction: { trigger?: string; tokensBefore?: number }): void;
  /**
   * The model is still writing: a `stream_event` line carried a piece of text, thinking or a tool
   * call's input. At most once every `TRACK_GAP_MS`, and once more at the end of that gap. Nothing
   * of it is recorded.
   */
  activity?(): void;
}

/**
 * Writes one more user frame into a working session. `read` is called when Claude Code has read it
 * (its replay): `ownTurn` is true when it was read in a turn of its own, after a `result`, and false
 * when it was folded into the running turn. False when the session can take no more input: its
 * `result` is final, or the run is ending.
 */
export type ClaudeFeed = (text: string, read: (ownTurn: boolean) => void) => boolean;

export interface ClaudeRunOptions {
  command: string;
  permissionMode: string;
  allowedTools: readonly string[];
  /** Deny rules (--disallowedTools): they hold in every permission mode. */
  deniedTools?: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** A Claude Code model alias or id; undefined: Claude Code's default. */
  model?: string;
  /** Passed as --effort; unset: Claude Code's own. */
  effort?: string;
  /** The member plugin's folder (--plugin-dir). */
  pluginDir?: string;
  /** Run with Code Mode. */
  codeMode?: boolean;
  /** The prompt cache's lifetime for the member's conversation; unset: Claude Code's own choice. */
  cacheTtl?: "5m" | "1h";
  /** Run with the project's settings only. */
  leanSession?: boolean;
  /** The whole environment of the run; unset: the daemon's own with `env` added. */
  baseEnv?: Readonly<Record<string, string>>;
  /** The session to continue. */
  sessionId?: string;
  /** What that session had cost before this run (micro-dollars): Claude Code reports a session's total. */
  sessionCostMicros?: number;
  systemPrompt: string;
  input: string;
  processGroupsDir: string;
  /** Overrides RESULT_GRACE_MS. */
  resultGraceMs?: number;
  /** Overrides FRAME_HOLD_MS. */
  frameHoldMs?: number;
  /** Given the run's feed once its first message is written: how the daemon writes more frames into the session. */
  onFeed?(feed: ClaudeFeed): void;
  signal: AbortSignal;
  sink: ClaudeTraceSink;
}

export interface ClaudeRunResult {
  reason: SettleReason;
  error?: string;
  /** The session it ran in (new, or the one resumed). */
  sessionId?: string;
  /** `--resume` named a session Claude Code no longer has; run again without it. */
  resumeFailed?: boolean;
  /** Stopped by a usage limit: trying again before it resets fails the same way. */
  limited?: boolean;
  /** When that limit resets (ms), as Claude Code's `rate_limit_event` said it; absent: not known, or waiting does not end it. */
  limitResetsMs?: number;
}

/** How Claude Code says a usage or rate limit stopped it. */
const LIMIT_TEXT = /hit your .*limit|usage limit|limit reached|rate limit|out of extra usage/i;

/** True when Claude Code's error says a usage limit stopped it. */
export function isUsageLimit(text: string): boolean {
  return LIMIT_TEXT.test(text);
}

/**
 * True when what a run that resumed a session said of its failure means Claude Code does not have
 * that session (any more): it found no conversation, does not know the session, finds it invalid or
 * expired, or cannot resume it. Case is ignored. Read only the failure of a run that resumed a
 * session, never a run that ended well: a member's own reply may say any of these words.
 */
export function isLostSession(text: string): boolean {
  const t = text.toLowerCase();
  return (
    t.includes("no conversation found") ||
    t.includes("session not found") ||
    t.includes("invalid session") ||
    t.includes("could not find session") ||
    t.includes("unknown session") ||
    (t.includes("session") && t.includes("expired")) ||
    (t.includes("resume") && (t.includes("not found") || t.includes("invalid")))
  );
}

export function claudeArgs(
  o: Pick<ClaudeRunOptions, "permissionMode" | "allowedTools" | "deniedTools" | "model" | "effort" | "sessionId" | "systemPrompt" | "pluginDir" | "codeMode" | "cacheTtl" | "leanSession">,
): string[] {
  // Under -p, Code Mode is taken only from the env block of --settings, never from the environment;
  // the cache's lifetime goes the same way, so a member's Bash does not get it as a variable.
  const settingsEnv = {
    ...(o.codeMode === true ? { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } : {}),
    ...(o.cacheTtl !== undefined ? { CLAUDE_CODE_PROMPT_CACHE_TTL: o.cacheTtl } : {}),
  };
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    // Every frame Claude Code reads is printed back, so the run knows which of its frames were read.
    "--replay-user-messages",
    "--verbose",
    "--permission-mode",
    o.permissionMode,
    // The model's output as it is written (`stream_event` lines): a member whose model is still
    // writing is heard from, though no message of it is whole yet.
    "--include-partial-messages",
    ...(o.allowedTools.length > 0 ? ["--allowedTools", o.allowedTools.join(",")] : []),
    // Deny rules hold in every permission mode. One argument each: a rule may hold a comma.
    ...(o.deniedTools !== undefined && o.deniedTools.length > 0 ? ["--disallowedTools", ...o.deniedTools] : []),
    ...(o.model !== undefined ? ["--model", o.model] : []),
    ...(o.effort !== undefined ? ["--effort", o.effort] : []),
    ...(o.sessionId !== undefined ? ["--resume", o.sessionId] : []),
    // The member plugin: the board tools, and Claude Code's own team tools gone.
    ...(o.pluginDir !== undefined ? ["--plugin-dir", o.pluginDir] : []),
    ...(Object.keys(settingsEnv).length > 0 ? ["--settings", JSON.stringify({ env: settingsEnv })] : []),
    // Only the project's own settings: none of the user's plugins, skills, hooks or settings.
    ...(o.leanSession === true ? ["--setting-sources", "project"] : []),
    "--append-system-prompt",
    o.systemPrompt,
    // No MCP servers at all, the user's own included: the board tools come from the plugin.
    "--strict-mcp-config",
    "--mcp-config",
    '{"mcpServers":{}}',
  ];
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

/**
 * True for a `stream_event` line that carries a piece of the model's output: a `content_block_delta`
 * whose delta is non-empty text (`text_delta`), thinking (`thinking_delta`) or a tool call's input
 * (`input_json_delta`).
 */
export function isOutputDelta(line: Raw): boolean {
  const event = line["event"];
  if (line["type"] !== "stream_event" || !isRecord(event) || event["type"] !== "content_block_delta") return false;
  const delta = event["delta"];
  if (!isRecord(delta)) return false;
  const piece =
    delta["type"] === "text_delta" ? delta["text"]
    : delta["type"] === "thinking_delta" ? delta["thinking"]
    : delta["type"] === "input_json_delta" ? delta["partial_json"]
    : undefined;
  return typeof piece === "string" && piece !== "";
}

function usageOf(u: unknown): Usage {
  const usage = emptyUsage();
  if (!isRecord(u)) return usage;
  usage.input = count(u["input_tokens"]);
  usage.output = count(u["output_tokens"]);
  usage.cache_read = count(u["cache_read_input_tokens"]);
  usage.cache_write = count(u["cache_creation_input_tokens"]);
  return usage;
}

function stopOf(reason: unknown): Stop {
  switch (reason) {
    case "tool_use":
    case "max_tokens":
    case "refusal":
    case "pause_turn":
      return reason;
    default:
      return "end_turn";
  }
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (isRecord(c) && typeof c["text"] === "string" ? c["text"] : isRecord(c) ? `[${String(c["type"])}]` : ""))
      .join("");
  }
  return content === undefined || content === null ? "" : JSON.stringify(content);
}

/** Runs one `claude -p` to its end. Never rejects. */
export function runClaude(o: ClaudeRunOptions): Promise<ClaudeRunResult> {
  return new Promise((resolve) => {
    if (o.signal.aborted) {
      resolve({ reason: "interrupted" });
      return;
    }
    const tag = randomBytes(8).toString("hex"); // inherited by everything the run starts
    let child: ChildProcess;
    try {
      child = spawn(o.command, claudeArgs(o), {
        cwd: o.cwd,
        detached: true, // its own process group
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...(o.baseEnv ?? process.env), ...o.env, [RUN_TAG_VAR]: tag },
      });
    } catch (err) {
      resolve({ reason: "error", error: `cannot start ${o.command}: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    let sessionId = o.sessionId;
    let finished = false;
    // "open": frames may be written; "closed": stdin is closed, or about to be; "dropped": a held
    // result became final with frames unread, which no later replay counts as read.
    let input: "open" | "closed" | "dropped" = "open";
    let holdTimer: NodeJS.Timeout | undefined;
    // `said`: the result's own text, empty when it has none; `text` falls back to its subtype.
    let result: { isError: boolean; text: string; said: string; subtype: string; costMicros: number } | null = null;
    let stderr = "";
    let resultTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let trackTimer: NodeJS.Timeout | undefined;
    const known = new Map<number, TreeMember>(); // seen below Claude Code, by pid
    let ending: Promise<unknown> | null = null;
    let countedMicros = 0; // of this run's cost, what its messages already carry
    let lastModel = "claude/unknown";
    // `trackedAt` and `heardAt` are on the monotonic clock (`performance.now()`), never yet at the
    // start. They live in memory only and are compared only with it, so a change of the wall clock
    // neither holds a look or an activity back nor sends one early.
    let trackedAt = Number.NEGATIVE_INFINITY;
    let trackSoon: NodeJS.Timeout | undefined;
    // The model's output as it is written: told to the sink at most once a gap, and once more at its end.
    let heardAt = Number.NEGATIVE_INFINITY;
    let heardSoon: NodeJS.Timeout | undefined;
    const heard = (): void => {
      heardAt = performance.now();
      o.sink.activity?.();
    };
    let recordPath: string | null = null;
    // An assistant message is held until the next event, so the run's cost can be added to the last one.
    // `carries`: this row holds its model call's usage (the first row of its message id).
    let pending: { id: string; carries: boolean; model: string; content: Content[]; usage: Usage; stop: Stop } | null = null;
    // When each tool call's line was read, on the monotonic clock: its result's time is measured from it.
    const callStarted = new Map<string, number>();
    const counted = new Set<string>(); // message ids whose usage a row already carries
    let reported = emptyUsage(); // the tokens rows have carried since the last result

    // When the usage limit resets (ms), from the `rate_limit_event` lines: the last one that refused a
    // request, else the last one. Null: that one named no time, or it asks for credits to be bought.
    let limitResets: { refused: boolean; ms: number | null } | null = null;

    const flush = (): void => {
      if (pending === null) return;
      const { carries, ...message } = pending;
      pending = null;
      if (carries) reported = addUsage(reported, { ...message.usage, cost_usd_micros: 0 });
      o.sink.assistant(message);
    };

    /** Stops Claude Code and everything below it, once; later calls get the same promise. */
    const endTree = (): Promise<unknown> => {
      if (ending === null) {
        clearInterval(trackTimer);
        clearTimeout(trackSoon);
        ending = stopTree(child.pid, [...known.values()], KILL_GRACE_MS, DEFAULT_SOURCE, tag);
      }
      return ending;
    };

    const finish = (r: ClaudeRunResult): void => {
      if (finished) return;
      finished = true;
      input = "closed";
      clearTimeout(resultTimer);
      clearTimeout(holdTimer);
      clearTimeout(closeTimer);
      clearInterval(trackTimer);
      clearTimeout(heardSoon);
      child.stdin?.destroy();
      o.signal.removeEventListener("abort", onAbort);
      // Nothing it started outlives the run: wait for the grace, then settle.
      void endTree().then(() => {
        if (recordPath !== null) {
          try {
            unlinkSync(recordPath);
          } catch {
            // gone already
          }
        }
        resolve({ ...r, ...(sessionId !== undefined ? { sessionId } : {}) });
      });
    };

    const onAbort = (): void => {
      input = "closed";
      void endTree();
    };
    o.signal.addEventListener("abort", onAbort, { once: true });

    /** Remembers what runs below Claude Code now, and rewrites the record when that grows. */
    const track = (): void => {
      if (child.pid === undefined || ending !== null) return;
      trackedAt = performance.now();
      const table = processTable();
      const alive = new Map(table.map((p) => [p.pid, p.start]));
      for (const [pid, m] of known) if (alive.get(pid) !== m.start) known.delete(pid); // ended
      let grew = false;
      for (const d of descendants(child.pid, table)) {
        if (known.get(d.pid)?.start === d.start) continue;
        known.set(d.pid, d);
        grew = true;
      }
      if (grew && recordPath !== null) {
        try {
          writeFileSync(recordPath, recordText(child.pid, known.values(), tag));
        } catch {
          // the run still works; only a crash's cleanup would miss these
        }
      }
    };

    child.on("error", (err) => finish({ reason: "error", error: `cannot start ${o.command}: ${err.message}` }));

    const pid = child.pid;
    if (pid !== undefined) {
      try {
        const start = processStartTime(pid);
        if (start !== null) {
          mkdirSync(o.processGroupsDir, { recursive: true, mode: 0o700 });
          recordPath = join(o.processGroupsDir, `${pid}-${start}`);
          writeFileSync(recordPath, recordText(pid, [], tag));
        }
      } catch {
        recordPath = null; // the run still works; only a crash's cleanup would miss it
      }
      trackTimer = setInterval(track, TRACK_MS);
    }

    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = (stderr + chunk.toString("utf8")).slice(-STDERR_KEEP);
    });
    child.stdin?.on("error", () => {});
    const frame = (text: string): string => `${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`;
    child.stdin?.write(frame(o.input));
    // The frames written after the first, not yet read, oldest first. Claude Code reads them in that
    // order, and replays each it reads; the first replay is of the run's own message.
    const unread: Array<(ownTurn: boolean) => void> = [];
    let promptRead = false;
    /** Closes stdin once: Claude Code ends when it has read what was written. */
    const closeInput = (): void => {
      if (input !== "open") return;
      input = "closed";
      child.stdin?.end();
    };
    const feed: ClaudeFeed = (text, read) => {
      if (input !== "open" || finished || ending !== null || child.stdin === null || child.stdin.writableEnded || child.stdin.destroyed) return false;
      child.stdin.write(frame(text));
      unread.push(read);
      return true;
    };
    o.onFeed?.(feed);

    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      let m: unknown;
      try {
        m = JSON.parse(line);
      } catch {
        return; // not ours to read
      }
      if (!isRecord(m)) return;
      // A piece of the model's output as it is written. It says the member is still working, and
      // nothing else: it is not recorded, and no other line's handling sees it (no look below
      // Claude Code, no new turn).
      if (m["type"] === "stream_event") {
        if (finished || !isOutputDelta(m)) return;
        const gap = heardAt + TRACK_GAP_MS - performance.now();
        if (gap <= 0) heard();
        else heardSoon ??= setTimeout(() => {
          heardSoon = undefined;
          heard();
        }, gap);
        return;
      }
      // Throttled, with a look at the end of the gap, so a line right after another is not missed.
      const wait = trackedAt + TRACK_GAP_MS - performance.now();
      if (wait <= 0) track();
      else trackSoon ??= setTimeout(() => {
        trackSoon = undefined;
        track();
      }, wait);
      // A new turn after a result (a background command ended, say): wait for that turn's result.
      if (m["type"] === "assistant" || m["type"] === "user" || (m["type"] === "system" && m["subtype"] === "init")) {
        clearTimeout(resultTimer);
      }
      if (typeof m["session_id"] === "string" && m["session_id"] !== sessionId) {
        sessionId = m["session_id"];
        o.sink.session(sessionId);
      }
      switch (m["type"]) {
        case "assistant": {
          const msg = isRecord(m["message"]) ? m["message"] : {};
          if (m["parent_tool_use_id"]) return; // a subagent's inner step: its result arrives as a tool_result
          const id = typeof msg["id"] === "string" ? msg["id"] : `m${Date.now()}`;
          if (pending !== null && pending.id !== id) flush();
          lastModel = `claude/${String(msg["model"] ?? "unknown")}`;
          if (pending === null) {
            // One model call arrives as several lines with the same id and usage: count it once.
            pending = { id, carries: !counted.has(id), model: lastModel, content: [], usage: emptyUsage(), stop: "end_turn" };
            counted.add(id);
          }
          for (const c of Array.isArray(msg["content"]) ? msg["content"] : []) {
            if (!isRecord(c)) continue;
            if (c["type"] === "text" && typeof c["text"] === "string") pending.content.push({ type: "text", text: c["text"] });
            else if (c["type"] === "thinking" && typeof c["thinking"] === "string") pending.content.push({ type: "thinking", text: c["thinking"] });
            else if (c["type"] === "tool_use" && typeof c["id"] === "string") {
              pending.content.push(nativeToolCall(c["id"], String(c["name"] ?? "?"), c["input"] ?? {}));
              callStarted.set(c["id"], performance.now());
            }
          }
          if (pending.carries) pending.usage = usageOf(msg["usage"]);
          pending.stop = stopOf(msg["stop_reason"] ?? (pending.content.some((c) => c.type === "tool_call") ? "tool_use" : "end_turn"));
          return;
        }
        case "user": {
          if (m["parent_tool_use_id"]) return;
          if (m["isReplay"] === true) {
            // Claude Code has read a frame. After a held result, this starts a turn of its own.
            flush();
            const ownTurn = holdTimer !== undefined;
            clearTimeout(holdTimer);
            holdTimer = undefined;
            if (!promptRead) promptRead = true;
            else if (input !== "dropped") unread.shift()?.(ownTurn);
            return;
          }
          const msg = isRecord(m["message"]) ? m["message"] : {};
          const content = Array.isArray(msg["content"]) ? msg["content"] : [];
          for (const c of content) {
            if (!isRecord(c) || c["type"] !== "tool_result" || typeof c["tool_use_id"] !== "string") continue;
            flush();
            // Its time, in whole ms, from its call's line; a result whose call was not seen gets 0.
            const started = callStarted.get(c["tool_use_id"]);
            const ms = started === undefined ? 0 : Math.round(performance.now() - started);
            o.sink.toolResult({ callId: c["tool_use_id"], text: resultText(c["content"]), isError: c["is_error"] === true, ms });
          }
          return;
        }
        case "result": {
          // The session's total so far; a resumed session's total includes its earlier runs.
          const total = Math.round((typeof m["total_cost_usd"] === "number" ? m["total_cost_usd"] : 0) * 1_000_000);
          const resumed = o.sessionId !== undefined && sessionId === o.sessionId;
          const costMicros = resumed ? Math.max(0, total - (o.sessionCostMicros ?? 0)) : total;
          // A run can have several results, each reporting all it has cost so far.
          const added = Math.max(0, costMicros - countedMicros);
          countedMicros = Math.max(countedMicros, costMicros);
          // The result's usage is exact for its turn. The rows read theirs mid-stream, so they are
          // short of output tokens; and a turn with no row at all has only the result's.
          const exact = usageOf(m["usage"]);
          const pendingWas = pending !== null;
          const seen = pending !== null && pending.carries ? addUsage(reported, pending.usage) : reported;
          const sawInput = seen.input + seen.cache_read + seen.cache_write > 0;
          const short: Usage = {
            ...emptyUsage(),
            input: sawInput ? 0 : exact.input,
            cache_read: sawInput ? 0 : exact.cache_read,
            cache_write: sawInput ? 0 : exact.cache_write,
            output: Math.max(0, exact.output - seen.output),
            cost_usd_micros: added,
          };
          // Under Code Mode a model call that only runs a script has no line of its own in the
          // stream: what it read is in the result alone. That goes in a row of its own, so the
          // ledger counts it as a call (one, however many such calls the turn had).
          const unseen: Usage = {
            ...emptyUsage(),
            input: sawInput ? Math.max(0, exact.input - seen.input) : 0,
            cache_read: sawInput ? Math.max(0, exact.cache_read - seen.cache_read) : 0,
            cache_write: sawInput ? Math.max(0, exact.cache_write - seen.cache_write) : 0,
          };
          const hasUnseen = unseen.input + unseen.cache_read + unseen.cache_write > 0;
          if (pending !== null) {
            pending.usage = { ...addUsage(pending.usage, short), ...(hasUnseen ? {} : { session_cost_usd_micros: total }) };
          } else if (!hasUnseen && (added > 0 || short.output + short.input + short.cache_read + short.cache_write > 0)) {
            // A turn with no message of its own to carry its cost: record the cost alone.
            o.sink.assistant({ model: lastModel, content: [], usage: { ...short, session_cost_usd_micros: total }, stop: "end_turn" });
          }
          flush();
          if (hasUnseen) {
            o.sink.assistant({ model: lastModel, content: [], usage: { ...unseen, ...(pendingWas ? {} : { output: short.output, cost_usd_micros: added }), session_cost_usd_micros: total }, stop: "end_turn" });
          }
          reported = emptyUsage();
          track(); // Claude Code may exit soon: see what it leaves while it is still the parent
          const said = typeof m["result"] === "string" ? m["result"] : "";
          const subtype = String(m["subtype"] ?? "");
          result = { isError: m["is_error"] === true, text: typeof m["result"] === "string" ? said : subtype, said, subtype, costMicros };
          clearTimeout(resultTimer);
          clearTimeout(holdTimer);
          holdTimer = undefined;
          if (!result.isError && input === "open" && (!promptRead || unread.length > 0)) {
            // A frame written to it is not read yet, or its own message is not (a result before that
            // is of a turn Claude Code started itself): hold this result for the turn that reads it.
            // After the hold it is final: the run ends now, and what was not read wakes the member again.
            holdTimer = setTimeout(() => {
              holdTimer = undefined;
              input = "dropped";
              child.stdin?.end();
              void endTree();
            }, o.frameHoldMs ?? FRAME_HOLD_MS);
            return;
          }
          closeInput();
          resultTimer = setTimeout(() => void endTree(), o.resultGraceMs ?? RESULT_GRACE_MS);
          return;
        }
        case "rate_limit_event": {
          const info = isRecord(m["rate_limit_info"]) ? m["rate_limit_info"] : {};
          const refused = info["status"] === "rejected";
          if (limitResets?.refused === true && !refused) return;
          const at = info["resetsAt"]; // in seconds
          const known = typeof at === "number" && Number.isFinite(at) && at > 0 && info["errorCode"] !== "credits_required";
          limitResets = { refused, ms: known ? Math.round(at * 1000) : null };
          return;
        }
        case "system": {
          if (m["subtype"] !== "compact_boundary") return;
          flush(); // the messages before the compaction come before it in the trace
          const meta = isRecord(m["compact_metadata"]) ? m["compact_metadata"] : {};
          const before = meta["pre_tokens"];
          o.sink.compacted?.({
            ...(typeof meta["trigger"] === "string" ? { trigger: meta["trigger"] } : {}),
            ...(typeof before === "number" && Number.isInteger(before) && before >= 0 ? { tokensBefore: before } : {}),
          });
          return;
        }
        default:
          return;
      }
    });

    child.on("exit", () => {
      if (input === "open") input = "closed"; // no more frames: none could be read
      // A leftover may hold the pipes open, so 'close' would never come.
      closeTimer = setTimeout(() => {
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, CLOSE_WAIT_MS);
    });

    child.on("close", (code) => {
      flush();
      if (o.signal.aborted) {
        finish({ reason: "interrupted" });
        return;
      }
      const tail = stderr.trim();
      // A run that resumed a session and failed may have failed because the session is gone. What
      // it said of the failure tells: an error result's own text, or else what it wrote to stderr
      // (also when it gave no result at all). A run that ended well is never judged by its text.
      const failure = result === null ? tail : result.isError ? result.said.trim() || tail || `claude returned an error result (${result.subtype})` : null;
      if (o.sessionId !== undefined && failure !== null && isLostSession(failure)) {
        finish({ reason: "error", error: `session ${o.sessionId} is gone`, resumeFailed: true });
        return;
      }
      if (result === null) {
        finish({ reason: "error", error: `${o.command} exited with ${String(code)} before finishing${tail !== "" ? `: ${tail.slice(-500)}` : ""}` });
        return;
      }
      if (result.isError) {
        const resets = limitResets?.ms ?? null;
        const limited = isUsageLimit(result.text) ? { limited: true, ...(resets !== null ? { limitResetsMs: resets } : {}) } : {};
        finish({ reason: "error", error: `claude: ${result.text.slice(0, 500) || "error"}`, ...limited });
        return;
      }
      finish({ reason: "done" });
    });
  });
}

export type { Content };
