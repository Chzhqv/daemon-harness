/**
 * Stream input against the real `claude` CLI: a human's post written while a member is in a tool
 * call is written into its running session, read there, and costs no run. Costs about a cent (haiku).
 *
 *   DAEMON_REAL_CLAUDE=1 npx vitest run --config vitest.real.config.ts test/real/claude-stream.test.ts
 */
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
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
/** What the daemon logged, in order. */
let logged: string[];

const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason + (t.event.error !== undefined ? `: ${t.event.error}` : "")] : []));

async function until(cond: () => boolean, what: string, ms = 180_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

beforeEach(async () => {
  // Outside the leak guard's own TMPDIR; short, so the socket path fits.
  root = mkdtempSync(join(process.env["DAEMON_TEST_TMP_BASE"] ?? tmpdir(), "rcs-"));
  paths = statePaths(join(root, "h"));
  mkdirSync(paths.stateDir, { recursive: true });
  work = join(root, "work");
  mkdirSync(work);
  store = BoardStore.open(paths.db);
  claude = {};
  logged = [];
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: (line) => logged.push(line),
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

describe.runIf(enabled && process.platform === "linux")("real Claude Code: stream input", () => {
  it("reads a human's post written while the member is in a tool call in the same session, and the board shows one run", async () => {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude", model: MODEL });
    b.post({
      author: "human",
      thread: "general",
      body: "Test task. Run the shell command `sleep 8; echo slept` with Bash, unchanged, and wait for it. Then reply in one line, and if a later message gave you a code word, put it in that line.",
      wake: ["w1"],
    });
    const jobs = (type: string) => store.boardEnvelopes(b.id).filter((e) => e.event.type === type && "owner" in e.event && e.event.owner === "w1");
    await until(() => jobs("job_spawned").some((e) => e.event.type === "job_spawned" && e.event.command.includes("sleep 8")), "the member's command to start");
    const post = b.post({ author: "human", thread: "general", body: "The code word is PELICAN.", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "the member's run");
    await new Promise((r) => setTimeout(r, 3000)); // a second run, were one owed, would start now

    const trace = store.traceEnvelopes(b.id, "w1").map((t) => t.event);
    const said = trace.flatMap((e) => (e.type === "assistant_message" ? e.content.flatMap((c) => (c.type === "text" ? [c.text] : [])) : [])).join(" | ");
    const frameLines = logged.filter((l) => /: frame \d+ /.test(l));
    console.log(`daemon log: ${JSON.stringify(frameLines)}\nmember said: ${said}`);

    expect(settles(b, "w1")).toEqual(["done"]);
    // The post came while the command ran: the command's job ended after it.
    const ended = jobs("job_ended").find((e) => e.event.type === "job_ended" && e.event.command.includes("sleep 8"));
    expect(ended?.seq).toBeGreaterThan(post.seq);
    // Written to the session and read there: an inbox row, recorded when the session read it.
    expect(frameLines.some((l) => /frame 1 \(seq \d+ to \d+\) written to its session/.test(l))).toBe(true);
    expect(frameLines.some((l) => /frame 1 \(seq \d+ to \d+\) read in (the running turn|a turn of its own)/.test(l))).toBe(true);
    const inbox = trace.flatMap((e) => (e.type === "inbox" ? [e] : []));
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({ run: 1, to_board_seq: post.seq });
    expect(inbox[0]!.text).toContain("PELICAN");
    expect(store.cursor(b.id, "w1")).toBeGreaterThanOrEqual(post.seq);
    // One run.
    expect(trace.filter((e) => e.type === "run_started")).toHaveLength(1);
  });
});
