/**
 * The Claude Code driver: a member whose `driver` is "claude" works through the `claude` CLI instead
 * of the daemon's own model loop. Each run is one `claude -p` process:
 *
 * - The wake text (and any project context that changed) goes in as one stream-json user message.
 * - `--resume <session>` continues the member's Claude Code session from its last run, so Claude Code
 *   keeps its own history; the session id is recorded as a `context` row of kind "claude_session".
 * - Its stream-json output becomes the member's trace: `assistant_message` and `tool_result` rows, in
 *   the same shapes as a daemon member's, with the run's cost from the final `result`.
 * - Board tools are Claude Code tools: a small MCP server (`daemon member-mcp`, as `daemon-mcp`) offers
 *   them as `mcp__daemon__board_post` and so on, and calls `member.tool` on the daemon's network door
 *   with the run's member token. The shell command `daemon-board <tool> '<json>'` does the same.
 * - Claude Code reports the whole session's cost when a run ends; the run's own cost is that total less
 *   the total the run started from, and the total is kept in the usage as `session_cost_usd_micros`.
 * - Tokens are counted once per model call. Claude Code prints one `assistant` line per content block,
 *   each with the call's message id and the same usage, so only the first row of a message id carries
 *   the usage. That usage is read while the reply streams and holds few of its output tokens, so each
 *   `result` (whose usage is exact, for its turn) adds the output tokens the rows are short of.
 * - A run stopped by Claude Code's usage limit is marked `limited`, so the board holds the member.
 * - The process runs in its own process group, recorded like a shell command's. Claude Code gives
 *   each shell a group of its own, so the driver also looks below it every second and adds what it
 *   finds (pid and start time) to the record. However a run ends (its result, a stop, a crash of
 *   Claude Code), everything under it is stopped: SIGTERM, then SIGKILL after a grace. Every process
 *   of the run also carries a tag in its environment, so one that left the tree before it was seen
 *   (`setsid nohup ... &`) is still found. After a crash of the daemon, the next start's sweep stops
 *   what the record names, the tag included.
 * - Claude Code stays up while a background command of its runs, such as a server. So a run does not
 *   wait for it: if no new turn starts within a grace period after a `result`, the driver ends
 *   Claude Code and everything under it, and the run settles by that result.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { DEFAULT_SOURCE, descendants, processStartTime, processTable, RUN_TAG_VAR, recordText, stopTree, type TreeMember } from "../../agent/tools/processes.js";
import { addUsage, emptyUsage, nativeToolCall, type Content, type SettleReason, type Stop, type Usage } from "../../proto/events.js";

export const CLAUDE_SESSION_KIND = "claude_session";
const KILL_GRACE_MS = 2000;
/** How long Claude Code may stay up after a result, with no new turn, before the run ends it. */
const RESULT_GRACE_MS = 10_000;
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
}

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
  /** Run with the project's settings only. */
  leanSession?: boolean;
  /** The whole environment of the run; unset: the daemon's own with `env` added. */
  baseEnv?: Readonly<Record<string, string>>;
  /** The session to continue. */
  sessionId?: string;
  /** What that session had cost before this run (micro-dollars): Claude Code reports a session's total. */
  sessionCostMicros?: number;
  /** An MCP config file giving the board's tools; none: no MCP servers at all. */
  mcpConfig?: string;
  systemPrompt: string;
  input: string;
  processGroupsDir: string;
  /** Overrides RESULT_GRACE_MS. */
  resultGraceMs?: number;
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
}

/** How Claude Code says a usage or rate limit stopped it. */
const LIMIT_TEXT = /hit your .*limit|usage limit|limit reached|rate limit|out of extra usage/i;

/** True when Claude Code's error says a usage limit stopped it. */
export function isUsageLimit(text: string): boolean {
  return LIMIT_TEXT.test(text);
}

