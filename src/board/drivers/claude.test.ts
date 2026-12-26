/**
 * Phase H: Claude Code members. A fake `claude` (test/helpers/fake-claude.mjs) speaks stream-json;
 * the driver must start it with the right flags, record its steps in the trace, resume its session,
 * stop it on interrupt, and let it reach the board through the member plugin and the member socket.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../../test/helpers/fake-model.js";
import { CLAUDE_DEFAULT_PERMISSION_MODE, claudeAllowedTools, claudeDeniedTools, type ClaudeDriverConfig, type ResolvedModel } from "../../config.js";
import { DaemonHandler, type DaemonControl } from "../../daemon/handler.js";
import { openHttpDoor, type HttpDoor } from "../../daemon/http.js";
import { openMemberApi, type MemberApi } from "../../daemon/member-api.js";
import { ThreadRegistry } from "../../daemon/registry.js";
import { MemberTokens, ownerToken } from "../../daemon/tokens.js";
import { processStartTime } from "../../agent/tools/shell.js";
import { sweepOrphans } from "../../daemon/orphans.js";
import { statePaths, type StatePaths } from "../../paths.js";
import { TraceEventSchema, type BoardLedger } from "../../proto/board.js";
import type { Notice, BoardRuntime } from "../board.js";
import { BoardHub } from "../hub.js";
import { BoardStore } from "../store.js";
import { claudeArgs, runClaude } from "./claude.js";
import * as claudeModule from "./claude.js";
import { memberBaseEnv } from "./claude-plugin.js";
import { boardTool, boardToolSchemas, memberPrompt } from "../member.js";
import { Desktop, type DesktopRunner } from "../../desktop/desktop.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../../../test/helpers/fake-claude.mjs", import.meta.url));

let root: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let notices: Notice[];
let door: HttpDoor;
let api: MemberApi;
let work: string;
let scenario: string;
let log: string;
let desktop: Desktop;
/** False: no provider is configured, so the daemon driver cannot run anyone. */
let providers: boolean;
let claudeConfig: ClaudeDriverConfig;

async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function script(s: Record<string, unknown[][]>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

async function runs(): Promise<{ member: string; args: string[]; input: string; cwd: string; hasToken: boolean; env: string[]; tmp: string | null; strict: string | null }[]> {
  if (!existsSync(log)) return [];
  return (await readFile(log, "utf8"))
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l));
}

/** A curl that posts as the run's member through the member socket. */
function curlPost(body: string, wake: string[] = []): string {
  return curlTool("board_post", { thread: "general", body, wake });
}

/** A curl that calls one board tool as the run's member, on the member socket. */
function curlTool(name: string, args: Record<string, unknown>): string {
  return `curl -s --unix-socket "$DAEMON_MEMBER_SOCKET" -H "X-Daemon-Member-Token: $DAEMON_MEMBER_TOKEN" -H "Content-Type: application/json" "http://daemon/v1/tools/${name}" -d '${JSON.stringify(args)}'`;
}

/** A pretend X11: one monitor, one window, and screenshots that are written but empty. */
const fakeScreen: DesktopRunner = {
  run: async (command, args) => {
    if (command === "xrandr") return { code: 0, stdout: " 0: +*DP-1 1920/500x1080/300+0+0  DP-1\n", stderr: "" };
    if (command === "wmctrl") return { code: 0, stdout: "0x01  0 0 0 800 600 host The App\n", stderr: "" };
    if (command === "import") (await import("node:fs")).writeFileSync(args[args.length - 1]!.replace(/^png:/, ""), "png");
    return { code: 0, stdout: "", stderr: "" };
  },
  launch: () => {},
};

function settles(b: BoardRuntime, handle: string): string[] {
  return store
    .traceEnvelopes(b.id, handle)
    .filter((t) => t.event.type === "run_settled")
    .map((t) => (t.event.type === "run_settled" ? `${t.event.reason}${t.event.error ? `: ${t.event.error}` : ""}` : ""));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-claude-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  log = join(root, "claude-log.ndjson");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = log;
  fake = await startFakeModel();
  providers = true;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  desktop = new Desktop({ screensDir: join(paths.stateDir, "screens"), runner: fakeScreen });
  desktop.configure({ enabled: true, display: ":9" });
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  notices = [];
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    notify: (n) => notices.push(n),
    logMessage: () => {},
    resolveModel: (): ResolvedModel => {
      if (!providers) throw new Error("no model given, and the daemon's config names no usable default_model");
      return { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
    },
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : /opus|fable/.test(id) ? 3 : null),
    claude: claudeConfig,
    desktop,
  });
  const control: DaemonControl = { info: { version: "t", build: "t", pid: 1, started_ms: Date.now() }, connections: 0, stopping: false, shutdown: () => {} };
  const handler = new DaemonHandler({ registry: new ThreadRegistry({ paths, logMessage: () => {} }), control, boards: { hub, store } });
  const tokens = new MemberTokens();
  door = await openHttpDoor({ address: "127.0.0.1:0", handler, ownerToken: ownerToken(paths.stateDir), memberTokens: tokens, log: () => {} });
  hub.memberAccess = { url: door.url, mint: (b, h) => tokens.mint(b, h) };
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
  hub.memberSocket = { socket: api.socket, mint: (b, h) => tokens.mint(b, h) };
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  await door.close(null);
  await api.close();
  store.close();
  await fake.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  delete process.env["FAKE_CLAUDE_LOG"];
  await rm(root, { recursive: true, force: true });
});

