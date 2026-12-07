/**
 * The member plugin against the real `claude` CLI: a worker on a real board, started the way the
 * daemon starts it (the plugin, Code Mode, only the project's settings), reaches the board through
 * the member socket and has none of Claude Code's own team tools. Costs a few cents (haiku).
 *
 *   DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts
 */
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
    expect(readdirSync(join(paths.stateDir, "plugins"))).toEqual(["b1-w1"]);
    const ledger = b.ledger();
    expect(ledger.total.cost_usd_micros).toBeGreaterThan(0);
    expect(ledger.total.cache_read + ledger.total.cache_write).toBeGreaterThan(5000);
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
