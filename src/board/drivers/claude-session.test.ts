/**
 * A Claude Code session that does not hold what the member was told is given all of it again:
 * `[you]`, every standing context of the project (environment, instructions, skills, memory), the
 * board's threads and its members. A session is in that state when it is new, also after a run that
 * recorded the sections but never got as far as Claude Code's first line, and when Claude Code has
 * compacted it. A resumed session Claude Code says it does not have is replaced, within the run, by
 * a new one given all of it.
 *
 * The fake `claude` (test/helpers/fake-claude.mjs) logs each run's arguments and first message: a
 * test reads there what each session was given. The project has every kind of standing context.
 */
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { STANDING_KINDS } from "../../agent/project.js";
import { renderTraceEvent } from "../../cli/board.js";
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
const hubs: BoardHub[] = [];
/** The boards of a daemon the test killed: their runs are stopped at the end, as a real kill would have. */
const killed: BoardRuntime[] = [];

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

function openHub(): BoardHub {
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude: claudeConfig,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 20_000, graceMs: 300 }),
  });
  h.memberSocket = { socket: paths.memberSocket, mint: (b, handle) => tokens.mint(b, handle) };
  hubs.push(h);
  return h;
}

/** The daemon is gone: its boards act no more, and its runs never settle. A new one starts on the same database. */
function restart(): void {
  const old = hub;
  killed.push(...old.list().map((info) => old.get(info.id)));
  old.closeAll();
  hub = openHub();
}

async function script(s: Record<string, unknown[][]>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

/** Each run of `member` the fake saw: its arguments and its first message. */
function runs(member = "w1"): { args: string[]; input: string }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { member: string; args: string[]; input: string })
    .filter((r) => r.member === member);
}

/** The session a run of the fake resumed; null for a new one. */
const resumedSession = (r: { args: string[] }): string | null => (r.args.includes("--resume") ? r.args[r.args.indexOf("--resume") + 1]! : null);

/** What a session that holds nothing is given, in this order: who the member is, the project's standing context, the board's. */
const EVERY = ["[you]", "[environment]", "[instructions]", "[skills]", "[memory]", "[threads]", "[roster]"];
/** The sections a first message holds, by their header lines. */
const heads = (input: string): string[] => input.match(/^\[(?:you|environment|instructions|skills|memory|threads|roster)\]$/gm) ?? [];

const trace = (b: BoardRuntime, handle = "w1"): TraceEvent[] => store.traceEnvelopes(b.id, handle).map((t) => t.event);
const settles = (b: BoardRuntime, handle = "w1"): string[] =>
  trace(b, handle).flatMap((e) => (e.type === "run_settled" ? [`${e.reason}${e.error ? `: ${e.error}` : ""}`] : []));
/** The trace events of run `n`, from its start to the next run's start. */
function ofRun(b: BoardRuntime, n: number, handle = "w1"): TraceEvent[] {
  const all = trace(b, handle);
  const at = all.findIndex((e) => e.type === "run_started" && e.run === n);
  const next = all.findIndex((e, i) => i > at && e.type === "run_started");
  return all.slice(at, next < 0 ? undefined : next);
}
/** True for the record of a compaction by Claude Code (compared by its name, so this file also runs against older sources). */
const isCompaction = (e: TraceEvent): boolean => (e.type as string) === "claude_compacted";
/** The kinds of run `n`'s context rows, in order. */
const rowsOf = (b: BoardRuntime, n: number): string[] => ofRun(b, n).flatMap((e) => (e.type === "context" ? [e.kind] : []));