describe("claudeArgs", () => {
  it("asks for stream-json in and out with every frame it reads replayed, the permission mode, the tools, the model, the session and no MCP servers", () => {
    const a = claudeArgs({ permissionMode: "acceptEdits", allowedTools: ["Read", "Bash(curl:*)"], model: "sonnet", sessionId: "s1", systemPrompt: "P" });
    expect(a.slice(0, 8)).toEqual(["-p", "--output-format", "stream-json", "--input-format", "stream-json", "--replay-user-messages", "--verbose", "--permission-mode"]);
    expect(a).toContain("acceptEdits");
    expect(a[a.indexOf("--allowedTools") + 1]).toBe("Read,Bash(curl:*)");
    expect(a[a.indexOf("--model") + 1]).toBe("sonnet");
    expect(a[a.indexOf("--resume") + 1]).toBe("s1");
    expect(a[a.indexOf("--append-system-prompt") + 1]).toBe("P");
    expect(a.slice(-3)).toEqual(["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']);
    expect(claudeArgs({ permissionMode: "default", allowedTools: [], systemPrompt: "P" })).not.toContain("--model");
  });

  it("passes Code Mode and the cache's lifetime in one --settings env block, and no --settings when neither is set", () => {
    const base = { permissionMode: "default", allowedTools: [], systemPrompt: "P" } as const;
    const settings = (a: string[]): unknown => JSON.parse(a[a.indexOf("--settings") + 1]!);
    expect(claudeArgs(base)).not.toContain("--settings");
    expect(claudeArgs({ ...base, codeMode: false })).not.toContain("--settings");
    expect(settings(claudeArgs({ ...base, codeMode: true }))).toEqual({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } });
    expect(settings(claudeArgs({ ...base, cacheTtl: "5m" }))).toEqual({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } });
    const both = claudeArgs({ ...base, codeMode: true, cacheTtl: "1h" });
    expect(settings(both)).toEqual({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1", CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } });
    expect(both.filter((x) => x === "--settings")).toHaveLength(1);
  });

  it("T11. asks for the model's output as it is written (partial messages), once, in every run", () => {
    for (const a of [
      claudeArgs({ permissionMode: "acceptEdits", allowedTools: ["Read"], model: "sonnet", sessionId: "s1", systemPrompt: "P" }),
      claudeArgs({ permissionMode: "default", allowedTools: [], systemPrompt: "P" }),
    ]) {
      expect(a.filter((x) => x === "--include-partial-messages")).toHaveLength(1);
    }
  });
});

describe("the model's output as it is written", () => {
  /** A `stream_event` line, as Claude Code prints one with --include-partial-messages. */
  const line = (event: unknown): Record<string, unknown> => ({ type: "stream_event", event, session_id: "s", parent_tool_use_id: null, uuid: "u" });
  const delta = (d: unknown): Record<string, unknown> => line({ type: "content_block_delta", index: 0, delta: d });
  /** The part's reader of such lines; the code before the part has none, and reads none of them. */
  const isDelta = (l: Record<string, unknown>): boolean => (claudeModule as { isOutputDelta?: (l: Record<string, unknown>) => boolean }).isOutputDelta?.(l) ?? false;

  it("T11. counts a piece of text, of thinking or of a tool call's input, and nothing else", () => {
    expect(isDelta(delta({ type: "text_delta", text: "Hel" }))).toBe(true);
    expect(isDelta(delta({ type: "thinking_delta", thinking: "so" }))).toBe(true);
    expect(isDelta(delta({ type: "input_json_delta", partial_json: '{"comm' }))).toBe(true);
    // Empty pieces, other deltas and other events say nothing.
    for (const l of [
      delta({ type: "text_delta", text: "" }),
      delta({ type: "thinking_delta", thinking: "" }),
      delta({ type: "input_json_delta", partial_json: "" }),
      delta({ type: "signature_delta", signature: "abc" }),
      line({ type: "message_start", message: { id: "m1" } }),
      line({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }),
      line({ type: "content_block_stop", index: 0 }),
      line({ type: "message_delta", delta: { stop_reason: "end_turn" } }),
      line({ type: "message_stop" }),
      { type: "assistant", message: { content: [{ type: "text", text: "Hello" }] } },
    ]) {
      expect(isDelta(l)).toBe(false);
    }
  });

  it("T-G3e. the gap between two activities is on the monotonic clock: with the wall clock moved an hour back once the stream has begun, a delta every 50 ms still tells the sink of activity at least three times in the next second", async () => {
    // runClaude alone, with the options a board gives it: the board's own clocks would hide this.
    await script({ w1: [[{ stream: { ms: 2500, every: 50 } }, { text: "done" }]] });
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    let movedAt: number | null = null;
    const heard: number[] = [];
    let r: claudeModule.ClaudeRunResult;
    try {
      r = await runClaude({
        command: FAKE,
        permissionMode: CLAUDE_DEFAULT_PERMISSION_MODE,
        allowedTools: claudeAllowedTools(claudeConfig),
        deniedTools: claudeDeniedTools(paths),
        cwd: work,
        baseEnv: memberBaseEnv(),
        env: { DAEMON_BOARD: "b1", DAEMON_MEMBER: "w1", TMPDIR: root },
        codeMode: true,
        leanSession: false,
        systemPrompt: "You are @w1.",
        input: "write",
        processGroupsDir: paths.processGroupsDir,
        resultGraceMs: 500,
        onFeed: () => {},
        signal: new AbortController().signal,
        sink: {
          session: () => {},
          assistant: () => {},
          toolResult: () => {},
          activity: () => {
            heard.push(performance.now());
            // The first activity is the stream's first delta: it has begun, and nothing more is due
            // yet. The wall clock jumps an hour back.
            if (moved === undefined) {
              movedAt = performance.now();
              moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
            }
          },
        },
      });
    } finally {
      moved?.mockRestore();
    }
    expect(r.reason).toBe("done");
    expect(movedAt).not.toBeNull();
    // On the monotonic clock: the activities in the second after the jump, while the stream goes on.
    const next = heard.filter((t) => t > movedAt! && t <= movedAt! + 1000);
    expect(next.length).toBeGreaterThanOrEqual(3);
  });

  it("T-G3i. a tool call's time is on the monotonic clock: with the wall clock moved an hour back once the call was made, its result records the time it took, at zero or above, as a valid trace event", async () => {
    // runClaude alone, as in T-G3e. The command waits for a file the test makes.
    const go = join(root, "go");
    await script({ w1: [[{ text: "calling" }, { bash: `while [ ! -e ${go} ]; do sleep 0.02; done; echo the-tools-own-text` }, { text: "done" }]] });
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    let called = false;
    const results: { callId: string; text: string; isError: boolean; ms: number }[] = [];
    // Every wait of this test is on the monotonic clock: none reads the moved one.
    const untilMono = async (what: string, pred: () => boolean): Promise<void> => {
      const end = performance.now() + 10_000;
      while (!pred()) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    };
    let r: claudeModule.ClaudeRunResult;
    try {
      const run = runClaude({
        command: FAKE,
        permissionMode: CLAUDE_DEFAULT_PERMISSION_MODE,
        allowedTools: claudeAllowedTools(claudeConfig),
        deniedTools: claudeDeniedTools(paths),
        cwd: work,
        baseEnv: memberBaseEnv(),
        env: { DAEMON_BOARD: "b1", DAEMON_MEMBER: "w1", TMPDIR: root },
        codeMode: true,
        leanSession: false,
        systemPrompt: "You are @w1.",
        input: "call",
        processGroupsDir: paths.processGroupsDir,
        resultGraceMs: 500,
        onFeed: () => {},
        signal: new AbortController().signal,
        sink: {
          session: () => {},
          // The message before the call's is handed on when the call's own line is read: the line
          // its time is measured from.
          assistant: (m) => {
            if (m.content.some((c) => c.type === "text" && c.text === "calling")) called = true;
          },
          toolResult: (res) => results.push(res),
        },
      });
      await untilMono("the call", () => called);
      // The call is made and its command waits: the wall clock jumps an hour back, then 50 ms on, the
      // command ends.
      moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
      const end = performance.now() + 50;
      await untilMono("50 ms", () => performance.now() >= end);
      await writeFile(go, "");
      r = await run;
    } finally {
      moved?.mockRestore();
      // Should a wait above fail, the command still ends.
      if (!existsSync(go)) await writeFile(go, "");
    }
    expect(r.reason).toBe("done");
    expect(results).toHaveLength(1);
    const res = results[0]!;
    expect(res).toMatchObject({ isError: false });
    expect(res.text).toContain("the-tools-own-text");
    // As the board writes it into the member's trace (board.ts, the Claude Code sink's toolResult).
    const event = { type: "tool_result", call_id: res.callId, cell: 0, content: [{ type: "text", text: res.text }], is_error: res.isError, ms: res.ms };
    // Each is told, should either fail: the time it took (so at zero or above), and that the trace
    // keeps it (a member's trace skips an event its schema refuses).
    expect.soft(res.ms).toBeGreaterThanOrEqual(50);
    expect.soft(TraceEventSchema.safeParse(event).success).toBe(true);
  });
});

describe("a Claude Code member", () => {
  let b: BoardRuntime;
  beforeEach(() => {
    b = hub.create({ cwd: work, lead: false });
  });

  it("runs claude -p, posts through the door as itself, and leaves a readable trace with the cost", async () => {
    await script({ w1: [[{ bash: curlPost("hello from claude") }, { text: "posted my report" }]] });
    const w1 = b.addMember({ handle: "w1", permission: "worker", driver: "claude", model: "sonnet" });
    expect(w1).toMatchObject({ driver: "claude" });
    b.post({ author: "human", thread: "general", body: "please say hello", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run to settle");

    expect(settles(b, "w1")).toEqual(["done"]);
    expect(b.posts({}).find((p) => p.author === "w1")).toMatchObject({ body: "hello from claude" });
    const [r] = await runs();
    expect(r!.args).toEqual(expect.arrayContaining(["--model", "sonnet", "--permission-mode", "bypassPermissions"])); // the default: nobody is there to approve
    expect(r!.args[r!.args.indexOf("--append-system-prompt") + 1]).toMatch(/run without asking anyone/);
    // The briefing names nobody (members with the same tools share it word for word); who the
    // member is comes first in its first message.
    const briefing = r!.args[r!.args.indexOf("--append-system-prompt") + 1]!;
    expect(briefing).not.toMatch(/You are @w1|board b1/);
    expect(briefing).not.toContain(work);
    expect(briefing).toMatch(/- board_post \{thread, body, wake, kind\?[^}]*\}: /);
    expect(briefing).toMatch(/Code Mode: call every tool, the board tools included, from inside a REPL script/);
    expect(r!.input).toMatch(/^\[you\]\nYou are @w1, a worker on board b1\. Your working directory is .*\. You were started by the human/);
    // The member plugin, Code Mode through --settings, and for a worker only the project's settings.
    const plugin = r!.args[r!.args.indexOf("--plugin-dir") + 1]!;
    expect(plugin).toBe(join(paths.stateDir, "plugins", "b1-w1"));
    expect(JSON.parse(await readFile(join(plugin, "hooks", "hooks.json"), "utf8"))).toEqual({ modules: ["./register.tsx"] });
    expect(JSON.parse(r!.args[r!.args.indexOf("--settings") + 1]!)).toEqual({ env: { CLAUDE_CODE_EXPERIMENTAL_CODE_MODE: "1" } });
    expect(r!.args[r!.args.indexOf("--setting-sources") + 1]).toBe("project");
    expect(r!.args.slice(-3)).toEqual(["--strict-mcp-config", "--mcp-config", '{"mcpServers":{}}']); // none of the user's MCP servers
    expect(r!.strict).toBe("1");
    // Its environment: no session markers of whatever started the daemon, and a temporary folder outside the home.
    expect(r!.env).not.toEqual(expect.arrayContaining(["CLAUDECODE"]));
    expect(r!.env.filter((k) => /^(VITEST|npm_|DAEMON_URL$|DAEMON_TOKEN$)/.test(k))).toEqual([]);
    expect(r!.tmp).toMatch(/daemon-harness-\d+\/[0-9a-f]{8}\/b1-w1$/);
    expect(r!.tmp).toBe(b.tmpOf("w1"));
    expect(r!.tmp!.startsWith(paths.home)).toBe(false);
    expect(r!.input).toMatch(/please say hello/);
    expect(r!.input).toMatch(/\[environment\]/);
    expect(r!.cwd).toBe(work);
    expect(r!.hasToken).toBe(true);

    const events = store.traceEnvelopes(b.id, "w1").map((t) => t.event);
    expect(events.map((e) => e.type)).toEqual(["run_started", "context", "context", "context", "context", "wake_sections", "context", "assistant_message", "tool_result", "assistant_message", "run_settled"]);
    const session = events.find((e) => e.type === "context" && e.kind === "claude_session");
    expect(session).toMatchObject({ text: expect.stringMatching(/^sess-w1-\d+$/) });
    const calls = events.filter((e) => e.type === "assistant_message");
    expect(JSON.stringify(calls[0])).toContain('"name\\":\\"Bash\\"');
    expect(calls[1]).toMatchObject({ model: "claude/claude-fake-1", usage: { input: 10, output: 5, cost_usd_micros: 12300 } });
    expect(events.find((e) => e.type === "tool_result")).toMatchObject({ is_error: false });
    expect(b.members().find((m) => m.handle === "w1")!.status.state).toBe("waiting");
    // Its cursor is at the post that woke it. What came after is its own: the command it ran, as
    // a job of the daemon, and the post that command made with the run's token.
    const asked = store.boardEnvelopes(b.id).find((e) => e.event.type === "posted" && e.event.author === "human")!.seq;
    expect(store.cursor(b.id, "w1")).toBe(asked);
    expect(store.boardEnvelopes(b.id).filter((e) => e.seq > asked).map((e) => e.event.type)).toEqual(["job_spawned", "posted", "job_ended"]);
  });

  it("resumes its session on the next wake and sends only what is new", async () => {
    await script({ w1: [[{ text: "one" }], [{ text: "two" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "first task", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "run 1");
    b.post({ author: "human", thread: "general", body: "second task", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 2, "run 2");
    const [one, two] = await runs();
    expect(one!.args).not.toContain("--resume");
    expect(one!.args[one!.args.indexOf("--model") + 1]).toBe("sonnet"); // a worker added without a model: the worker default
    expect(two!.args[two!.args.indexOf("--resume") + 1]).toMatch(/^sess-w1-/);
    expect(two!.input).toMatch(/second task/);
    expect(two!.input).not.toMatch(/first task|\[environment\]/);
  });

  it("gets AGENTS.md from the daemon once per session, again only when it changes, and never what Claude Code reads itself", async () => {
    await writeFile(join(work, "AGENTS.md"), "Rule A: sign every post with -- w.");
    await script({ w1: [[{ text: "1" }], [{ text: "2" }], [{ text: "3" }], [{ text: "4" }], [{ text: "5" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    const next = async (n: number): Promise<string> => {
      b.post({ author: "human", thread: "general", body: `task ${n}`, wake: ["w1"] });
      await until(() => settles(b, "w1").length === n, `run ${n}`);
      return (await runs())[n - 1]!.input;
    };
    // Only AGENTS.md: delivered in the first message, by its path.
    const one = await next(1);
    expect(one).toContain(`[instructions]`);
    expect(one).toContain(`--- ${join(work, "AGENTS.md")} ---\nRule A: sign every post with -- w.`);
    // Unchanged: not sent again.
    expect(await next(2)).not.toMatch(/\[instructions\]|Rule A/);
    // Both files: AGENTS.md again because it changed; CLAUDE.md is Claude Code's own, never the daemon's to send.
    await writeFile(join(work, "AGENTS.md"), "Rule B: sign every post with -- w2.");
    await writeFile(join(work, "CLAUDE.md"), "Claude-only rule: use tabs.");
    const three = await next(3);
    expect(three).toContain("Rule B");
    expect(three).not.toMatch(/Claude-only rule|Rule A/);
    // CLAUDE.md imports AGENTS.md: Claude Code reads it there, so the daemon sends none, and says so once.
    await writeFile(join(work, "CLAUDE.md"), "Claude-only rule: use tabs.\n\n@AGENTS.md\n");
    const four = await next(4);
    expect(four).not.toMatch(/Rule B|Claude-only rule/);
    expect(await next(5)).not.toMatch(/\[instructions\]/);
  });

  it("starts a new session, with the whole standing context, when its old one is gone", async () => {
    await script({ w1: [[{ text: "fresh start" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    store.appendTrace(b.id, "w1", { type: "context", kind: "claude_session", text: "gone-session" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    const all = await runs();
    expect(all).toHaveLength(2);
    expect(all[0]!.args).toContain("gone-session");
    expect(all[1]!.args).not.toContain("--resume");
    expect(all[1]!.input).toMatch(/\[environment\][\s\S]*go/);
    expect(settles(b, "w1")).toEqual(["done"]);
  });

  it("gives a new session the board's threads and members again, though they did not change", async () => {
    await script({ w1: [[{ text: "first" }], [{ text: "fresh start" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "one", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the first run");
    store.appendTrace(b.id, "w1", { type: "context", kind: "claude_session", text: "gone-session" });
    b.post({ author: "human", thread: "general", body: "two", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 2, "the second run");
    const all = await runs();
    expect(all).toHaveLength(3);
    // The first run's session was told them; the second run, resuming, is not told them again.
    expect(all[0]!.input).toMatch(/\[threads\]\nThe threads of b\d+:\n- #main \(t1\)[\s\S]*\[roster\]\nThe members of b\d+:/);
    expect(all[1]!.args).toContain("gone-session");
    expect(all[1]!.input).not.toContain("[roster]");
    // That session is gone: the new one is given the whole standing context, the board's included.
    expect(all[2]!.args).not.toContain("--resume");
    expect(all[2]!.input).toMatch(/\[threads\]\nThe threads of b\d+:[\s\S]*\[roster\]\nThe members of b\d+:\n[\s\S]*two/);
    expect(settles(b, "w1")).toEqual(["done", "done"]);
  });

  it("is stopped with its whole process group, and the cursor stays for the next run", async () => {
    await script({ w1: [[{ own: "sleep 30 & echo started; wait" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    const cursor = store.cursor(b.id, "w1");
    b.post({ author: "human", thread: "general", body: "long job", wake: ["w1"] });
    await until(() => readdirSync(paths.processGroupsDir, { withFileTypes: true }).length > 0, "the process group record", 5000).catch(() => {});
    await until(() => (existsSync(log) ? true : false), "claude to start");
    await hub.interruptAll();
    expect(settles(b, "w1")).toEqual(["interrupted"]);
    expect(store.cursor(b.id, "w1")).toBe(cursor);
    expect(existsSync(paths.processGroupsDir) ? readdirSync(paths.processGroupsDir) : []).toEqual([]);
  });

  it("settles after its result though a command it left running keeps Claude Code up, and stops that command", async () => {
    const pidFile = join(root, "server.pid");
    await script({ w1: [[{ ownBackground: `echo $$ > '${pidFile}'; exec sleep 20` }, { text: "the server is running" }], [{ text: "next" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "start the server", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run to settle", 5000);
    expect(settles(b, "w1")).toEqual(["done"]);
    const pid = Number(await readFile(pidFile, "utf8"));
    await until(() => processStartTime(pid) === null, "the leftover command to end", 5000);

    b.post({ author: "human", thread: "general", body: "and now", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 2, "the next run", 5000);
  });

  it("stops a server Claude Code started in its own group when the run is stopped", async () => {
    const pidFile = join(root, "server.pid");
    await script({ w1: [[{ ownBackground: `echo $$ > '${pidFile}'; exec sleep 30` }, { sleep: 30_000 }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "start the server", wake: ["w1"] });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the server to start", 5000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await hub.interruptAll();
    expect(settles(b, "w1")).toEqual(["interrupted"]);
    expect(processStartTime(pid)).toBeNull();
  });

  it("stops what Claude Code left running when it exits without an answer", async () => {
    const pidFile = join(root, "server.pid");
    await script({ w1: [[{ ownBackground: `echo $$ > '${pidFile}'; exec sleep 30` }, { sleep: 200 }, { exit: 3 }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run to settle", 5000);
    expect(settles(b, "w1")[0]).toMatch(/^error: .* exited with 3/);
    expect(processStartTime(Number(readFileSync(pidFile, "utf8")))).toBeNull();
  });

  it("names its background commands in its process-group record, so a crashed daemon's sweep ends them", async () => {
    const pidFile = join(root, "server.pid");
    await script({ w1: [[{ ownBackground: `echo $$ > '${pidFile}'; exec sleep 30` }, { sleep: 30_000 }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "start the server", wake: ["w1"] });
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "", "the server to start", 5000);
    const pid = Number(readFileSync(pidFile, "utf8"));
    const recordOf = (): string | undefined => {
      const names = existsSync(paths.processGroupsDir) ? readdirSync(paths.processGroupsDir) : [];
      return names.find((n) => readFileSync(join(paths.processGroupsDir, n), "utf8").includes(`\n${pid} `));
    };
    await until(() => recordOf() !== undefined, "a record naming the server", 5000);
    // What the next start would find if the daemon had died now.
    const left = join(root, "left-behind");
    await mkdir(left);
    await writeFile(join(left, recordOf() as string), readFileSync(join(paths.processGroupsDir, recordOf() as string)));
    expect(await sweepOrphans(left, () => {}, { graceMs: 1000 })).toBe(1);
    await until(() => processStartTime(pid) === null, "the server to end", 5000);
    await until(() => settles(b, "w1").length === 1, "the run to end with Claude Code", 5000);
  });

  it("stops a process that left Claude Code's tree, once it was seen below it", async () => {
    const pidFile = join(root, "escaped.pid");
    // setsid: a session and group of its own; when the shell exits, it is no longer below Claude Code.
    await script({ w1: [[{ ownBackground: `setsid sleep 30 & echo $! > '${pidFile}'; sleep 2` }, { sleep: 3000 }, { text: "done" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run to settle", 10_000);
    expect(settles(b, "w1")).toEqual(["done"]);
    const pid = Number(readFileSync(pidFile, "utf8"));
    await until(() => processStartTime(pid) === null, "the escaped process to end", 5000);
  });

  it("stops a process that left Claude Code's tree at once, by the run's tag", async () => {
    const pidFile = join(root, "escaped.pid");
    await script({ w1: [[{ own: `setsid sleep 30 > /dev/null 2>&1 & echo $! > '${pidFile}'` }, { text: "done" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run to settle", 10_000);
    expect(settles(b, "w1")).toEqual(["done"]);
    await until(() => processStartTime(Number(readFileSync(pidFile, "utf8"))) === null, "the escaped process to end", 5000);
  });

  it("gives a leftover its grace after SIGTERM, and SIGKILLs one that ignores it", async () => {
    const marker = join(root, "said-bye");
    const ready = join(root, "polite.ready");
    const stubborn = join(root, "stubborn.pid");
    // The run ends only once each command has set its trap: one that is signalled before that dies
    // at once, without its grace and without its file. The count only bounds a hang.
    const waitFor = (file: string): string => `i=0; until [ -e '${file}' ] || [ $i -ge 400 ]; do sleep 0.02; i=$((i+1)); done`;
    await script({
      w1: [
        [
          // 0.2 s of work after SIGTERM: well inside the 2 s grace, even on a loaded machine.
          { ownBackground: `trap 'sleep 0.2; echo bye > "${marker}"; exit 0' TERM; : > '${ready}'; while :; do sleep 0.1; done` },
          { own: waitFor(ready) },
          { text: "polite" },
        ],
      ],
      w2: [[{ ownBackground: `trap '' TERM; echo $$ > '${stubborn}'; while :; do sleep 0.1; done` }, { own: waitFor(stubborn) }, { text: "stubborn" }]],
    });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1", "w2"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "w2").length === 1, "both runs", 10_000);
    expect(readFileSync(marker, "utf8").trim()).toBe("bye");
    expect(processStartTime(Number(readFileSync(stubborn, "utf8")))).toBeNull();
  });

  it("records the cost of a result that has no message of its own, so the next run does not count it again", async () => {
    await script({ w1: [[{ total: 0.5 }, { ownBackground: "sleep 0.1" }, { afterBackground: { text: "", total: 0.8, bare: true } }, { text: "waiting" }], [{ total: 1.0 }, { text: "second" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    b.post({ author: "human", thread: "general", body: "again", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 2, "the second run");
    const costs = store
      .traceEnvelopes(b.id, "w1")
      .map((t) => t.event)
      .filter((e) => e.type === "assistant_message")
      .map((e) => (e.type === "assistant_message" ? e.usage.cost_usd_micros : 0));
    expect(costs).toEqual([0, 500_000, 300_000, 200_000]);
  });

  it("counts a model call with several tool calls once, and takes the output tokens from the result", async () => {
    // Each line of the fake reports input 10, cache read 2, cache write 1, output 5.
    await script({ w1: [[{ parallel: ["echo one", "echo two"] }, { text: "both ran" }, { resultUsage: { input_tokens: 20, output_tokens: 300, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 } }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    const rows = store
      .traceEnvelopes(b.id, "w1")
      .map((t) => t.event)
      .flatMap((e) => (e.type === "assistant_message" ? [e.usage] : []));
    // Two rows for the first call (one per tool call), one for the reply: two calls in all.
    expect(rows.map((u) => u.input)).toEqual([10, 0, 10]);
    expect(rows.map((u) => u.cache_read)).toEqual([2, 0, 2]);
    expect(rows.map((u) => u.cache_write)).toEqual([1, 0, 1]);
    // The lines saw 5 + 5 output tokens; the result says 300, so the last row gets the other 290.
    expect(rows.map((u) => u.output)).toEqual([5, 0, 295]);

    // The ledger, asked for over the door like `daemon board cost` does: the same sums, two calls.
    const res = await fetch(`${door.url}/rpc`, {
      method: "POST",
      headers: { authorization: `Bearer ${ownerToken(paths.stateDir)}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "board.cost", params: { board: b.id } }),
    });
    const { result } = (await res.json()) as { result: { ledger: BoardLedger } };
    expect(result.ledger.runs).toHaveLength(1);
    expect(result.ledger.runs[0]).toMatchObject({ handle: "w1", run: 1, driver: "claude", model: "claude/claude-fake-1", calls: 2, input: 20, cache_read: 4, cache_write: 2, output: 300, cost_usd_micros: 12_300, outcome: "done" });
    expect(result.ledger.total).toMatchObject({ runs: 1, calls: 2, output: 300, cost_usd_micros: 12_300 });
  });

  it("keeps a turn Claude Code starts after its result, and counts its cost once", async () => {
    await script({ w1: [[{ total: 0.5 }, { ownBackground: "sleep 0.1" }, { afterBackground: { text: "it finished", total: 0.8 } }, { text: "waiting for it" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    expect(settles(b, "w1")).toEqual(["done"]);
    const costs = store
      .traceEnvelopes(b.id, "w1")
      .map((t) => t.event)
      .filter((e) => e.type === "assistant_message")
      .map((e) => (e.type === "assistant_message" ? e.usage.cost_usd_micros : 0));
    expect(costs).toEqual([0, 500_000, 300_000]); // the background call's own message, then the two turns
  });

  it("settles with an error when Claude Code fails, or exits without an answer", async () => {
    await script({ w1: [[{ error: "Credit balance is too low" }]], w2: [[{ exit: 3 }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1", "w2"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "w2").length === 1, "both runs");
    expect(settles(b, "w1")).toEqual(["error: claude: Credit balance is too low"]);
    expect(settles(b, "w2")[0]).toMatch(/^error: .*fake-claude.mjs exited with 3 before finishing: fake claude: exiting early/);
  });

  it("counts each run's own cost, though Claude Code reports the whole session's", async () => {
    await script({ w1: [[{ total: 0.5 }, { text: "one" }], [{ total: 0.8 }, { text: "two" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "first", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "run 1");
    b.post({ author: "human", thread: "general", body: "second", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 2, "run 2");
    const usage = store
      .traceEnvelopes(b.id, "w1")
      .map((t) => t.event)
      .filter((e) => e.type === "assistant_message")
      .map((e) => (e.type === "assistant_message" ? [e.usage.cost_usd_micros, e.usage["session_cost_usd_micros"]] : []));
    expect(usage).toEqual([
      [500_000, 500_000],
      [300_000, 800_000], // 0.8 for the session, of which 0.5 was run 1
    ]);
  });

  it("goes on from a session whose cost was kept the old way: the last run's cost was the total", async () => {
    await script({ w1: [[{ total: 4.2 }, { text: "more" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    store.appendTrace(b.id, "w1", { type: "context", kind: "claude_session", text: "old-session" });
    store.appendTrace(b.id, "w1", { type: "assistant_message", run: 1, model: "claude/x", content: [{ type: "text", text: "x" }], usage: { input: 1, output: 1, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 4_103_000 }, stop: "end_turn" });
    b.post({ author: "human", thread: "general", body: "go on", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    const last = store.traceEnvelopes(b.id, "w1").map((t) => t.event).filter((e) => e.type === "assistant_message").pop();
    expect(last).toMatchObject({ usage: { cost_usd_micros: 97_000, session_cost_usd_micros: 4_200_000 } });
  });

  it("holds a member stopped by a usage limit: its posts stay, nobody is woken, and only a new wake runs it", async () => {
    await script({ w1: [[{ error: "You've hit your 5-hour limit · resets 11:50pm (America/New_York)" }], [{ text: "back" }]] });
    b.addMember({ handle: "lead", permission: "orchestrator" });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", owner: "lead" });
    const cursor = store.cursor(b.id, "w1");
    b.post({ author: "human", thread: "general", body: "the task", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the limited run");
    expect(settles(b, "w1")[0]).toMatch(/^error: claude: You've hit your 5-hour limit/);
    expect(store.cursor(b.id, "w1")).toBe(cursor);
    const notice = b.posts({}).find((p) => p.author === "system")!;
    expect(notice.body).toMatch(/@w1 run 1 stopped at a usage limit[\s\S]*on hold/);
    expect(notice.wake).toEqual([]); // not the lead: it would hit the same limit

    // Nothing runs it again: not a schedule, not a post that does not wake it.
    b.schedule();
    b.post({ author: "human", thread: "general", body: "just chatting", wake: [] });
    await new Promise((r) => setTimeout(r, 200));
    expect(settles(b, "w1")).toHaveLength(1);

    b.post({ author: "human", thread: "general", body: "go on", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 2, "the run after the new wake");
    expect(settles(b, "w1")[1]).toBe("done");
    const [, again] = await runs();
    expect(again!.input).toMatch(/the task[\s\S]*go on/); // the held post is delivered with the new one
  });

  it("keeps holding after a restart", async () => {
    await script({ w1: [[{ error: "Claude AI usage limit reached|1765000000" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "task", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the limited run");
    hub.closeAll();
    hub.loadAll();
    hub.startAll();
    const again = hub.get(b.id);
    again.schedule();
    await new Promise((r) => setTimeout(r, 200));
    expect(settles(again, "w1")).toHaveLength(1);
  });

  it("calls for the human when a member is put on hold, and says when it goes on", async () => {
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    await script({ w1: [[{ limit: { status: "rejected", resetsIn: 3_600_000 } }, { error: "You've hit your 5-hour limit" }]] });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => notices.length === 1, "the notice");
    expect(notices[0]).toMatchObject({ board: b.id, kind: "hold", from: "w1", text: expect.stringMatching(/5-hour limit .*by itself at about/) });
  });

  describe("a hold whose limit names its reset", () => {
    const LIMIT = "You've hit your 5-hour limit";
    const limited = (info: Record<string, unknown>): unknown[] => [{ limit: { status: "rejected", ...info } }, { error: LIMIT }];
    const settled = (handle: string): Record<string, unknown>[] => store.traceEnvelopes(b.id, handle).map((t) => t.event as Record<string, unknown>).filter((e) => e["type"] === "run_settled");
    const quiet = (ms = 300): Promise<void> => new Promise((r) => setTimeout(r, ms));
    const go = (body = "the task", wake = ["w1"]): void => void b.post({ author: "human", thread: "general", body, wake });

    beforeEach(() => {
      claudeConfig.resumeMarginMs = 0;
      b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    });

    it("runs again once by itself after the reset, with the held posts, and not before", async () => {
      await script({ w1: [limited({ resetsIn: 1500 }), [{ text: "back" }]] });
      go();
      await until(() => settled("w1").length === 1, "the limited run");
      const heldUntil = settled("w1")[0]!["held_until"] as number;
      expect(b.posts({}).find((p) => p.author === "system")).toMatchObject({ body: expect.stringMatching(/on hold[\s\S]*by itself at about \d{4}-\d\d-\d\d \d\d:\d\d/), wake: [] });
      await until(() => settled("w1").length === 2, "the run after the reset");
      const started = store.traceEnvelopes(b.id, "w1").filter((t) => t.event.type === "run_started");
      expect(started[1]!.at_ms).toBeGreaterThanOrEqual(heldUntil);
      expect(settled("w1")[1]).toMatchObject({ reason: "done" });
      expect((await runs())[1]!.input).toMatch(/the task/);
      await quiet();
      expect(settled("w1")).toHaveLength(2);
    });

    it("waits the margin after the reset", async () => {
      claudeConfig.resumeMarginMs = 60_000;
      // The margin counts from the reset the limit names, in whole seconds, not from a second
      // look at the clock: writing the script takes a few ms, and the reset may fall inside them.
      const resetsAt = Math.ceil(Date.now() / 1000);
      await script({ w1: [limited({ resetsAt })] });
      go();
      await until(() => settled("w1").length === 1, "the limited run");
      expect(settled("w1")[0]!["held_until"]).toBeGreaterThanOrEqual(resetsAt * 1000 + 60_000);
      await quiet();
      expect(settled("w1")).toHaveLength(1);
    });

    it.each([["still ahead", 1500, 0], ["past while it was down", 700, 900]])("holds across a restart, the reset %s", async (_when, resetsIn, down) => {
      await script({ w1: [limited({ resetsIn }), [{ text: "back" }]] });
      go();
      await until(() => settled("w1").length === 1, "the limited run");
      hub.closeAll();
      await quiet(down);
      expect(settled("w1")).toHaveLength(1);
      hub.loadAll();
      hub.startAll();
      await until(() => settled("w1").length === 2, "the run after the reset");
      expect(settled("w1")[1]).toMatchObject({ reason: "done" });
    });

    it("runs when the hold's time comes while the board schedules, between the look for work and the setting of the timer", async () => {
      await script({ w1: [limited({ resetsIn: 3_600_000 }), [{ text: "back" }]] });
      go();
      await until(() => settled("w1").length === 1, "the limited run");
      const heldUntil = settled("w1")[0]!["held_until"] as number;
      let reads = 0;
      const clock = vi.spyOn(Date, "now").mockImplementation(() => (reads++ === 0 ? heldUntil - 1 : heldUntil));
      try {
        b.schedule();
        await new Promise((r) => setImmediate(r));
      } finally {
        clock.mockRestore();
      }
      await until(() => settled("w1").length === 2, "the run after the reset", 3000);
    });

    it("names no time, and stays on hold, when the reset is past or unknown, when credits must be bought, or when resuming is off", async () => {
      await script({
        w1: [limited({ resetsAt: 1_765_000_000 }), [{ text: "too soon" }]],
        w2: [limited({}), [{ text: "too soon" }]],
        w3: [limited({ resetsIn: 300, errorCode: "credits_required" }), [{ text: "too soon" }]],
      });
      for (const h of ["w2", "w3"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
      go("the task", ["w1", "w2", "w3"]);
      await until(() => ["w1", "w2", "w3"].every((h) => settled(h).length === 1), "the limited runs");
      claudeConfig.resumeAfterLimit = false;
      await script({ w4: [limited({ resetsIn: 300 }), [{ text: "too soon" }]] });
      b.addMember({ handle: "w4", permission: "worker", driver: "claude" });
      go("the task", ["w4"]);
      await until(() => settled("w4").length === 1, "the limited run with resuming off");
      await quiet(600);
      for (const h of ["w1", "w2", "w3", "w4"]) {
        expect(settled(h), h).toHaveLength(1);
        expect(settled(h)[0], h).toHaveProperty("held_through");
        expect(settled(h)[0], h).not.toHaveProperty("held_until");
      }
    });

    it("takes the refusal's reset over a later allowed one, and an allowed one's when nothing else names it", async () => {
      const at = Math.ceil(Date.now() / 1000) + 3600;
      await script({
        w1: [[{ limit: { status: "rejected", resetsAt: at } }, { limit: { status: "allowed", resetsAt: at + 50 } }, { error: LIMIT }]],
        w2: [[{ limit: { status: "allowed", resetsAt: at + 70 } }, { error: LIMIT }]],
      });
      b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
      go("the task", ["w1", "w2"]);
      await until(() => settled("w1").length === 1 && settled("w2").length === 1, "the limited runs");
      expect([settled("w1")[0]!["held_until"], settled("w2")[0]!["held_until"]]).toEqual([at * 1000, (at + 70) * 1000]);
    });

    it("says when its first member on hold runs again by itself: not for a hold with no time, a retired member or an archived board", async () => {
      const at = Math.ceil(Date.now() / 1000) + 3600;
      const HOUR = 3_600_000;
      await script({ w1: [limited({ resetsAt: at + 70 })], w2: [limited({ resetsAt: at })], w3: [limited({})] });
      for (const h of ["w2", "w3"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
      expect(b.resumesAt).toBeNull();
      expect(hub.resumesWithin(24 * HOUR)).toBe(false);

      // A hold with no time: only a post ends it.
      go("the task", ["w3"]);
      await until(() => settled("w3").length === 1, "the limited run with no reset");
      expect(settled("w3")[0]).toHaveProperty("held_through");
      expect(b.resumesAt).toBeNull();
      expect(hub.resumesWithin(24 * HOUR)).toBe(false);

      go("the task", ["w1", "w2"]);
      await until(() => settled("w1").length === 1 && settled("w2").length === 1, "the limited runs");
      expect(b.resumesAt).toBe(at * 1000);
      expect(hub.resumesWithin(2 * HOUR)).toBe(true);
      expect(hub.resumesWithin(HOUR / 2)).toBe(false);

      await b.retire("w2", "human");
      expect(b.resumesAt).toBe((at + 70) * 1000);
      expect(await b.archive("human")).toBe(true);
      expect(b.resumesAt).toBeNull();
      expect(hub.resumesWithin(24 * HOUR)).toBe(false);
    });

    it("is held anew when the limit stops it again", async () => {
      await script({ w1: [limited({ resetsIn: 500 }), limited({ resetsIn: 500 }), [{ text: "back" }]] });
      go();
      await until(() => settled("w1").length === 3, "the third run");
      const [one, two, three] = settled("w1");
      expect(two!["held_until"]).toBeGreaterThan(one!["held_until"] as number);
      expect(three).toMatchObject({ reason: "done" });
    });

    it("runs at once for a wake before the reset, and the reset starts no second run", async () => {
      await script({ w1: [limited({ resetsIn: 1500 }), [{ text: "back" }], [{ text: "one too many" }]] });
      go();
      await until(() => settled("w1").length === 1, "the limited run");
      go("go on");
      await until(() => settled("w1").length === 2, "the run for the wake");
      expect(Date.now()).toBeLessThan(settled("w1")[0]!["held_until"] as number);
      await quiet(1700);
      expect(settled("w1")).toHaveLength(2);
    });

    it("keeps a lead's wait for it open until it has gone on and stopped", async () => {
      await script({
        lead: [[{ tool: { name: "board_pass", arguments: { await: { members: ["w1"] } } } }, { text: "waiting" }], [{ text: "all done" }]],
        w1: [[{ sleep: 700 }, ...limited({ resetsIn: 1500 })], [{ text: "back" }]],
      });
      b.addMember({ handle: "lead", permission: "orchestrator", driver: "claude" });
      go("the task", ["w1", "lead"]);
      await until(() => settled("w1").length === 1, "the limited run");
      expect(b.fold.waits.has("lead")).toBe(true);
      await quiet();
      expect(b.fold.waits.has("lead")).toBe(true);
      await until(() => settled("lead").length === 2, "the lead's wait to end");
      expect(settled("w1")).toHaveLength(2);
      expect(store.boardEnvelopes(b.id).map((e) => e.event).filter((e) => e.type === "wait_ended")).toMatchObject([{ member: "lead", why: "met" }]);
    });

    it("starts nothing for a retired member or on an archived board", async () => {
      await script({ w1: [limited({ resetsIn: 600 }), [{ text: "no" }]], w2: [limited({ resetsIn: 600 }), [{ text: "no" }]] });
      b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
      go("the task", ["w1", "w2"]);
      await until(() => settled("w1").length === 1 && settled("w2").length === 1, "the limited runs");
      await b.retire("w1", "human");
      await b.archive("human");
      await quiet(900);
      expect([settled("w1"), settled("w2")].map((s) => s.length)).toEqual([1, 1]);
      // Restored, the member still there goes on: its reset is past.
      b.restore("human");
      await until(() => settled("w2").length === 2, "w2 to go on");
      expect(settled("w1")).toHaveLength(1);
    });
  });

  it("needs the daemon's member socket, not the network door", async () => {
    hub.memberAccess = null; // no [server] http: a Claude Code member runs all the same
    await script({ w0: [[{ tool: { name: "board_post", arguments: { thread: "general", body: "no door needed", wake: [] } } }, { text: "ok" }]] });
    b.addMember({ handle: "w0", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w0"] });
    await until(() => settles(b, "w0").length === 1, "the run");
    expect(settles(b, "w0")[0]).toBe("done");
    expect(b.posts().some((p) => p.author === "w0" && p.body === "no door needed")).toBe(true);
    hub.memberSocket = null;
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    expect(settles(b, "w1")[0]).toMatch(/member socket, which is not open/);
    expect(settles(b, "w1")[0]).not.toMatch(/config\.toml|\.daemon\//); // a member reads this: it names no file
    expect((await runs()).filter((r) => r.member === "w1")).toEqual([]);
  });

  it("uses the default driver when none is named, and an explicit driver over it", () => {
    const h2 = new BoardHub({
      ...NO_WAKE_DELAY,
      store,
      paths,
      logMessage: () => {},
      resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
      modelTier: () => null,
      claude: { command: FAKE },
      defaultDriver: "claude",
    });
    const b = h2.create({ cwd: work });
    const lead = b.fold.members.get("lead")!;
    expect([lead.driver, lead.options["model"]]).toEqual(["claude", "claude/default"]);
    b.addMember({ handle: "w1", permission: "worker" });
    b.addMember({ handle: "w2", permission: "worker", driver: "daemon" });
    expect([b.fold.members.get("w1")!.driver, b.fold.members.get("w1")!.options["model"]]).toEqual(["claude", "claude/sonnet"]);
    expect([b.fold.members.get("w2")!.driver, b.fold.members.get("w2")!.options["model"]]).toEqual(["daemon", "fake/fake-model"]);
    h2.closeAll();
  });

  it("keeps the tier rule: a worker spawns only a lower tier of Claude Code", () => {
    b.addMember({ handle: "boss", permission: "worker", driver: "claude", model: "sonnet" });
    expect(() => b.addMember({ handle: "c1", permission: "worker", driver: "claude", model: "opus", owner: "boss" })).toThrow(/lower-tier/);
    // Without a model, below a sonnet worker: the worker default (sonnet) is not lower, so the best lower tier.
    expect(b.addMember({ handle: "c2", permission: "worker", driver: "claude", owner: "boss" }).options["model"]).toBe("claude/haiku");
    expect(b.addMember({ handle: "c3", permission: "worker", driver: "claude", model: "haiku", owner: "boss" })).toMatchObject({ driver: "claude" });
    expect(() => b.addMember({ handle: "c4", permission: "worker", driver: "nope" as never })).toThrow(/driver "nope"/);
  });
});

describe("the spawn tool of a Claude Code member", () => {
  let b: BoardRuntime;
  const results = (handle: string): string[] =>
    store
      .traceEnvelopes(b.id, handle)
      .flatMap((t) => (t.event.type === "tool_result" ? [t.event.content.map((c) => (c.type === "text" ? c.text : "")).join("")] : []));
  const spawnSchemaOf = (handle: string): { properties: Record<string, { enum?: string[]; description?: string }>; required: string[] } =>
    boardToolSchemas(b, handle).find((t) => t.name === "member_spawn")!.parameters as never;

  it("offers a lead with no provider only Claude Code and its models, so the daemon driver cannot be chosen", async () => {
    providers = false; // like a config with default_driver = "claude" and no [providers]
    desktop.configure({ enabled: false });
    b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "haiku" });
    await script({
      lead: [
        [
          // What the lead did before this was fixed: the daemon driver with a Claude Code model name.
          { tool: { name: "member_spawn", arguments: { handle: "w1", brief: "make a.txt", driver: "daemon", model: "haiku" }, schema: true } },
          { tool: { name: "member_spawn", arguments: { brief: "make a.txt", model: "haiku" } } },
          { text: "spawned" },
        ],
      ],
      w1: [[{ text: "done" }]],
      w2: [[{ text: "done" }]],
    });
    b.post({ author: "human", thread: "main", body: "start a worker", wake: ["lead"] });
    await until(() => settles(b, "lead").length === 1, "the lead's run");
    const [first, second] = results("lead");

    // The schema written into its plugin: no driver to pick, and only Claude Code's models.
    const schema = JSON.parse(/\[schema: (.*)\]$/s.exec(first!)![1]!) as ReturnType<typeof spawnSchemaOf>;
    expect(Object.keys(schema.properties).sort()).toEqual(["brief", "effort", "handle", "model", "repo", "workspace"]);
    expect(schema.properties["model"]!.enum).toEqual(["haiku", "sonnet", "opus", "fable"]);
    expect(schema.required).toEqual(["brief"]);
    expect(schema).toEqual(spawnSchemaOf("lead"));

    // A model that names the daemon driver anyway: the plugin forwards only what the schema
    // declares, so the argument never leaves the session and the worker runs on Claude Code.
    expect(first).toMatch(/^spawned @w1 \(claude\/haiku\); brief posted #\d+ in #general/);
    expect(b.fold.members.get("w1")).toMatchObject({ driver: "claude", owner: "lead" });
    // Without a handle the worker is the next free w<n>.
    expect(second).toMatch(/^spawned @w2 \(claude\/haiku\)/);
    // And the board itself refuses it, with a message that points nowhere near the daemon's config.
    const refused = await boardTool(b, "lead", "member_spawn", { brief: "x", driver: "daemon" }, new AbortController().signal).catch((err: Error) => err.message);
    expect(refused).toMatch(/^driver "daemon" cannot be used here; leave driver out \(it is "claude"\)/);
    expect(refused).not.toMatch(/config\.toml|\.daemon|provider/);
    await hub.interruptAll();
  });

  it("offers both drivers when both can run, the default first, and says which model goes with which", () => {
    b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    const s = spawnSchemaOf("lead");
    expect(s.properties["driver"]!.enum).toEqual(["daemon", "claude"]); // this hub's default driver is the daemon's
    expect(s.properties["model"]!.enum).toBeUndefined();
    expect(s.properties["model"]!.description).toMatch(/Driver "claude": one of haiku, sonnet, opus, fable \(default sonnet\)\. Driver "daemon": "<provider>\/<model>"; omit for fake\/fake-model/);
    expect(Object.keys(s.properties)).toContain("desktop"); // a lead may give the desktop while it is on
  });

  it("gives a spawn with no model the configured worker model", async () => {
    providers = false;
    b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "opus" });
    expect((await boardTool(b, "lead", "member_spawn", { brief: "a task" }, new AbortController().signal))!.text).toMatch(/^spawned @w1 \(claude\/sonnet\)/);
    claudeConfig.workerModel = "haiku"; // [drivers.claude] worker_model, read at each spawn
    expect((await boardTool(b, "lead", "member_spawn", { brief: "a task" }, new AbortController().signal))!.text).toMatch(/^spawned @w2 \(claude\/haiku\)/);
    expect(spawnSchemaOf("lead").properties["model"]!.description).toMatch(/^Default haiku\./);
    // The human's `member add` without a model gets it too; a lead added without one keeps Claude Code's own default.
    expect(b.addMember({ handle: "w9", permission: "worker" , driver: "claude" }).options["model"]).toBe("claude/haiku");
    expect(b.fold.members.get("lead")!.options["model"]).toBe("claude/opus");
    await hub.interruptAll();
  });

  it("offers a worker only cheaper models, and none to a worker on the cheapest", async () => {
    providers = false;
    b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "mid", permission: "worker", driver: "claude", model: "sonnet" });
    b.addMember({ handle: "low", permission: "worker", driver: "claude", model: "haiku" });
    const s = spawnSchemaOf("mid");
    expect(s.properties["model"]!.enum).toEqual(["haiku"]);
    expect(s.properties["model"]!.description).toBe("Default haiku. Only a cheaper model tier than your own.");
    expect(Object.keys(s.properties)).not.toContain("desktop"); // only a lead gives the desktop
    // Nothing is cheaper than haiku: no spawn tool, no retire tool, and the prompt does not mention them.
    // A Claude Code member waits with job_wait and stops with its own TaskStop: it is offered no job_stop.
    expect(boardToolSchemas(b, "low").map((t) => t.name)).toEqual(["board_post", "board_read", "board_pass", "board_sql", "job_wait", "thread", "skill"]);
    expect(memberPrompt(b.fold, "low", b.spawnOffer("low") !== null)).not.toMatch(/member_spawn/);
    expect(memberPrompt(b.fold, "mid", b.spawnOffer("mid") !== null)).toMatch(/member_spawn/);
    await expect(boardTool(b, "low", "member_spawn", { brief: "x" }, new AbortController().signal)).rejects.toThrow(/no cheaper model tier/);
    await expect(boardTool(b, "mid", "member_spawn", { brief: "x", model: "opus" }, new AbortController().signal)).rejects.toThrow(/use one of haiku/);
    await hub.interruptAll();
  });
});

describe("the daemon's own files", () => {
  it("are denied to every Claude Code run, and nothing a member is told names them", async () => {
    const b = hub.create({ cwd: work, lead: false });
    await script({ w1: [[{ text: "hello" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    const [run] = await runs();
    const at = run!.args.indexOf("--disallowedTools");
    const denied = run!.args.slice(at + 1, run!.args.findIndex((a, i) => i > at && a.startsWith("--")));
    const home = paths.home;
    expect(denied).toEqual(claudeDeniedTools(paths));
    expect(denied).toContain(`Read(/${home}/.daemon/**)`);
    expect(denied).toContain(`Bash(*${home}/.daemon/*)`);
    expect(denied).toContain(`Bash(*${paths.stateDir}/token*)`);
    // Its plugin and the member socket live in the state folder too, and no rule names them.
    expect(denied.filter((d) => /plugins|member\.sock/.test(d))).toEqual([]);
    const prompt = run!.args[run!.args.indexOf("--append-system-prompt") + 1]!;
    expect(prompt).toMatch(/The daemon's own files \(its config, token and database\) are not yours to read/);
    expect(prompt).not.toMatch(/config\.toml/);
  });

  it("are denied per role: a switch turns the rules off for the lead or for workers", async () => {
    claudeConfig.denyDaemonFiles = { lead: false }; // [drivers.claude.deny_daemon_files] lead = false
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "haiku" });
    await script({ lead: [[{ text: "hi" }]], w1: [[{ text: "hi" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", owner: "lead" });
    b.post({ author: "human", thread: "main", body: "go", wake: ["lead"] });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "lead").length === 1 && settles(b, "w1").length === 1, "both runs");
    const all = await runs();
    expect(all.find((r) => r.member === "lead")!.args).not.toContain("--disallowedTools");
    expect(all.find((r) => r.member === "w1")!.args).toContain("--disallowedTools"); // on unless turned off
  });
});

describe("a Claude Code member's session", () => {
  it("is strict and lean with Code Mode for the lead and for a worker, and each switch turns per role", async () => {
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "haiku" });
    await script({ lead: [[{ text: "hi" }], [{ text: "hi" }]], w1: [[{ text: "hi" }], [{ text: "hi" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", owner: "lead" });
    const both = async (n: number): Promise<void> => {
      b.post({ author: "human", thread: "main", body: "go", wake: ["lead"] });
      b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
      await until(() => settles(b, "lead").length === n && settles(b, "w1").length === n, `runs ${n}`);
    };
    await both(1);
    const of = async (member: string, n: number): Promise<{ strict: string | null; lean: boolean; codeMode: boolean; plugin: boolean }> => {
      const r = (await runs()).filter((x) => x.member === member)[n]!;
      return { strict: r.strict, lean: r.args.includes("--setting-sources"), codeMode: r.args.includes("--settings"), plugin: r.args.includes("--plugin-dir") };
    };
    expect(await of("w1", 0)).toEqual({ strict: "1", lean: true, codeMode: true, plugin: true });
    expect(await of("lead", 0)).toEqual({ strict: "1", lean: true, codeMode: true, plugin: true }); // the same tools and session for both
    Object.assign(claudeConfig, { strictTools: { lead: false }, leanSession: { worker: false }, codeMode: false });
    await both(2);
    expect(await of("w1", 1)).toEqual({ strict: "1", lean: false, codeMode: false, plugin: true });
    expect(await of("lead", 1)).toEqual({ strict: "0", lean: true, codeMode: false, plugin: true });
    // The cache's lifetime from [drivers.claude] is per role: each gets its own, and a role with none gets no setting.
    const settingsOf = async (member: string, n: number): Promise<unknown> => {
      const r = (await runs()).filter((x) => x.member === member)[n]!;
      return r.args.includes("--settings") ? JSON.parse(r.args[r.args.indexOf("--settings") + 1]!) : null;
    };
    Object.assign(claudeConfig, { cacheTtl: { lead: "1h", worker: "5m" } });
    await both(3);
    expect(await settingsOf("w1", 2)).toEqual({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } });
    expect(await settingsOf("lead", 2)).toEqual({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "1h" } });
    Object.assign(claudeConfig, { cacheTtl: { worker: "5m" } });
    await both(4);
    expect(await settingsOf("w1", 3)).toEqual({ env: { CLAUDE_CODE_PROMPT_CACHE_TTL: "5m" } });
    expect(await settingsOf("lead", 3)).toBeNull();
  });

  it("counts what a turn's unseen model calls read, from the result's exact usage", async () => {
    // Under Code Mode a call that only runs a script has no line in the stream: the lines show
    // 2 calls of 10 + 2 + 1 input-side tokens, the result says the turn read more.
    const b = hub.create({ cwd: work, lead: false });
    await script({ w1: [[{ resultUsage: { input_tokens: 26, output_tokens: 40, cache_read_input_tokens: 904, cache_creation_input_tokens: 52 } }, { bash: "true" }, { text: "done" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the run");
    const run = b.ledger().runs[0]!;
    expect([run.input, run.cache_read, run.cache_write, run.output]).toEqual([26, 904, 52, 40]);
    expect(run.calls).toBe(3); // the two seen, and one for what was not
  });
});

describe("a Claude Code member's model and effort", () => {
  it("come from what is named, then [drivers.claude], then the built-in default", async () => {
    providers = false;
    // Built-in: a lead keeps Claude Code's own default and effort, a worker gets sonnet.
    let b = hub.create({ cwd: work, leadDriver: "claude" });
    expect(b.defaults()).toEqual({ lead: { model: "claude/default", effort: null }, worker: { model: "claude/sonnet", effort: null } });
    // The config block over the built-in default.
    Object.assign(claudeConfig, { leadModel: "opus", workerModel: "haiku", effort: "high", workerEffort: "low" });
    b = hub.create({ cwd: work, leadDriver: "claude" });
    expect(b.defaults()).toEqual({ lead: { model: "claude/opus", effort: "high" }, worker: { model: "claude/haiku", effort: "low" } });
    const sig = new AbortController().signal;
    await boardTool(b, "lead", "member_spawn", { handle: "plain", brief: "x" }, sig);
    expect(b.fold.members.get("plain")!.options).toMatchObject({ model: "claude/haiku", effort: "low" });
    // What is named over the config block.
    await boardTool(b, "lead", "member_spawn", { handle: "named", brief: "x", model: "sonnet", effort: "max" }, sig);
    expect(b.fold.members.get("named")!.options).toMatchObject({ model: "claude/sonnet", effort: "max" });
    const named = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    expect(named.fold.members.get("lead")!.options).toMatchObject({ model: "claude/sonnet", effort: "high" });
    // Within the tier limits: below a sonnet worker, a configured opus default gives way to haiku.
    claudeConfig.workerModel = "opus";
    expect(b.addMember({ handle: "sub", permission: "worker", driver: "claude", owner: "named" }).options["model"]).toBe("claude/haiku");
    // Claude Code has no "minimal" effort.
    expect(() => b.addMember({ handle: "bad", permission: "worker", driver: "claude", effort: "minimal" })).toThrow(/is not one of low, medium, high, xhigh, max/);
    await hub.interruptAll();
  });

  it("passes the effort to claude as --effort, and nothing when there is none", async () => {
    const b = hub.create({ cwd: work, lead: false });
    await script({ w1: [[{ text: "hi" }]], w2: [[{ text: "hi" }]] });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", effort: "low" });
    b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1", "w2"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "w2").length === 1, "both runs");
    const all = await runs();
    const one = all.find((r) => r.member === "w1")!.args;
    expect(one[one.indexOf("--effort") + 1]).toBe("low");
    expect(all.find((r) => r.member === "w2")!.args).not.toContain("--effort");
  });
});

describe("what a member is told about models", () => {
  it("names the providers, never the config file", () => {
    // A hub that reads the real config path of this test's home: there is none, so no provider.
    const h2 = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {} });
    let said = "";
    try {
      h2.create({ cwd: work, leadDriver: "daemon", leadModel: "haiku" });
    } catch (err) {
      said = err instanceof Error ? err.message : String(err);
    }
    expect(said).toBe('unknown model "haiku": the daemon driver takes <provider>/<model>, and no provider is configured');
    expect(() => h2.create({ cwd: work, leadDriver: "daemon" })).toThrow(/^no model given, and the daemon's config names no usable default_model$/);
    h2.closeAll();
  });
});

describe("the desktop", () => {
  let b: BoardRuntime;
  beforeEach(() => {
    b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator", driver: "claude" });
  });

  /** The tool results of `handle`, in order, each as the JSON of its content. */
  function results(handle: string): string[] {
    return store
      .traceEnvelopes(b.id, handle)
      .map((t) => t.event)
      .flatMap((e) => (e.type === "tool_result" ? [JSON.stringify(e.content)] : []));
  }

  function lastResult(handle: string): string {
    return results(handle).at(-1) ?? "";
  }

  it("is given only to a Claude Code worker, by the lead or the human, while it is on", () => {
    expect(() => b.addMember({ handle: "l2", permission: "orchestrator", driver: "claude", desktop: true })).toThrow(/the lead does not use the desktop itself/);
    expect(() => b.addMember({ handle: "d1", permission: "worker", driver: "daemon", desktop: true })).toThrow(/only Claude Code members can use the desktop/);
    b.addMember({ handle: "boss", permission: "worker", driver: "claude", model: "sonnet" });
    expect(() => b.addMember({ handle: "d2", permission: "worker", driver: "claude", model: "haiku", owner: "boss", desktop: true })).toThrow(/only the lead or the human/);
    expect(b.addMember({ handle: "eyes", permission: "worker", driver: "claude", owner: "lead", desktop: true }).options).toMatchObject({ desktop: true });
    expect(b.addMember({ handle: "eyes2", permission: "worker", driver: "claude", desktop: true }).options).toMatchObject({ desktop: true });
    desktop.configure({ enabled: false });
    expect(() => b.addMember({ handle: "d3", permission: "worker", driver: "claude", desktop: true })).toThrow(/desktop control is off/);
  });

  it("lets its holder screenshot through the door, refuses others meanwhile, and is free when the run ends", async () => {
    // The order is the test's, not a pause's: @other calls only once @eyes holds the desktop, and
    // @eyes keeps it until @other has been answered. Each waits, in a command of its fake's own, for
    // a file the test writes.
    const gate = (name: string): string => join(root, `gate-${name}`);
    const gated = (name: string): unknown => ({ own: `until [ -f '${gate(name)}' ]; do sleep 0.02; done` });
    await script({
      eyes: [[{ bash: curlTool("desktop_screenshot", {}) }, gated("eyes"), { text: "seen" }]],
      other: [[gated("other"), { bash: curlTool("desktop_windows", {}) }, { text: "tried" }]],
      plain: [[{ bash: curlTool("desktop_windows", {}) }, { text: "tried" }]],
    });
    b.addMember({ handle: "eyes", permission: "worker", driver: "claude", owner: "lead", desktop: true });
    b.addMember({ handle: "other", permission: "worker", driver: "claude", owner: "lead", desktop: true });
    b.addMember({ handle: "plain", permission: "worker", driver: "claude", owner: "lead" });
    b.post({ author: "human", thread: "general", body: "look", wake: ["eyes", "other", "plain"] });
    await until(() => desktop.holder === "@eyes on b1", "@eyes to hold the desktop");
    await writeFile(gate("other"), "");
    await until(() => settles(b, "other").length === 1, "@other's run");
    await writeFile(gate("eyes"), "");
    await until(() => ["eyes", "other", "plain"].every((h) => settles(b, h).length === 1), "all three runs");

    expect(results("eyes")[0]).toMatch(/Saved .*screens.*b1-eyes-1\.png: monitor 0 \(main\), 1280x720 px/);
    expect(lastResult("other")).toMatch(/EBUSY: the desktop is in use by @eyes on b1/);
    expect(lastResult("plain")).toMatch(/desktop_windows is not one of your board tools \(board_post, board_read, board_pass, board_sql/);
    expect(desktop.holder).toBeNull();
    const [eyesRun] = (await runs()).filter((r) => r.member === "eyes");
    expect(eyesRun!.args[eyesRun!.args.indexOf("--append-system-prompt") + 1]).toMatch(/You have the desktop[\s\S]*desktop_screenshot \{window\?/);
    const [plainRun] = (await runs()).filter((r) => r.member === "plain");
    expect(plainRun!.args[plainRun!.args.indexOf("--append-system-prompt") + 1]).not.toMatch(/You have the desktop/);
  });
});
