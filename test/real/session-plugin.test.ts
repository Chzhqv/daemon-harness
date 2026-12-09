/**
 * The session plugin against the real `claude` CLI: `claude -p` with the plugin written for a
 * scratch home as --plugin-dir, against a scratch daemon (a hub, and the member API with the owner
 * token), in a scratch work folder. The session attaches as @claude; its init frame lists the
 * client's tools, and neither Claude Code's own Agent nor a member's board_pass; a board_post it
 * makes lands on the board. About a cent (haiku). Nothing is installed: no `claude plugin` command
 * runs and no settings file is written; only the project's settings are read, as a lean member's.
 * What the run leaves under ~/.claude is listed by name, and nothing there is read or removed.
 *
 *   DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts test/real/session-plugin.test.ts
 */
import { spawn, type ChildProcess } from "node:child_process";
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BoardHub } from "../../src/board/hub.js";
import { CLIENT_TOOL_NAMES } from "../../src/board/member.js";
import { memberBaseEnv } from "../../src/board/drivers/claude-plugin.js";
import { BoardStore } from "../../src/board/store.js";
import { claudeSetup } from "../../src/cli/setup.js";
import { openMemberApi, type MemberApi } from "../../src/daemon/member-api.js";
import { attachSession } from "../../src/daemon/session.js";
import { sessionPluginDir, writeSessionPlugin } from "../../src/daemon/session-plugin.js";
import { MemberTokens, ownerToken } from "../../src/daemon/tokens.js";
import { statePaths, type StatePaths } from "../../src/paths.js";
import { NO_WAKE_DELAY } from "../helpers/wake-delay.js";

const enabled = process.env["DAEMON_REAL_CLAUDE"] === "1";
const MODEL = process.env["DAEMON_REAL_CLAUDE_MODEL"] ?? "haiku";

let root: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let work: string;
let child: ChildProcess | undefined;

beforeEach(async () => {
  // Outside the leak guard's own TMPDIR; short, so the socket path fits.
  root = mkdtempSync(join(process.env["DAEMON_TEST_TMP_BASE"] ?? tmpdir(), "rsp-"));
  paths = statePaths(join(root, "h"));
  mkdirSync(paths.stateDir, { recursive: true });
  work = join(root, "work");
  mkdirSync(work);
  store = BoardStore.open(paths.db);
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: () => {
      throw new Error("no provider in this test");
    },
  });
  const tokens = new MemberTokens();
  api = await openMemberApi({
    socket: paths.memberSocket,
    board: (id) => hub.get(id),
    tokens,
    ownerToken: ownerToken(paths.stateDir),
    attach: (req) => attachSession(hub, req),
    log: () => {},
  });
  // As in a daemon: with the member socket the board can start Claude Code workers, so the session
  // is offered member_spawn.
  hub.memberSocket = { socket: api.socket, mint: (b, h) => tokens.mint(b, h) };
});