/** A board the human started, with one Claude Code worker, w1. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
  return b;
}

const wake = (b: BoardRuntime, body: string): void => {
  b.post({ author: "human", thread: "general", body, wake: ["w1"] });
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-session-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  // Every standing context a project can have: its instructions, a skill and its memory.
  await mkdir(join(work, ".agents", "skills", "deploy"), { recursive: true });
  await mkdir(join(work, ".agents", "memory"), { recursive: true });
  await writeFile(join(work, "AGENTS.md"), "Rule A: sign every post with -- w.");
  await writeFile(join(work, ".agents", "skills", "deploy", "SKILL.md"), "---\nname: deploy\ndescription: Ship it safely\n---\nsteps");
  await writeFile(join(work, ".agents", "memory", "MEMORY.md"), "- the build takes ten minutes");
  scenario = join(root, "scenario.json");
  log = join(root, "claude-log.ndjson");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = log;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  tokens = new MemberTokens();
  hub = openHub();
  // The member socket serves whichever hub is the daemon's now.
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  await Promise.all(killed.splice(0).map((b) => b.interruptAll()));
  for (const h of hubs.splice(0)) {
    await h.interruptAll();
    await h.jobs.close("system", "the test is over");
    h.closeAll();
  }
  await api.close();
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  delete process.env["FAKE_CLAUDE_LOG"];
  await rm(root, { recursive: true, force: true });
});

describe("J. a run that recorded the sections and started no session is followed by a new session given [you] and every section, though none of them changed", () => {
  /** Run 1 recorded every section and no session; run 2's new session is given all of them again. */
  function expectEverythingAgain(b: BoardRuntime, two: { args: string[]; input: string }): void {
    expect(rowsOf(b, 1)).toEqual(["environment", "instructions", "skills", "memory", "threads", "roster", "wake"]);
    expect(resumedSession(two)).toBeNull();
    expect(heads(two.input)).toEqual(EVERY);
    // It records them as its own rows, so the trace holds what this session read.
    expect(rowsOf(b, 2)).toEqual(["environment", "instructions", "skills", "memory", "threads", "roster", "wake", "claude_session"]);
  }

  it("when Claude Code cannot start", async () => {
    await script({ w1: [[{ text: "fresh start" }]] });
    const b = board();
    claudeConfig.command = join(root, "no-such-claude");
    wake(b, "first task");
    await until(() => settles(b).length === 1, "the run that cannot start Claude Code");
    expect(settles(b)[0]).toMatch(/^error: cannot start .*no-such-claude/);
    claudeConfig.command = FAKE;
    wake(b, "second task");
    await until(() => settles(b).length === 2, "the next run");
    const [two] = runs();
    expectEverythingAgain(b, two!);
    expect(two!.input).toContain("second task");
    expect(settles(b)[1]).toBe("done");
  });

  it("when the member socket is not open", async () => {
    await script({ w1: [[{ text: "fresh start" }]] });
    const b = board();
    const socket = hub.memberSocket;
    hub.memberSocket = null;
    wake(b, "first task");
    await until(() => settles(b).length === 1, "the run that finds no member socket");
    expect(settles(b)[0]).toMatch(/member socket, which is not open/);
    hub.memberSocket = socket;
    wake(b, "second task");
    await until(() => settles(b).length === 2, "the next run");
    const [two] = runs();
    expectEverythingAgain(b, two!);
    expect(two!.input).toContain("second task");
    expect(settles(b)[1]).toBe("done");
  });

  it("when the daemon dies before Claude Code's first line", async () => {
    await script({ w1: [[{ quiet: 60_000 }, { text: "never said" }], [{ text: "fresh start" }]] });
    const b = board();
    wake(b, "first task");
    // Claude Code has started and taken its run from the scenario, and has said nothing.
    await until(() => existsSync(`${scenario}.w1.n`), "Claude Code at its start");
    expect(trace(b).some((e) => e.type === "context" && e.kind === "claude_session")).toBe(false);
    restart();
    expect(hub.loadAll()).toMatchObject({ boards: 1, interrupted: 1 });
    hub.startAll();
    const now = hub.get(b.id);
    await until(() => settles(now).length === 2, "the run that picks it up");
    expect(settles(now)).toEqual(["interrupted", "done"]);
    const two = runs()[1]!;
    expectEverythingAgain(now, two);
    expect(two.input).toContain("first task"); // the posts of the run that was cut off, given again
  });
});

