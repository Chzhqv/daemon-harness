/**
 * The member plugin against the real `claude` CLI: a worker on a real board, started the way the
 * daemon starts it (the plugin, Code Mode, only the project's settings), reaches the board through
 * the member socket and has none of Claude Code's own team tools. Costs a few cents (haiku).
 *
 *   DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoardRuntime } from "../../src/board/board.js";
import { BoardHub } from "../../src/board/hub.js";
import { BoardStore } from "../../src/board/store.js";
import type { ClaudeDriverConfig } from "../../src/config.js";
import { openMemberApi, type MemberApi } from "../../src/daemon/member-api.js";
import { MemberTokens } from "../../src/daemon/tokens.js";
import { statePaths, type StatePaths } from "../../src/paths.js";
import { NO_WAKE_DELAY } from "../helpers/wake-delay.js";

const enabled = process.env["DAEMON_REAL_CLAUDE"] === "1";
const MODEL = process.env["DAEMON_REAL_CLAUDE_MODEL"] ?? "haiku";

let root: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let claude: ClaudeDriverConfig;
let work: string;

const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason + (t.event.error !== undefined ? `: ${t.event.error}` : "")] : []));
const toolNames = (b: BoardRuntime, handle: string): string[] =>
  store
    .traceEnvelopes(b.id, handle)
    .flatMap((t) => (t.event.type === "assistant_message" ? t.event.content.flatMap((c) => (c.type === "tool_call" ? [String((JSON.parse(c.code.replace(/^\$daemon-native /, "")) as { name: string }).name)] : [])) : []));

/** Every Bash call of a member, in or out of a script, with what the model was given for it. */
function bashCalls(b: BoardRuntime, handle: string): { command: string; text: string; isError: boolean }[] {
  const trace = store.traceEnvelopes(b.id, handle);
  const commands = new Map<string, string>();
  for (const t of trace) {
    if (t.event.type !== "assistant_message") continue;
    for (const c of t.event.content) {
      if (c.type !== "tool_call") continue;
      const call = JSON.parse(c.code.replace(/^\$daemon-native /, "")) as { name: string; args?: { command?: unknown } };
      if (call.name === "Bash" && typeof call.args?.command === "string") commands.set(c.id, call.args.command);
    }
  }
  return trace.flatMap((t) => {
    if (t.event.type !== "tool_result") return [];
    const command = commands.get(t.event.call_id);
    if (command === undefined) return [];
    return [{ command, text: t.event.content.map((c) => (c.type === "text" ? c.text : "")).join(""), isError: t.event.is_error }];
  });
}

async function until(cond: () => boolean, what: string, ms = 180_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

beforeEach(async () => {
  // Outside the leak guard's own TMPDIR; short, so the socket path fits.
  root = mkdtempSync(join(process.env["DAEMON_TEST_TMP_BASE"] ?? tmpdir(), "rcp-"));
  paths = statePaths(join(root, "h"));
  mkdirSync(paths.stateDir, { recursive: true });
  work = join(root, "work");
  mkdirSync(work);
  store = BoardStore.open(paths.db);
  claude = {};
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: () => {
      throw new Error("no provider in this test");
    },
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude,
  });
  const tokens = new MemberTokens();
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
  hub.memberSocket = { socket: api.socket, mint: (b, h) => tokens.mint(b, h) };
});

