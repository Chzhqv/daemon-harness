/**
 * Part 8c, E with the fake Claude. The board's dossier reaches each Claude Code member's next run
 * once, as a `[dossier]` section of its first message; it is not sent again while it does not
 * change, and is sent again when it changes (an emptied dossier says so), and after 7a's reset: a
 * `compact_boundary` frame, a new session, a lost session.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ClaudeDriverConfig, ResolvedModel } from "../../config.js";
import { openMemberApi, type MemberApi } from "../../daemon/member-api.js";
import { MemberTokens } from "../../daemon/tokens.js";
import { Jobs } from "../../jobs/jobs.js";
import { statePaths, type StatePaths } from "../../paths.js";
import type { TraceEvent } from "../../proto/board.js";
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
let scenario: string;
let log: string;
let claudeConfig: ClaudeDriverConfig;

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-dossier-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  log = join(root, "claude-log.ndjson");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = log;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  tokens = new MemberTokens();
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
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
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  delete process.env["FAKE_CLAUDE_LOG"];
  await rm(root, { recursive: true, force: true });
});

async function script(s: Record<string, unknown[][]>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

/** Each run of `member` the fake saw: its arguments and its first message. */
function runs(member: string): { args: string[]; input: string }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { member: string; args: string[]; input: string })
    .filter((r) => r.member === member);
}
const resumed = (r: { args: string[] }): boolean => r.args.includes("--resume");
const trace = (b: BoardRuntime, h: string): TraceEvent[] => store.traceEnvelopes(b.id, h).map((t) => t.event);
const settles = (b: BoardRuntime, h: string): string[] => trace(b, h).flatMap((e) => (e.type === "run_settled" ? [e.reason] : []));
/** The dossier rows of `h`'s trace, oldest first. */
const dossiers = (b: BoardRuntime, h: string): string[] => trace(b, h).flatMap((e) => (e.type === "context" && e.kind === "dossier" ? [e.text] : []));
/** How many `[dossier]` sections a first message holds. */
const sections = (input: string): number => (input.match(/^\[dossier\]$/gm) ?? []).length;

const decision = (b: BoardRuntime): number => b.post({ author: "human", thread: "general", body: "Decision: the log is append-only.", wake: [], pinned: true }).seq;

describe("E. the dossier reaches Claude Code members", () => {
  it("each member's next run once; not again while unchanged; again when it changes and when it empties", async () => {
    const five = [[{ text: "1" }], [{ text: "2" }], [{ text: "3" }], [{ text: "4" }], [{ text: "5" }]];
    await script({ lead: five, w1: five });
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "lead", permission: "orchestrator", driver: "claude" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    const first = decision(b);
    let n = 0;
    const wakeBoth = async (): Promise<void> => {
      n += 1;
      b.post({ author: "human", thread: "general", body: `task ${n}`, wake: ["lead", "w1"] });
      await until(() => settles(b, "lead").length === n && settles(b, "w1").length === n, `run ${n}`);
    };

    await wakeBoth();
    for (const h of ["lead", "w1"]) {
      const [text] = dossiers(b, h);
      expect(text, h).toContain(`· post ${first} · @human · pinned\nDecision: the log is append-only.`);
      expect(runs(h)[0]!.input, h).toContain(`[dossier]\n${text}`);
      expect(sections(runs(h)[0]!.input), h).toBe(1);
    }

    await wakeBoth();
    for (const h of ["lead", "w1"]) {
      expect(resumed(runs(h)[1]!), h).toBe(true);
      expect(sections(runs(h)[1]!.input), h).toBe(0);
      expect(dossiers(b, h), h).toHaveLength(1);
    }

    const plan = b.post({ author: "lead", thread: "general", body: "Plan: two steps.", wake: [], pinned: true }).seq;
    await wakeBoth();
    for (const h of ["lead", "w1"]) {
      const text = dossiers(b, h)[1]!;
      expect(text, h).toContain(`· post ${plan} · @lead · pinned\nPlan: two steps.`);
      expect(runs(h)[2]!.input, h).toContain(`[dossier]\n${text}`);
    }

    b.pin("human", first, false);
    b.pin("lead", plan, false);
    await wakeBoth();
    for (const h of ["lead", "w1"]) expect(runs(h)[3]!.input, h).toContain(`[dossier]\nThe dossier of b${b.id} is empty: nothing is pinned now.`);

    await wakeBoth();
    for (const h of ["lead", "w1"]) {
      expect(sections(runs(h)[4]!.input), h).toBe(0);
      expect(dossiers(b, h), h).toHaveLength(3);
    }
  });

  function worker(): BoardRuntime {
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    return b;
  }
  const wake = async (b: BoardRuntime, n: number): Promise<void> => {
    b.post({ author: "human", thread: "general", body: `task ${n}`, wake: ["w1"] });
    await until(() => settles(b, "w1").length === n, `run ${n}`);
  };

  it("again after a compact_boundary frame, at the next run, which resumes the session; not at the run after", async () => {
    await script({ w1: [[{ text: "working" }, { compact: { trigger: "auto", pre_tokens: 167_000 } }, { text: "one" }], [{ text: "two" }], [{ text: "three" }]] });
    const b = worker();
    decision(b);
    for (const n of [1, 2, 3]) await wake(b, n);
    const [one, two, three] = runs("w1");
    const [text] = dossiers(b, "w1");
    expect(one!.input).toContain(`[dossier]\n${text}`);
    expect(resumed(two!)).toBe(true);
    expect(two!.input).toContain(`[dossier]\n${text}`);
    expect(sections(three!.input)).toBe(0);
  });

  it("again in a new session: after a run that recorded it and started no session", async () => {
    await script({ w1: [[{ text: "fresh start" }], [{ text: "two" }]] });
    const b = worker();
    decision(b);
    claudeConfig.command = join(root, "no-such-claude");
    await wake(b, 1);
    expect(dossiers(b, "w1")).toHaveLength(1);
    claudeConfig.command = FAKE;
    await wake(b, 2);
    await wake(b, 3);
    const [two, three] = runs("w1");
    expect(resumed(two!)).toBe(false);
    expect(two!.input).toContain(`[dossier]\n${dossiers(b, "w1")[0]}`);
    expect(sections(three!.input)).toBe(0);
  });

  it("again in the new session that replaces a lost one, within the same run", async () => {
    await script({ w1: [[{ text: "one" }], [{ error: "No conversation found with session ID: s-1" }], [{ text: "fresh start" }]] });
    const b = worker();
    decision(b);
    await wake(b, 1);
    await wake(b, 2);
    const [one, lost, fresh] = runs("w1");
    const [text] = dossiers(b, "w1");
    expect(one!.input).toContain(`[dossier]\n${text}`);
    expect(resumed(lost!)).toBe(true);
    expect(sections(lost!.input)).toBe(0);
    expect(resumed(fresh!)).toBe(false);
    expect(fresh!.input).toContain(`[dossier]\n${text}`);
    expect(settles(b, "w1")).toEqual(["done", "done"]);
  });
});
