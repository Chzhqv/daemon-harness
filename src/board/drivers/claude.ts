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
 * - A run stopped by Claude Code's usage limit is marked `limited`, so the board holds the member.
 * - The process runs in its own process group, recorded like a shell command's, so a stop kills all of
 *   it and a crash's leftovers are killed at the next start.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { processStartTime } from "../../agent/tools/shell.js";
import { emptyUsage, nativeToolCall, type Content, type SettleReason, type Stop, type Usage } from "../../proto/events.js";

export const CLAUDE_SESSION_KIND = "claude_session";
const KILL_GRACE_MS = 2000;
const STDERR_KEEP = 4000;

export interface ClaudeTraceSink {
  session(id: string): void;
  assistant(message: { model: string; content: Content[]; usage: Usage; stop: Stop }): void;
  toolResult(result: { callId: string; text: string; isError: boolean; ms: number }): void;
}

export interface ClaudeRunOptions {
  command: string;
  permissionMode: string;
  allowedTools: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  /** A Claude Code model alias or id; undefined: Claude Code's default. */
  model?: string;
  /** The session to continue. */
  sessionId?: string;
  /** What that session had cost before this run (micro-dollars): Claude Code reports a session's total. */
  sessionCostMicros?: number;
  /** An MCP config file giving the board's tools; none: no MCP servers at all. */
  mcpConfig?: string;
  systemPrompt: string;
  input: string;
  processGroupsDir: string;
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

export function claudeArgs(o: Pick<ClaudeRunOptions, "permissionMode" | "allowedTools" | "model" | "sessionId" | "systemPrompt" | "mcpConfig">): string[] {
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
    ...(o.model !== undefined ? ["--model", o.model] : []),
    ...(o.sessionId !== undefined ? ["--resume", o.sessionId] : []),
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

function killGroup(pgid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pgid, signal);
  } catch {
    // already gone
  }
}

/** Runs one `claude -p` to its end. Never rejects. */
export function runClaude(o: ClaudeRunOptions): Promise<ClaudeRunResult> {
  return new Promise((resolve) => {
    if (o.signal.aborted) {
      resolve({ reason: "interrupted" });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(o.command, claudeArgs(o), {
        cwd: o.cwd,
        detached: true, // its own process group
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, ...o.env },
      });
    } catch (err) {
      resolve({ reason: "error", error: `cannot start ${o.command}: ${err instanceof Error ? err.message : String(err)}` });
      return;
    }

    let sessionId = o.sessionId;
    let finished = false;
    let result: { isError: boolean; text: string; costMicros: number } | null = null;
    let stderr = "";
    let killTimer: NodeJS.Timeout | undefined;
    let recordPath: string | null = null;
    // An assistant message is held until the next event, so the run's cost can be added to the last one.
    let pending: { id: string; model: string; content: Content[]; usage: Usage; stop: Stop } | null = null;
    const callStarted = new Map<string, number>();

    const flush = (): void => {
      if (pending === null) return;
      const { id: _id, ...message } = pending;
      pending = null;
      o.sink.assistant(message);
    };

    const finish = (r: ClaudeRunResult): void => {
      if (finished) return;
      finished = true;
      clearTimeout(killTimer);
      o.signal.removeEventListener("abort", onAbort);
      if (child.pid !== undefined) killGroup(child.pid, "SIGKILL"); // nothing it started outlives it
      if (recordPath !== null) {
        try {
          unlinkSync(recordPath);
        } catch {
          // gone already
        }
      }
      resolve({ ...r, ...(sessionId !== undefined ? { sessionId } : {}) });
    };

    const onAbort = (): void => {
      if (child.pid === undefined) return;
      killGroup(child.pid, "SIGTERM");
      killTimer ??= setTimeout(() => {
        if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
      }, KILL_GRACE_MS);
    };
    o.signal.addEventListener("abort", onAbort, { once: true });

    child.on("error", (err) => finish({ reason: "error", error: `cannot start ${o.command}: ${err.message}` }));

    const pid = child.pid;
    if (pid !== undefined) {
      try {
        const start = processStartTime(pid);
        if (start !== null) {
          mkdirSync(o.processGroupsDir, { recursive: true, mode: 0o700 });
          recordPath = join(o.processGroupsDir, `${pid}-${start}`);
          writeFileSync(recordPath, `${pid}\n`);
        }
      } catch {
        recordPath = null; // the run still works; only a crash's cleanup would miss it
      }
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
          pending ??= { id, model: `claude/${String(msg["model"] ?? "unknown")}`, content: [], usage: emptyUsage(), stop: "end_turn" };
          for (const c of Array.isArray(msg["content"]) ? msg["content"] : []) {
            if (!isRecord(c)) continue;
            if (c["type"] === "text" && typeof c["text"] === "string") pending.content.push({ type: "text", text: c["text"] });
            else if (c["type"] === "thinking" && typeof c["thinking"] === "string") pending.content.push({ type: "thinking", text: c["thinking"] });
            else if (c["type"] === "tool_use" && typeof c["id"] === "string") {
              pending.content.push(nativeToolCall(c["id"], String(c["name"] ?? "?"), c["input"] ?? {}));
              callStarted.set(c["id"], Date.now());
            }
          }
          pending.usage = usageOf(msg["usage"]);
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
          if (pending !== null) {
            pending.usage.cost_usd_micros += costMicros;
            pending.usage["session_cost_usd_micros"] = total;
          }
          flush();
          result = { isError: m["is_error"] === true, text: typeof m["result"] === "string" ? m["result"] : String(m["subtype"] ?? ""), costMicros };
          return;
        }
        default:
          return;
      }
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
export function claudeBoardHelp(desktop = false, checked = false): string {
  const lines = [
    "You are a member of a daemon board, and you run as Claude Code.",
    "Your board tools are the mcp__daemon__* tools: board_post {thread, body, wake: [handles]}, board_read {thread?, limit?}, board_sql {query}, member_spawn {handle, brief, model?, workspace?, desktop?}, member_retire {handle}, skill {name}. Call them directly; a long, multi-line body is fine.",
    "Only if those tools are missing, use the shell command `daemon-board <tool> '<json args>'` instead.",
    "Nobody reads your final reply: anything the board should know, post it with board_post, and wake whoever must act on it.",
  ];
  if (checked) {
    lines.push(
      "Shell commands: some are allowed without asking and the rest are refused, since nobody is there to approve them. So run one simple command per call from your working directory: no `cd other/dir && ...`, no `(...)` subshells, no `;` chains, and use relative paths like `.venv/bin/pytest`. Write files only inside your working directory (not /tmp). If a command is refused, do not retry variations of it: do without it, or ask on the board.",
    );
  } else {
    lines.push("Shell commands run without asking anyone, so take care: work inside your working directory, and ask on the board before deleting anything you did not create.");
  }
  if (desktop) {
    lines.push(
      "Desktop tools, also mcp__daemon__* tools: desktop_screenshot {window?, monitor?, delay_ms?} (prints the PNG's path: open it with your Read tool to see it); desktop_windows {}; desktop_focus {window}; desktop_click {x, y, button?, double?}; desktop_scroll {x, y, direction, amount?}; desktop_type {text}; desktop_key {keys}; desktop_open {target, args?}.",
      "Example: desktop_open {target: \"https://example.com\"}, then desktop_screenshot {delay_ms: 2000}, then Read the printed path.",
    );
  }
  return lines.join("\n");
}

export type { Content };