afterEach(async () => {
  if (child !== undefined && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
  child = undefined;
  await api.close();
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/**
 * Every file under `dir` changed since `since` that `keep` keeps. Names only: nothing is read. A
 * link is never followed (~/.claude/skills and ~/.claude/agents hold links that lead out of it).
 */
function changedSince(dir: string, since: number, keep: (path: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let names: string[];
    try {
      names = readdirSync(d);
    } catch {
      return;
    }
    for (const name of names) {
      const p = join(d, name);
      let st;
      try {
        st = lstatSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (st.mtimeMs >= since && keep(p)) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

describe.runIf(enabled && process.platform === "linux")("real Claude Code: the session plugin", () => {
  it("attaches `claude -p` as @claude, lists the client's tools in its init frame and no Agent or board_pass, and lands its board_post", async () => {
    const b = hub.create({ cwd: work, lead: false });
    const setup = claudeSetup(paths);
    writeSessionPlugin(setup.dir, { socket: setup.socket, tokenFile: setup.tokenFile });
    const pluginDir = sessionPluginDir(setup.dir);

    // Before claude starts: the socket and the token file written into the module are the scratch home's.
    const module = readFileSync(join(pluginDir, "hooks", "register.tsx"), "utf8");
    const written = (name: string): string => JSON.parse(new RegExp(`^const ${name}: string = (".*");$`, "m").exec(module)?.[1] ?? '""') as string;
    expect(written("SOCKET")).toBe(paths.memberSocket);
    expect(written("TOKEN_FILE")).toBe(join(paths.stateDir, "token"));
    for (const p of [written("SOCKET"), written("TOKEN_FILE")]) expect(p.startsWith(`${paths.home}/`), p).toBe(true);

    const env = memberBaseEnv();
    delete env["DAEMON_MEMBER_TOKEN"];
    const since = Date.now() - 1000;
    const lines: string[] = [];
    let stderr = "";
    const exited = new Promise<number | null>((resolve) => {
      child = spawn(
        "claude",
        [
          "-p",
          "This is a test of a board tool. Call the board_post tool once, with body exactly: session-hello. Do nothing else, then reply with the single word: done",
          "--output-format",
          "stream-json",
          "--verbose",
          "--model",
          MODEL,
          "--max-turns",
          "4",
          "--plugin-dir",
          pluginDir,
          // None of the user's own settings, plugins or hooks, and no MCP servers, as a lean member's.
          "--setting-sources",
          "project",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
          "--allowedTools",
          "board_post",
        ],
        { cwd: work, env, stdio: ["ignore", "pipe", "pipe"] },
      );
      let buf = "";
      child.stdout!.on("data", (d: Buffer) => {
        buf += d.toString("utf8");
        const parts = buf.split("\n");
        buf = parts.pop()!;
        lines.push(...parts.filter((l) => l.trim() !== ""));
      });
      child.stderr!.on("data", (d: Buffer) => (stderr += d.toString("utf8")));
      child.once("exit", (code) => resolve(code));
    });
    const code = await exited;
    const frames = lines.map((l) => JSON.parse(l) as Record<string, unknown>);
    const init = frames.find((f) => f["type"] === "system" && f["subtype"] === "init");
    const result = frames.find((f) => f["type"] === "result");
    const session = String(init?.["session_id"]);
    const slug = work.replace(/[^A-Za-z0-9]/g, "-");
    // Other projects' transcripts change too while it runs (the session that runs this test, for one).
    const left = changedSince(join(homedir(), ".claude"), since, (p) => !p.includes("/.claude/projects/") || p.includes(slug) || p.includes(session));
    // For the report, before any check, so that a failing run shows them too: the cost, the init
    // frame's tools, and what changed under ~/.claude while it ran (names only).
    console.log(`session plugin real test: exit ${String(code)}, cost $${String(result?.["total_cost_usd"])}, session ${session}`);
    console.log(`init tools: ${JSON.stringify(init?.["tools"] ?? null)}`);
    console.log(`changed under ~/.claude while it ran:\n${left.map((p) => `  ${p}`).join("\n") || "  (nothing found)"}`);
    expect(left).not.toContain(join(homedir(), ".claude", "settings.json"));
    expect(code, stderr.slice(-2000)).toBe(0);

    // The init frame: the client's tools, and neither Agent nor board_pass.
    expect(init, "the init frame").toBeDefined();
    const tools = init!["tools"] as string[];
    for (const name of CLIENT_TOOL_NAMES) expect(tools, name).toContain(name);
    expect(tools).not.toContain("Agent");
    expect(tools).not.toContain("board_pass");
    for (const gone of ["Task", "SendMessage", "TeamCreate", "CronCreate", "ScheduleWakeup", "EnterWorktree", "RemoteTrigger"]) expect(tools).not.toContain(gone);

    // It attached as @claude, a client of the board, and its post landed in its thread.
    expect(b.members().map((m) => [m.handle, m.permission])).toEqual([["claude", "client"]]);
    const post = b.posts().find((p) => p.author === "claude");
    expect(post, "the session's post").toBeDefined();
    expect(post!.body).toContain("session-hello");
    expect(post!.thread).toBe(1);
  });
});