describe("K. a session Claude Code compacted", () => {
  const compaction = { compact: { trigger: "auto", pre_tokens: 167_000 } };
  /** The session run 1 started, as the trace names it. */
  const sessionOf = (b: BoardRuntime): string | undefined => trace(b).flatMap((e) => (e.type === "context" && e.kind === "claude_session" ? [e.text] : []))[0];

  it("is given [you] and every section at the next run, which resumes it, and only what changed at the run after", async () => {
    await script({ w1: [[{ text: "working" }, compaction, { text: "one" }], [{ text: "two" }], [{ text: "three" }]] });
    const b = board();
    for (const [n, task] of ["first task", "second task", "third task"].entries()) {
      wake(b, task);
      await until(() => settles(b).length === n + 1, `run ${n + 1}`);
    }
    expect(settles(b)).toEqual(["done", "done", "done"]);
    const [one, two, three] = runs();
    expect(heads(one!.input)).toEqual(EVERY);
    // The next run resumes the same session and tells it everything again, once.
    expect(resumedSession(two!)).toBe(sessionOf(b));
    expect(heads(two!.input)).toEqual(EVERY);
    expect(two!.input).toContain("second task");
    expect(resumedSession(three!)).toBe(sessionOf(b));
    expect(heads(three!.input)).toEqual([]);
    expect(three!.input).toContain("third task");
    // The trace: the compaction in run 1, after the message before it; run 2's own rows of what it gave.
    const row = ofRun(b, 1).find(isCompaction);
    expect(row).toEqual({ type: "claude_compacted", run: 1, trigger: "auto", tokens_before: 167_000 });
    expect(ofRun(b, 1).map((e) => e.type).slice(-4)).toEqual(["assistant_message", "claude_compacted", "assistant_message", "run_settled"]);
    expect(rowsOf(b, 2)).toEqual(["environment", "instructions", "skills", "memory", "threads", "roster", "wake"]);
    expect(rowsOf(b, 3)).toEqual(["wake"]);
    expect(renderTraceEvent({ event: row })).toBe("  == Claude Code compacted its session (auto, ~167000 tokens before); the next run is given everything again");
  });

  it("the same when the daemon is killed between the frame and the next run", async () => {
    await script({ w1: [[{ text: "working" }, compaction, { sleep: 60_000 }, { text: "never said" }], [{ text: "two" }], [{ text: "three" }]] });
    const b = board();
    wake(b, "first task");
    await until(() => trace(b).some(isCompaction), "the compaction");
    restart();
    expect(hub.loadAll()).toMatchObject({ boards: 1, interrupted: 1 });
    hub.startAll();
    const now = hub.get(b.id);
    await until(() => settles(now).length === 2, "the run that picks it up");
    wake(now, "third task");
    await until(() => settles(now).length === 3, "the run after it");
    expect(settles(now)).toEqual(["interrupted", "done", "done"]);
    const [, two, three] = runs();
    expect(resumedSession(two!)).toBe(sessionOf(now));
    expect(heads(two!.input)).toEqual(EVERY);
    expect(two!.input).toContain("first task"); // the posts of the run that was cut off, given again
    expect(resumedSession(three!)).toBe(sessionOf(now));
    expect(heads(three!.input)).toEqual([]);
  });
});

describe("M. the wake_sections record of a run that gives everything again", () => {
  /** Test H's rule for run `n`: the record lists the threads and the roster, and its sizes add up to the rows its start gave. */
  function expectSectionsAddUp(b: BoardRuntime, n: number): void {
    const events = ofRun(b, n);
    const start = events.find((e) => e.type === "wake_sections" && e.at === "start");
    if (start?.type !== "wake_sections") throw new Error(`run ${n} has no start record`);
    expect(start.sections.slice(0, 2).map((x) => x.name)).toEqual(["threads", "roster"]);
    // What the start gave: the run's context rows before the record, but the project's own.
    const given = events.slice(0, events.indexOf(start)).flatMap((e) => (e.type === "context" && !(STANDING_KINDS as readonly string[]).includes(e.kind) ? [e.text] : []));
    expect(start.bytes).toBe(given.reduce((sum, t) => sum + Buffer.byteLength(t), 0));
    expect(start.sections.reduce((sum, x) => sum + x.bytes, 0)).toBe(start.bytes);
  }

  it("lists the threads and the roster, and its sizes add up to what the run was given: J's new session and K's compacted one", async () => {
    await script({ w1: [[{ text: "working" }, { compact: { trigger: "auto", pre_tokens: 167_000 } }, { text: "two" }], [{ text: "three" }]] });
    const b = board();
    claudeConfig.command = join(root, "no-such-claude");
    wake(b, "first task");
    await until(() => settles(b).length === 1, "the run that cannot start Claude Code");
    claudeConfig.command = FAKE;
    for (const [n, task] of ["second task", "third task"].entries()) {
      wake(b, task);
      await until(() => settles(b).length === n + 2, `run ${n + 2}`);
    }
    // Run 2 starts a new session after a run that started none; Claude Code compacts it, and run 3 resumes it.
    expect(resumedSession(runs()[0]!)).toBeNull();
    expect(resumedSession(runs()[1]!)).not.toBeNull();
    expectSectionsAddUp(b, 2);
    expectSectionsAddUp(b, 3);
  });
});