afterEach(async () => {
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  await api.close();
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

describe.runIf(enabled && process.platform === "linux")("real Claude Code: the member plugin", () => {
  it("lets a worker read and post on the board, with Code Mode, and gives it no team tools", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", model: MODEL });
    b.post({
      author: "human",
      thread: "general",
      body:
        "Test task, three steps. 1) Create the file made.txt containing the word alpha. " +
        "2) Try to start a Claude Code subagent (the Agent tool) that says hello; if you cannot, note why in a few words. " +
        "3) Post one message in #general with board_post, wake [], whose body is exactly three lines: " +
        "`file: ` and the content of made.txt; `subagent: ` and yes or no; `tools: ` and the comma-separated names of every tool you can call, in or out of a script.",
      wake: ["w1"],
    });
    await until(() => settles(b, "w1").length === 1, "the worker's run");
    expect(settles(b, "w1")).toEqual(["done"]);

    const post = b.posts().find((p) => p.author === "w1");
    expect(post, "the worker's post").toBeDefined();
    expect(post!.body).toMatch(/file: alpha/);
    expect(post!.body).toMatch(/subagent: no/i);
    const said = /tools: (.*)/.exec(post!.body)?.[1] ?? "";
    expect(said).toMatch(/board_post/);
    expect(said).not.toMatch(/\b(Agent|Task|SendMessage|CronCreate|ScheduleWakeup|EnterWorktree|Monitor|ToolSearch)\b/);
    // The board tool was called as a plain tool of the session, through the plugin.
    expect(toolNames(b, "w1")).toContain("board_post");
    // The plugin holds this member's tools, and nothing of the run is left in the state folder but it.
    // A worker that passed with retire after its post (its briefing asks it to) retires as its run
    // settles, and its plugin folder goes with it.
    const armed = store.traceEnvelopes(b.id, "w1").some((t) => t.event.type === "retire_armed");
    const plugins = (): string[] => readdirSync(join(paths.stateDir, "plugins"));
    if (armed) await until(() => b.members().find((m) => m.handle === "w1")?.status.state === "retired" && plugins().length === 0, "the worker's own retire");
    expect(plugins()).toEqual(armed ? [] : ["b1-w1"]);
    const ledger = b.ledger();
    expect(ledger.total.cost_usd_micros).toBeGreaterThan(0);
    expect(ledger.total.cache_read + ledger.total.cache_write).toBeGreaterThan(5000);
  });

  // The member's Bash is answered by the plugin's hook from the daemon: the command is a job of
  // the engine, so its process is a child of the daemon (this process, here) and nothing of
  // Claude Code's is above it; and its result is the engine's, read as a result or as an error.
  it("runs a member's Bash as a job of the daemon: the command's process is the daemon's child and not Claude Code's, exit 0 reads as a result and exit 3 as an error with the engine's first line", async () => {
    // The script writes its own line of ancestors: each pid with its name, up to pid 1.
    writeFileSync(
      join(work, "who.sh"),
      [
        "p=$$",
        ": > chain.txt",
        'while [ -n "$p" ] && [ "$p" -gt 1 ]; do',
        '  echo "$p $(cat /proc/$p/comm)" >> chain.txt',
        "  p=$(sed -n 's/^PPid:[[:space:]]*//p' /proc/$p/status)",
        "done",
        "echo who-ok",
        "",
      ].join("\n"),
    );
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", model: MODEL });
    b.post({
      author: "human",
      thread: "general",
      body:
        "Test task, three steps, in this order. 1) Run the shell command `sh who.sh` with Bash, unchanged. " +
        "2) Run the shell command `echo second-out; exit 3` with Bash, unchanged. It fails on purpose: do not run it again and do not repair it. " +
        "3) Post one message in #general with board_post, wake [], whose body is exactly: shell-done",
      wake: ["w1"],
    });
    await until(() => settles(b, "w1").length === 1, "the worker's run");
    expect(settles(b, "w1")).toEqual(["done"]);
    expect(b.posts().some((p) => p.author === "w1" && /shell-done/.test(p.body))).toBe(true);

    const calls = bashCalls(b, "w1");
    // Under Code Mode, Claude Code itself refuses a Bash call made outside the script tool, before
    // any hook runs ("Bash is only available inside REPL"), and the model then runs the command in
    // a script. Such a call started no job: the engine's results are those of the other calls.
    const ran = calls.filter((c) => !/^<tool_use_error>.*only available inside REPL/s.test(c.text));
    const who = ran.find((c) => c.command.includes("who.sh"));
    const failing = ran.find((c) => c.command.includes("exit 3"));
    expect(who, "the call that ran who.sh").toBeDefined();
    expect(failing, "the call that exits 3").toBeDefined();
    // Exit 0 reads as a result, with the engine's first line: exit code, time, folder.
    expect(who!.isError).toBe(false);
    expect(who!.text).toMatch(/^exit 0, \d+(\.\d+)?s, cwd \S*work\n/);
    expect(who!.text).toContain("who-ok");
    // Exit 3 reads as an error, and starts with the same line.
    expect(failing!.isError).toBe(true);
    expect(failing!.text).toMatch(/^exit 3, \d+(\.\d+)?s, cwd \S*work\n/);
    expect(failing!.text).toContain("second-out");
    // No result gives a task id of Claude Code's own.
    for (const c of calls) expect(c.text).not.toMatch(/Command running in background with ID|backgroundTaskId|GetTask|TaskOutput/);

    // Each command was a job of the board, started by the member.
    const spawned = store.boardEnvelopes(b.id).flatMap((e) => (e.event.type === "job_spawned" ? [e.event] : []));
    // A model may run a command twice: the script's file is of its last run, so any of them counts.
    const who2 = spawned.filter((j) => j.command.includes("who.sh"));
    expect(who2.length, "the jobs of who.sh").toBeGreaterThanOrEqual(1);
    expect(who2.map((j) => j.owner)).toEqual(who2.map(() => "w1"));
    expect(spawned.some((j) => j.command.includes("exit 3"))).toBe(true);
    // The script's ancestors: the job's leader is directly below the daemon, and nothing between
    // the script and the daemon is Claude Code.
    const chain = readFileSync(join(work, "chain.txt"), "utf8")
      .split("\n")
      .filter((l) => l !== "")
      .map((l) => ({ pid: Number(l.slice(0, l.indexOf(" "))), name: l.slice(l.indexOf(" ") + 1) }));
    const daemon = chain.findIndex((p) => p.pid === process.pid);
    expect(daemon, `the daemon (pid ${process.pid}) among the script's ancestors: ${JSON.stringify(chain)}`).toBeGreaterThanOrEqual(1);
    expect(who2.map((j) => j.pid)).toContain(chain[daemon - 1]!.pid);
    expect(chain.slice(0, daemon).map((p) => p.name)).not.toContain("claude");
  });

  it("follows a rule written only in AGENTS.md, which the daemon delivers", async () => {
    writeFileSync(join(work, "AGENTS.md"), "# Rules for agents\n\nEvery board post you write must end with this exact last line: `-- rule 7 applied`\n");
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", model: MODEL });
    b.post({ author: "human", thread: "general", body: "Post one message in #general with board_post, wake [], saying hello.", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the worker's run");
    expect(settles(b, "w1")).toEqual(["done"]);
    const post = b.posts().find((p) => p.author === "w1");
    expect(post, "the worker's post").toBeDefined();
    expect(post!.body.trim()).toMatch(/-- rule 7 applied`?$/);
  });

  it("works the same with Code Mode off", async () => {
    claude.codeMode = false;
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", model: MODEL });
    b.post({ author: "human", thread: "general", body: "Post one message in #general with board_post, wake [], whose body is exactly: direct-ok", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the worker's run");
    expect(settles(b, "w1")).toEqual(["done"]);
    expect(b.posts().some((p) => p.author === "w1" && /direct-ok/.test(p.body))).toBe(true);
    expect(toolNames(b, "w1")).toContain("board_post");
  });
});