export function claudeArgs(
  o: Pick<ClaudeRunOptions, "permissionMode" | "allowedTools" | "deniedTools" | "model" | "effort" | "sessionId" | "systemPrompt" | "mcpConfig" | "pluginDir" | "codeMode" | "leanSession">,
): string[] {
  return [
    "-p",
    "--output-format",
    "stream-json",
    "--input-format",
    "stream-json",
    "--verbose",
    "--permission-mode",
    o.permissionMode,
    ...(o.allowedTools.length > 0 ? ["--allowedTools", o.allowedTools.join(",")] : []),
    // Deny rules hold in every permission mode. One argument each: a rule may hold a comma.
    ...(o.deniedTools !== undefined && o.deniedTools.length > 0 ? ["--disallowedTools", ...o.deniedTools] : []),
    ...(o.model !== undefined ? ["--model", o.model] : []),
    ...(o.effort !== undefined ? ["--effort", o.effort] : []),
    ...(o.sessionId !== undefined ? ["--resume", o.sessionId] : []),
    // The member plugin: the board tools, and Claude Code's own team tools gone.
    ...(o.pluginDir !== undefined ? ["--plugin-dir", o.pluginDir] : []),
    // Under -p, Code Mode is taken only from the env block of --settings, never from the environment.
    ...(o.codeMode === true ? ["--settings", JSON.stringify({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } })] : []),
    // Only the project's own settings: none of the user's plugins, skills, hooks or settings.
    ...(o.leanSession === true ? ["--setting-sources", "project"] : []),
    "--append-system-prompt",
    o.systemPrompt,
    // Only the board's MCP server (or none): never the user's own MCP servers.
    "--strict-mcp-config",
    "--mcp-config",
    o.mcpConfig ?? '{"mcpServers":{}}',
  ];
}

type Raw = Record<string, unknown>;
const isRecord = (v: unknown): v is Raw => typeof v === "object" && v !== null && !Array.isArray(v);
const count = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.round(v) : 0);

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
    let result: { isError: boolean; text: string; costMicros: number } | null = null;
    let stderr = "";
    let resultTimer: NodeJS.Timeout | undefined;
    let closeTimer: NodeJS.Timeout | undefined;
    let trackTimer: NodeJS.Timeout | undefined;
    const known = new Map<number, TreeMember>(); // seen below Claude Code, by pid
    let ending: Promise<unknown> | null = null;
    let countedMicros = 0; // of this run's cost, what its messages already carry
    let lastModel = "claude/unknown";
    let trackedAt = 0;
    let trackSoon: NodeJS.Timeout | undefined;
    let recordPath: string | null = null;
    // An assistant message is held until the next event, so the run's cost can be added to the last one.
    // `carries`: this row holds its model call's usage (the first row of its message id).
    let pending: { id: string; carries: boolean; model: string; content: Content[]; usage: Usage; stop: Stop } | null = null;
    const callStarted = new Map<string, number>();
    const counted = new Set<string>(); // message ids whose usage a row already carries
    let reported = emptyUsage(); // the tokens rows have carried since the last result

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
      clearTimeout(resultTimer);
      clearTimeout(closeTimer);
      clearInterval(trackTimer);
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
      void endTree();
    };
    o.signal.addEventListener("abort", onAbort, { once: true });

    /** Remembers what runs below Claude Code now, and rewrites the record when that grows. */
    const track = (): void => {
      if (child.pid === undefined || ending !== null) return;
      trackedAt = Date.now();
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
    child.stdin?.end(`${JSON.stringify({ type: "user", message: { role: "user", content: o.input } })}\n`);

    const lines = createInterface({ input: child.stdout! });
    lines.on("line", (line) => {
      let m: unknown;
      try {
        m = JSON.parse(line);
      } catch {
        return; // not ours to read
      }
      if (!isRecord(m)) return;
      // Throttled, with a look at the end of the gap, so a line right after another is not missed.
      const wait = trackedAt + TRACK_GAP_MS - Date.now();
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
              callStarted.set(c["id"], Date.now());
            }
          }
          if (pending.carries) pending.usage = usageOf(msg["usage"]);
          pending.stop = stopOf(msg["stop_reason"] ?? (pending.content.some((c) => c.type === "tool_call") ? "tool_use" : "end_turn"));
          return;
        }
        case "user": {
          if (m["parent_tool_use_id"]) return;
          const msg = isRecord(m["message"]) ? m["message"] : {};
          const content = Array.isArray(msg["content"]) ? msg["content"] : [];
          for (const c of content) {
            if (!isRecord(c) || c["type"] !== "tool_result" || typeof c["tool_use_id"] !== "string") continue;
            flush();
            const started = callStarted.get(c["tool_use_id"]) ?? Date.now();
            o.sink.toolResult({ callId: c["tool_use_id"], text: resultText(c["content"]), isError: c["is_error"] === true, ms: Date.now() - started });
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
          result = { isError: m["is_error"] === true, text: typeof m["result"] === "string" ? m["result"] : String(m["subtype"] ?? ""), costMicros };
          clearTimeout(resultTimer);
          resultTimer = setTimeout(() => void endTree(), o.resultGraceMs ?? RESULT_GRACE_MS);
          return;
        }
        default:
          return;
      }
    });

    child.on("exit", () => {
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
      const said = `${result?.text ?? ""}\n${tail}`;
      if (o.sessionId !== undefined && /no conversation found/i.test(said)) {
        finish({ reason: "error", error: `session ${o.sessionId} is gone`, resumeFailed: true });
        return;
      }
      if (result === null) {
        finish({ reason: "error", error: `${o.command} exited with ${String(code)} before finishing${tail !== "" ? `: ${tail.slice(-500)}` : ""}` });
        return;
      }
      if (result.isError) {
        finish({ reason: "error", error: `claude: ${result.text.slice(0, 500) || "error"}`, ...(isUsageLimit(result.text) ? { limited: true } : {}) });
        return;
      }
      finish({ reason: "done" });
    });
  });
}