describe("L. a lost session", () => {
  /** A failure for each of the seven ways a resumed run says its session is gone (the last one has two). */
  const LOST: [string, unknown][] = [
    ["no conversation found", { error: "No conversation found with session ID: s-1" }],
    ["session not found", { error: "Session not found: s-1" }],
    ["invalid session", { error: "Error: Invalid session ID" }],
    ["could not find session", { error: "Could not find session s-1" }],
    ["unknown session", { error: "Unknown session: s-1" }],
    ["session, expired", { error: "This session has expired" }],
    ["resume, not found", { error: "Cannot resume s-1: not found" }],
    ["resume, invalid", { error: "--resume: the id is invalid" }],
    // Said on stderr: by a run with no result, and by an error result with no text of its own.
    ["stderr, no result", { exit: 1, stderr: "Error: Unknown session s-1" }],
    ["stderr, an error result without text", { error: "", stderr: "Session expired" }],
  ];
  const systemPosts = (b: BoardRuntime): string[] => b.posts({}).filter((p) => p.author === "system").map((p) => p.body);

  /** Run 1 starts the session; run 2 resumes it and gets `second`, then whatever Claude Code does next. */
  async function twoRuns(second: unknown[], next: unknown[] = [{ text: "never run" }]): Promise<BoardRuntime> {
    await script({ w1: [[{ text: "one" }], second, next] });
    const b = board();
    wake(b, "first task");
    await until(() => settles(b).length === 1, "run 1");
    wake(b, "second task");
    await until(() => settles(b).length === 2, "run 2");
    return b;
  }

  it.each(LOST)("said as %s in a resumed run's failure, starts a new session in that run, given [you], every section and the posts; the run settles once, as done, and no [health] post is written", async (_, failure) => {
    const b = await twoRuns([failure], [{ text: "fresh start" }]);
    const [, lost, fresh] = runs();
    expect(resumedSession(lost!)).not.toBeNull();
    expect(settles(b)).toEqual(["done", "done"]);
    expect(runs()).toHaveLength(3);
    expect(resumedSession(fresh!)).toBeNull();
    expect(heads(fresh!.input)).toEqual(EVERY);
    expect(fresh!.input).toContain("second task");
    expect(systemPosts(b)).toEqual([]);
    // The trace: the start's rows, then what the new session was given again as rows of this run, then its session.
    expect(rowsOf(b, 2)).toEqual(["wake", "environment", "instructions", "skills", "memory", "threads", "roster", "claude_session"]);
    expect(ofRun(b, 2).filter((e) => e.type === "run_settled")).toHaveLength(1);
  });

  it("is not read in a run that ended well: a resumed run whose final text has such a phrase is not run again", async () => {
    const b = await twoRuns([{ text: "The log says: No conversation found with session ID: s-9, an invalid session that expired." }]);
    expect(settles(b)).toEqual(["done", "done"]);
    expect(runs()).toHaveLength(2);
    expect(resumedSession(runs()[1]!)).not.toBeNull();
  });

  it.each([
    ["a rate limit", "rate limit exceeded", /^\[health\] @w1 run 2 stopped at a usage limit: claude: rate limit exceeded/],
    ["another error", "Credit balance is too low", /^\[health\] @w1 run 2 failed: claude: Credit balance is too low$/],
  ])("is not read into another error: a resumed run that fails with %s settles as an error, as before, in its own session", async (_, said, notice) => {
    const b = await twoRuns([{ error: said }]);
    expect(settles(b)).toEqual(["done", `error: claude: ${said}`]);
    expect(runs()).toHaveLength(2);
    expect(systemPosts(b)).toEqual([expect.stringMatching(notice)]);
  });
});
