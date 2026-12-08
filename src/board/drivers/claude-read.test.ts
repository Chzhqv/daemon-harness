/**
 * `board_read` from both drivers (E). The fake `claude` (test/helpers/fake-claude.mjs) calls a board
 * tool the way the member plugin does: from the tools written into the member's plugin, forwarding
 * only the arguments that tool declares, through the member socket. The daemon-driver member gets
 * the same tool from the fake model. Both read while both are at work, so the members line, which
 * says who is working, is the same for both, and so is the whole text.
 */
import { writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../../test/helpers/fake-model.js";
import type { ClaudeDriverConfig, ResolvedModel } from "../../config.js";
import { openMemberApi, type MemberApi } from "../../daemon/member-api.js";
import { MemberTokens } from "../../daemon/tokens.js";
import { Jobs } from "../../jobs/jobs.js";
import { statePaths, type StatePaths } from "../../paths.js";
import type { BoardRuntime } from "../board.js";
import { BoardHub } from "../hub.js";
import { BoardStore } from "../store.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../../../test/helpers/fake-claude.mjs", import.meta.url));

let root: string;
let work: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let tokens: MemberTokens;
let fake: FakeModel;
let scenario: string;
let claudeConfig: ClaudeDriverConfig;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-read-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = join(root, "claude-log.ndjson");
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  tokens = new MemberTokens();
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude: claudeConfig,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 20_000, graceMs: 300 }),
  });
  hub.memberSocket = { socket: paths.memberSocket, mint: (b, handle) => tokens.mint(b, handle) };
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  hub.closeAll();
  await api.close();
  await fake.close();
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  delete process.env["FAKE_CLAUDE_LOG"];
  await rm(root, { recursive: true, force: true });
});

/** The tool results of a member, in order, without the line the fake `claude` adds to each. */
const results = (b: BoardRuntime, handle: string): string[] =>
  store
    .traceEnvelopes(b.id, handle)
    .flatMap((t) => (t.event.type === "tool_result" ? [t.event.content.map((c) => (c.type === "text" ? c.text : "")).join("").replace(/\n\[tools: [^\]]*\]$/, "")] : []));
const settled = (b: BoardRuntime, handle: string): number => store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "run_settled").length;

describe("board_read from both drivers (E)", () => {
  it("a Claude Code member and a daemon-driver member get the same bounded text from the same call", async () => {
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "cc", permission: "worker", owner: "lead", driver: "claude", model: "haiku" });
    b.addMember({ handle: "dd", permission: "worker", owner: "lead" });
    for (let i = 0; i < 30; i++) b.post({ author: "human", thread: "general", body: `note ${i} ${"z".repeat(400)}`, wake: [] });
    b.post({ author: "human", thread: "main", body: "not in general", wake: [] });
    const since = b.fold.posts[2]!.seq;
    const args = { thread: "general", since, offset: 3, max_bytes: 3000, only_waking_me: false };

    // cc reads, then stays at work in a command until the test opens its gate.
    const gate = join(root, "gate-cc");
    await writeFile(scenario, JSON.stringify({ cc: [[{ tool: { name: "board_read", arguments: args } }, { bash: `until [ -f '${gate}' ]; do sleep 0.05; done; echo through` }, { text: "read" }]] }));
    // dd's first answer, its read, waits until cc has read; it is at work all the while.
    let letDdRead = (): void => {};
    const ddReads = new Promise<void>((r) => (letDdRead = r));
    fake.enqueueFor("You are @dd", { toolCalls: [{ id: "r1", name: "board_read", arguments: args }], hold: ddReads }, { text: "read" });

    try {
      b.post({ author: "human", thread: "general", body: "read the notes", wake: ["cc", "dd"] });
      await until(() => results(b, "cc").length === 1, "cc's read");
      expect(b.memberStatus(b.fold.members.get("dd")!).state).toBe("working");
    } finally {
      letDdRead();
    }
    await until(() => results(b, "dd").length === 1, "dd's read");
    expect(b.memberStatus(b.fold.members.get("cc")!).state).toBe("working");
    writeFileSync(gate, "");
    await until(() => settled(b, "cc") === 1 && settled(b, "dd") === 1, "both runs");

    const [fromClaude] = results(b, "cc");
    const [fromDaemon] = results(b, "dd");
    expect(fromClaude).toBe(fromDaemon);
    expect(Buffer.byteLength(fromClaude!)).toBeLessThanOrEqual(3000);
    expect(fromClaude!.startsWith("members: @lead (orchestrator, waiting), @cc (worker, working), @dd (worker, working)\n\n")).toBe(true);
    // The posts of #general after `since`, from the fourth on, and the mark that goes on.
    const shown = [...fromClaude!.matchAll(/^#(\w+) · post (\d+) · @/gm)].map((m) => [m[1], Number(m[2])]);
    const general = b.fold.posts.filter((p) => p.thread === b.resolveThread("general").id && p.seq > since).map((p) => p.seq);
    expect(shown).toEqual(general.slice(3, 3 + shown.length).map((s) => ["general", s]));
    expect(fromClaude).toMatch(new RegExp(`\\n\\[… ${general.length - 3 - shown.length} more posts: board_read offset=${3 + shown.length}\\]$`));
  });
});