/** The wrapper Claude Code's shell calls for board tools; written once per daemon into `<dir>/daemon-board`. */
export function writeBoardCommand(dir: string, node: string, cli: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const path = join(dir, "daemon-board");
  const q = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
  writeFileSync(path, `#!/bin/sh\nexec ${q(node)} ${q(cli)} member-tool "$@"\n`, { mode: 0o755 });
  writeFileSync(join(dir, "daemon-mcp"), `#!/bin/sh\nexec ${q(node)} ${q(cli)} member-mcp "$@"\n`, { mode: 0o755 });
  return path;
}

/**
 * Writes the MCP config for one run (0600: it holds the run's token) and returns its path. Claude Code
 * starts `daemon-mcp` from it, which offers the board tools as `mcp__daemon__<tool>`.
 */
export function writeMcpConfig(file: string, bin: string, env: Readonly<Record<string, string>>): string {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, JSON.stringify({ mcpServers: { daemon: { type: "stdio", command: join(bin, "daemon-mcp"), args: [], env } } }), { mode: 0o600 });
  return file;
}

/** The part of a Claude Code member's system prompt that explains its board command. */
export function claudeBoardHelp(tools: readonly string[], desktop = false, checked = false): string {
  const lines = [
    "You are a member of a daemon board, and you run as Claude Code.",
    // The names only: each tool's own schema says what it takes, for this member.
    `Your board tools are the mcp__daemon__* tools: ${tools.filter((t) => !t.startsWith("desktop_")).join(", ")}. Call them directly; a long, multi-line body is fine.`,
    "Only if those tools are missing, use the shell command `daemon-board <tool> '<json args>'` instead.",
    "Nobody reads your final reply: anything the board should know, post it with board_post, and wake whoever must act on it.",
    "Your run ends with your final reply, and anything you left running (a server, a background command) is stopped soon after. So wait for the commands you need before you reply, and never say a server of yours is still running.",
  ];
  if (checked) {
    lines.push(
      "Shell commands: some are allowed without asking and the rest are refused, since nobody is there to approve them. So run one simple command per call from your working directory: no `cd other/dir && ...`, no `(...)` subshells, no `;` chains, and use relative paths like `.venv/bin/pytest`. Write files only inside your working directory (not /tmp). If a command is refused, do not retry variations of it: do without it, or ask on the board.",
    );
  } else {
    lines.push("Shell commands run without asking anyone, so take care: work inside your working directory, and ask on the board before deleting anything you did not create.");
  }
  lines.push("The daemon's own files (its config, token and database) are not yours to read: if a board tool refuses something, its message says what to do instead.");
  if (desktop) {
    lines.push(
      "Desktop tools, also mcp__daemon__* tools: desktop_screenshot {window?, monitor?, delay_ms?} (prints the PNG's path: open it with your Read tool to see it); desktop_windows {}; desktop_focus {window}; desktop_click {x, y, button?, double?}; desktop_scroll {x, y, direction, amount?}; desktop_type {text}; desktop_key {keys}; desktop_open {target, args?}.",
      "Example: desktop_open {target: \"https://example.com\"}, then desktop_screenshot {delay_ms: 2000}, then Read the printed path.",
    );
  }
  return lines.join("\n");
}

export type { Content };
