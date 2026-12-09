/**
 * Stream input: while a Claude Code member works, a human's post that wakes it and the end of a job
 * it is owed are written into its running session as user frames and read there, and cost no run.
 * A post by an agent waits for the settle. A run ends only when every frame written to it was read;
 * what was not read wakes the member again, once.
 *
 * The fake `claude` (test/helpers/fake-claude.mjs) reads its stdin as Claude Code does: a frame
 * written during a turn joins the turn at its next tool boundary, one written after the turn's last
 * tool call is read in a turn of its own after the turn's result, and with --replay-user-messages
 * it prints back each frame it reads. It logs to FAKE_CLAUDE_FRAMES when a frame arrives, when it
 * is read, each result it prints, and when its stdin is closed.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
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
import { HUMAN, type BoardEvent, type TraceEvent } from "../../proto/board.js";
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
let framesLog: string;
let claudeConfig: ClaudeDriverConfig;
/** What the daemon logged (daemon.log), in order. */
let logged: string[];
const hubs: BoardHub[] = [];
/** The boards of a daemon the test killed: their runs are stopped at the end, as a real kill would have. */
const killed: BoardRuntime[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function openHub(): BoardHub {
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: (line) => logged.push(line),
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

async function script(s: Record<string, unknown>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

interface FakeRun {
  args: string[];
  input: string;
  pid: number;
  /** What its stdin was, as /proc showed it: `socket:[inode]`, one end of a socket pair. */
  stdin: string | null;
}
/** Each run of `member` the fake saw: its arguments, its first message, its pid and its stdin. */
function runs(member = "w1"): FakeRun[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as FakeRun & { member: string })
    .filter((r) => r.member === member);
}

interface FrameLine {
  pid: number;
  at: number;
  frame?: string;
  replayed?: string;
  result?: string;
  stdinClosed?: boolean;
}
/**
 * What the fake logged of its frames, its results and its stdin, in order; of one process when `pid` is given.
 * Only whole lines: the fake may have made the file, or begun a line, and not yet written it all.
 */
function frames(pid?: number): FrameLine[] {
  if (!existsSync(framesLog)) return [];
  const all = readFileSync(framesLog, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as FrameLine);
  return pid === undefined ? all : all.filter((f) => f.pid === pid);
}
const kindOf = (f: FrameLine): string => (f.frame !== undefined ? "frame" : f.replayed !== undefined ? "replayed" : f.result !== undefined ? "result" : "stdinClosed");
/**
 * What one process of the fake logged, in order, without the close of its stdin. That close comes
 * after its last result, when it comes at all (a process ended at once may not get to log it): stdin
 * closed before then would mean a result was taken as final while a frame was still to be read.
 */
function linesOf(pid: number): string[] {
  const kinds = frames(pid).map(kindOf);
  const closed = kinds.indexOf("stdinClosed");
  if (closed >= 0) expect(closed, "stdin closed before the last result").toBeGreaterThan(kinds.lastIndexOf("result"));
  return kinds.filter((k) => k !== "stdinClosed");
}

/** How many times `needle` is in `text`. */
const times = (text: string, needle: string): number => text.split(needle).length - 1;
/** How many times `needle` reached the model: in the first message of each run, and in each frame a session read. */
const given = (needle: string): number =>
  runs().reduce((n, r) => n + times(r.input, needle), 0) + frames().reduce((n, f) => n + times(f.replayed ?? "", needle), 0);
/** How many frames holding `needle` were written to a session. */
const written = (needle: string): number => frames().filter((f) => f.frame?.includes(needle) === true).length;

const trace = (b: BoardRuntime, handle = "w1"): TraceEvent[] => store.traceEnvelopes(b.id, handle).map((t) => t.event);
const settles = (b: BoardRuntime, handle = "w1"): string[] =>
  trace(b, handle).flatMap((e) => (e.type === "run_settled" ? [`${e.reason}${e.error ? `: ${e.error}` : ""}`] : []));
const started = (b: BoardRuntime, handle = "w1"): number => trace(b, handle).filter((e) => e.type === "run_started").length;
/** The trace events of run `n`, from its start to the next run's start. */
function ofRun(b: BoardRuntime, n: number, handle = "w1"): TraceEvent[] {
  const all = trace(b, handle);
  const at = all.findIndex((e) => e.type === "run_started" && e.run === n);
  const next = all.findIndex((e, i) => i > at && e.type === "run_started");
  return all.slice(at, next < 0 ? undefined : next);
}
/** The `inbox` rows of run `n` (compared by name, so this file also runs against older sources). */
const inboxOf = (b: BoardRuntime, n: number): { from_board_seq: number; to_board_seq: number; text: string }[] =>
  ofRun(b, n).flatMap((e) => (e.type === "inbox" ? [e] : []));
const settledOf = (b: BoardRuntime, n: number): TraceEvent | undefined => ofRun(b, n).find((e) => e.type === "run_settled");
const startOf = (b: BoardRuntime, n: number): TraceEvent | undefined => ofRun(b, n).find((e) => e.type === "run_started");
const cursorOf = (b: BoardRuntime, n: number): number | null | undefined => {
  const e = settledOf(b, n);
  return e?.type === "run_settled" ? e.cursor : undefined;
};
const boardEvents = (b: BoardRuntime, type: BoardEvent["type"]): { seq: number; event: BoardEvent }[] => store.boardEnvelopes(b.id).filter((e) => e.event.type === type);
/** What the member said in run `n`, message by message. */
const saidIn = (b: BoardRuntime, n: number): string[] =>
  ofRun(b, n).flatMap((e) => (e.type === "assistant_message" ? [e.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("")] : []));

/** A board the human started, with one Claude Code worker, w1. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
  return b;
}
const wake = (b: BoardRuntime, body: string): { seq: number } => b.post({ author: "human", thread: "general", body, wake: ["w1"] });
/** A command that waits until `file` exists. */
const gated = (file: string): string => `while [ ! -e '${file}' ]; do sleep 0.05; done; echo gate-open`;
/** True while process `pid` exists, a zombie included. */
const alive = (pid: number): boolean => existsSync(`/proc/${pid}`);
/** Every file, pipe and socket this process holds open, as /proc names them. */
function openFds(): string[] {
  const out: string[] = [];
  for (const fd of readdirSync("/proc/self/fd")) {
    try {
      out.push(readlinkSync(`/proc/self/fd/${fd}`));
    } catch {
      // closed meanwhile
    }
  }
  return out;
}
/**
 * The daemon's end of a session's stdin, which is one end of a socket pair: the socket whose peer is
 * the session's stdin, as `ss` shows it. Read while the session runs.
 */
function daemonEnd(stdin: string | null): string | null {
  const inode = /^socket:\[(\d+)\]$/.exec(stdin ?? "")?.[1];
  if (inode === undefined) throw new Error(`the session's stdin is not a socket: ${String(stdin)}`);
  // u_str ESTAB 0 0 * <local inode> * <peer inode>
  for (const line of execFileSync("ss", ["-xan"], { encoding: "utf8" }).split("\n")) {
    const f = line.trim().split(/\s+/);
    if (f[0] === "u_str" && f[7] === inode) return `socket:[${f[5]}]`;
  }
  return null; // nobody holds its other end
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-stream-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  log = join(root, "claude-log.ndjson");
  framesLog = join(root, "claude-frames.ndjson");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  process.env["FAKE_CLAUDE_LOG"] = log;
  process.env["FAKE_CLAUDE_FRAMES"] = framesLog;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  logged = [];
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
  delete process.env["FAKE_CLAUDE_FRAMES"];
  await rm(root, { recursive: true, force: true });
});

describe("a Claude Code member at work is told at once of what is for it at once", () => {
  it("A. a human's post that wakes it while it is in a tool call is read in that run: one run_started, the post in a frame the session read, an inbox row for it, the cursor past it at the settle, and no second run", async () => {
    const gate = join(root, "gate-a");
    await script({ w1: [[{ bash: gated(gate) }, { text: "read the update" }]] });
    const b = board();
    wake(b, "first task");
    await until(() => boardEvents(b, "job_spawned").length === 1, "the member's command to start");
    const post = b.post({ author: "human", thread: "general", body: "UPDATE-A: use port 8080", wake: ["w1"] });
    await until(() => written("UPDATE-A") === 1, "the frame to reach the session");
    await writeFile(gate, "");
    await until(() => settles(b).length === 1, "the run to settle");

    expect(settles(b)).toEqual(["done"]);
    const [one] = runs();
    // Written while the command ran, and read at its end, inside the running turn.
    expect(linesOf(one!.pid)).toEqual(["frame", "replayed", "result"]);
    expect(frames(one!.pid).find((f) => f.replayed !== undefined)!.replayed).toContain("UPDATE-A: use port 8080");
    expect(logged.some((l) => /@w1 run 1: frame 1 \(seq \d+ to \d+\) read in the running turn/.test(l))).toBe(true);
    // The trace records it as given in this run, from where the run's wake ended to the post.
    const start = startOf(b, 1);
    const rows = inboxOf(b, 1);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ from_board_seq: start?.type === "run_started" ? start.to_board_seq : -1, to_board_seq: post.seq });
    expect(rows[0]!.text).toContain("UPDATE-A: use port 8080");
    expect(ofRun(b, 1).filter((e) => e.type === "wake_sections").map((e) => (e.type === "wake_sections" ? e.at : ""))).toEqual(["start", "inbox"]);
    expect(cursorOf(b, 1)).toBe(post.seq);
    expect(given("UPDATE-A")).toBe(1);
    await sleep(300);
    expect(started(b)).toBe(1);
    expect(runs()).toHaveLength(1);
  });

  it("B. the end of a job it is owed reaches it in that run, as a message of its own with its last lines, and starts no run", async () => {
    await script({
      w1: [[{ bash: { command: "sleep 0.3; echo B-LAST-LINE", run_in_background: true } }, { untilFrame: true }, { bash: "true" }, { text: "saw the job end" }]],
    });
    const b = board();
    wake(b, "start a job");
    await until(() => settles(b).length >= 1 && boardEvents(b, "job_ended").some((e) => e.event.type === "job_ended" && e.event.job === 1), "the run to settle and the job to end");

    const rows = inboxOf(b, 1);
    expect(rows).toHaveLength(1);
    expect(settles(b)).toEqual(["done"]);
    const ended = boardEvents(b, "job_ended").find((e) => e.event.type === "job_ended" && e.event.job === 1)!;
    expect(ended.event).toMatchObject({ owner: "w1", owed: ["w1"] });
    // A message of its own: the frame is the job's end and nothing else.
    expect(rows[0]!.to_board_seq).toBe(ended.seq);
    expect(rows[0]!.text).toContain("B-LAST-LINE");
    expect(rows[0]!.text).not.toContain("New posts arrived");
    const [one] = runs();
    expect(frames(one!.pid).filter((f) => f.replayed !== undefined).map((f) => f.replayed)).toEqual([rows[0]!.text]);
    expect(ofRun(b, 1).flatMap((e) => (e.type === "wake_sections" && e.at === "inbox" ? e.sections.map((s) => s.name) : []))).toEqual(["job j1"]);
    expect(one!.input).not.toContain("B-LAST-LINE");
    expect(cursorOf(b, 1)).toBeGreaterThanOrEqual(ended.seq);
    await sleep(300);
    expect(started(b)).toBe(1);
  });

  it("C. a post by an agent that wakes it is not written to it, a human's post before it is; the agent's post starts a run after the settle", async () => {
    const gate = join(root, "gate-c");
    await script({ w1: [[{ untilFrame: true }, { bash: "true" }, { bash: gated(gate) }, { text: "first run done" }], [{ text: "second run done" }]] });
    const b = board();
    b.addMember({ handle: "w2", permission: "worker", driver: "claude" });
    wake(b, "task C");
    await until(() => runs().length === 1, "the run");
    const human = b.post({ author: "human", thread: "general", body: "HUMAN-C: also check the logs", wake: ["w1"] });
    await until(() => frames().some((f) => f.replayed?.includes("HUMAN-C") === true), "the human's post to be read");
    await until(() => boardEvents(b, "job_spawned").length === 2, "the second command to start");
    const agent = b.post({ author: "w2", thread: "general", body: "AGENT-C: my part is done", wake: ["w1"] });
    await sleep(200); // a frame, were one written, would be read by now
    await writeFile(gate, "");
    await until(() => settles(b).length === 2, "the run the agent's post starts");

    expect(settles(b)).toEqual(["done", "done"]);
    const [one, two] = runs();
    expect(written("HUMAN-C")).toBe(1);
    expect(written("AGENT-C")).toBe(0);
    expect(frames(one!.pid).filter((f) => f.frame !== undefined)).toHaveLength(1);
    expect(inboxOf(b, 1).map((r) => r.to_board_seq)).toEqual([human.seq]);
    // Run 1 settles past the human's post and before the agent's.
    expect(cursorOf(b, 1)).toBe(human.seq);
    expect(agent.seq).toBeGreaterThan(human.seq);
    const second = startOf(b, 2);
    expect(second).toMatchObject({ trigger: { kind: "notified", seq: agent.seq, from: "w2" } });
    expect(times(two!.input, "AGENT-C")).toBe(1);
    expect(two!.input).not.toContain("HUMAN-C");
    expect(given("HUMAN-C")).toBe(1);
    expect(given("AGENT-C")).toBe(1);
    expect(logged.some((l) => l.includes("not written"))).toBe(false);
  });
});

describe("a run ends only when every frame written to it was read", () => {
  it("D. a frame folded into the running turn: its replay comes before the turn's one result, and that result ends the run", async () => {
    claudeConfig.frameHoldMs = 60_000; // a held result would keep the run far past this test's wait
    await script({ w1: [[{ untilFrame: true }, { bash: "true" }, { text: "D done" }]] });
    const b = board();
    wake(b, "task D");
    await until(() => runs().length === 1, "the run");
    const post = b.post({ author: "human", thread: "general", body: "FOLDED-D", wake: ["w1"] });
    await until(() => settles(b).length === 1, "the run to settle");

    expect(settles(b)).toEqual(["done"]);
    const [one] = runs();
    // One result, after the replay, and the run ended at it: well before the hold could have.
    expect(linesOf(one!.pid)).toEqual(["frame", "replayed", "result"]);
    expect(frames(one!.pid).find((f) => f.result !== undefined)!.result).toBe("D done");
    expect(cursorOf(b, 1)).toBe(post.seq);
    expect(inboxOf(b, 1)).toHaveLength(1);
    expect(given("FOLDED-D")).toBe(1);
  });

  it("E. a post written as the run ends is read in a turn of its own: the first result is held, the second ends the run, the post is given once and the cursor is past it", async () => {
    claudeConfig.frameHoldMs = 60_000;
    await script({ w1: [[{ onFrame: [{ text: "noted the late post" }] }, { text: "almost done" }, { untilFrame: true }]] });
    const b = board();
    wake(b, "task E");
    await until(() => runs().length === 1, "the run");
    const post = b.post({ author: "human", thread: "general", body: "LATE-E", wake: ["w1"] });
    await until(() => settles(b).length === 1, "the run to settle");

    expect(settles(b)).toEqual(["done"]);
    const [one] = runs();
    // Stdin stayed open past the first result, and the session read the frame and answered it.
    expect(linesOf(one!.pid)).toEqual(["frame", "result", "replayed", "result"]);
    expect(frames(one!.pid).filter((f) => f.result !== undefined).map((f) => f.result)).toEqual(["almost done", "noted the late post"]);
    expect(logged.some((l) => /@w1 run 1: frame 1 \(seq \d+ to \d+\) read in a turn of its own/.test(l))).toBe(true);
    expect(saidIn(b, 1).at(-1)).toBe("noted the late post");
    expect(inboxOf(b, 1).map((r) => r.to_board_seq)).toEqual([post.seq]);
    expect(cursorOf(b, 1)).toBe(post.seq);
    expect(given("LATE-E")).toBe(1);
    await sleep(300);
    expect(started(b)).toBe(1);
  });

  it("F. a post written as the run ends and never read: after the hold the run settles with the cursor before it, and the next run gives it, once", async () => {
    claudeConfig.frameHoldMs = 1000;
    await script({ w1: [[{ text: "almost done" }, { untilFrame: true }, { deaf: true }], [{ text: "got it" }]] });
    const b = board();
    wake(b, "task F");
    await until(() => runs().length === 1, "the run");
    const post = b.post({ author: "human", thread: "general", body: "UNREAD-F", wake: ["w1"] });
    await until(() => settles(b).length === 2, "the next run to settle");

    expect(settles(b)).toEqual(["done", "done"]);
    const [one, two] = runs();
    // Written to run 1's session, which never read it: one result, and no replay.
    const first = frames(one!.pid).filter((f) => !f.stdinClosed);
    expect(first.map(kindOf)).toEqual(["frame", "result"]);
    // Run 1 settled by its result once the hold was over, with the cursor before the post.
    const settledAt = store.traceEnvelopes(b.id, "w1").find((t) => t.event.type === "run_settled")!.at_ms;
    expect(settledAt - first[1]!.at).toBeGreaterThanOrEqual(950);
    expect(cursorOf(b, 1)).toBeLessThan(post.seq);
    expect(inboxOf(b, 1)).toEqual([]);
    expect(logged.some((l) => /@w1 run 1: frame 1 \(seq \d+ to \d+\) not read: it wakes the member again/.test(l))).toBe(true);
    // Run 2 gives it in its first message.
    expect(startOf(b, 2)).toMatchObject({ trigger: { kind: "notified", seq: post.seq, from: HUMAN } });
    expect(times(two!.input, "UNREAD-F")).toBe(1);
    expect(cursorOf(b, 2)).toBeGreaterThanOrEqual(post.seq);
    // Every first message and every frame read, of both runs: once. Written: once, to run 1.
    expect(given("UNREAD-F")).toBe(1);
    expect(written("UNREAD-F")).toBe(1);
  });

  it("G. a result that comes before the run's own message was read is not the run's: the run goes on to its own turn", async () => {
    // The turn Claude Code starts on its own (a background task of an earlier run ended) has a
    // result before the run's message is read, and a pause after it longer than the 500 ms grace a
    // result gets: without the hold, that result would end the run.
    await script({ w1: [[{ selfTurn: 1500 }, { text: "the real answer" }]] });
    const b = board();
    wake(b, "task G");
    await until(() => settles(b).length === 1, "the run to settle");

    expect(settles(b)).toEqual(["done"]);
    const [one] = runs();
    expect(frames(one!.pid).filter((f) => f.result !== undefined).map((f) => f.result)).toEqual(["", "the real answer"]);
    expect(saidIn(b, 1)).toContain("the real answer");
  });
});

describe("H. a daemon killed in a run after a frame was written: after the start the cursor has not moved, and the posts are given again, once", () => {
  it("killed after the session read the frame", async () => {
    await script({ w1: [[{ untilFrame: true }, { bash: "true" }, { sleep: 30_000 }], [{ text: "picked up again" }]] });
    const b = board();
    wake(b, "task H1");
    await until(() => runs().length === 1, "the run");
    const before = store.cursor(b.id, "w1");
    const post = b.post({ author: "human", thread: "general", body: "READ-H1", wake: ["w1"] });
    await until(() => inboxOf(b, 1).length === 1, "the frame to be read");

    restart();
    expect(store.cursor(b.id, "w1")).toBe(before);
    expect(hub.loadAll()).toMatchObject({ boards: 1, interrupted: 1 });
    hub.startAll();
    const now = hub.get(b.id);
    await until(() => settles(now).length === 2, "the run that picks it up");
    expect(settles(now)).toEqual(["interrupted", "done"]);
    const two = runs()[1]!;
    expect(times(two.input, "READ-H1")).toBe(1);
    expect(times(two.input, "task H1")).toBe(1);
    expect(frames(two.pid).filter((f) => f.frame !== undefined)).toEqual([]);
    expect(cursorOf(now, 2)).toBeGreaterThanOrEqual(post.seq);
  });

  it("killed before the session read the frame", async () => {
    await script({ w1: [[{ untilFrame: true }, { sleep: 30_000 }], [{ text: "picked up again" }]] });
    const b = board();
    wake(b, "task H2");
    await until(() => runs().length === 1, "the run");
    const before = store.cursor(b.id, "w1");
    const post = b.post({ author: "human", thread: "general", body: "UNREAD-H2", wake: ["w1"] });
    await until(() => written("UNREAD-H2") === 1, "the frame to reach the session");

    restart();
    expect(store.cursor(b.id, "w1")).toBe(before);
    expect(hub.loadAll()).toMatchObject({ boards: 1, interrupted: 1 });
    hub.startAll();
    const now = hub.get(b.id);
    await until(() => settles(now).length === 2, "the run that picks it up");
    expect(settles(now)).toEqual(["interrupted", "done"]);
    expect(inboxOf(now, 1)).toEqual([]);
    const two = runs()[1]!;
    expect(times(two.input, "UNREAD-H2")).toBe(1);
    expect(given("UNREAD-H2")).toBe(1);
    expect(cursorOf(now, 2)).toBeGreaterThanOrEqual(post.seq);
  });
});

describe("J. what a run leaves behind", () => {
  it("a stopped run leaves no process and no open stdin, and the frame it never read is given at its next run, once", async () => {
    await script({ w1: [[{ untilFrame: true }, { sleep: 30_000 }], [{ text: "after the restore" }]] });
    const b = board();
    wake(b, "task J1");
    await until(() => runs().length === 1, "the run");
    b.post({ author: "human", thread: "general", body: "STOPPED-J1", wake: ["w1"] });
    await until(() => written("STOPPED-J1") === 1, "the frame to reach the session");
    const [one] = runs();
    const end = daemonEnd(one!.stdin);
    expect(end, "the daemon's end of the session's stdin, while the session runs").not.toBeNull();
    expect(openFds()).toContain(end);
    await b.archive(HUMAN);

    expect(settles(b)).toEqual(["interrupted"]);
    expect(alive(one!.pid)).toBe(false);
    expect(openFds()).not.toContain(end);
    b.restore(HUMAN);
    await until(() => settles(b).length === 2, "the run after the restore");
    const two = runs()[1]!;
    expect(times(two.input, "STOPPED-J1")).toBe(1);
    expect(given("STOPPED-J1")).toBe(1);
  });

  it("a run whose session is gone is replaced by a new session: the lost one leaves no process and no open stdin, and the frame written to it is written to the new one and read there", async () => {
    // The lost session answers once a frame besides the run's message was written to it.
    const gate = join(root, "gate-j2");
    await script({ $gone: { frames: 2 }, w1: [[{ untilFrame: true }, { bash: gated(gate) }, { text: "read it in the new session" }]] });
    const b = board();
    store.appendTrace(b.id, "w1", { type: "context", kind: "claude_session", text: "gone-session" });
    wake(b, "task J2");
    await until(() => runs().length === 1, "the run that resumes the lost session");
    const lostEnd = daemonEnd(runs()[0]!.stdin);
    const post = b.post({ author: "human", thread: "general", body: "LOST-J2", wake: ["w1"] });
    await until(() => runs().length === 2 && boardEvents(b, "job_spawned").length === 1, "the new session's command");
    const freshEnd = daemonEnd(runs()[1]!.stdin);
    await writeFile(gate, "");
    await until(() => settles(b).length === 1, "the run to settle");

    expect(settles(b)).toEqual(["done"]);
    const [lost, fresh] = runs();
    expect(lost!.args).toContain("gone-session");
    expect(fresh!.args).not.toContain("--resume");
    // The lost session was written the frame and never read it; the new one read it.
    expect(frames(lost!.pid).filter((f) => f.frame?.includes("LOST-J2") === true)).toHaveLength(1);
    expect(frames(lost!.pid).filter((f) => f.replayed !== undefined)).toEqual([]);
    expect(frames(fresh!.pid).filter((f) => f.replayed?.includes("LOST-J2") === true)).toHaveLength(1);
    expect(logged.some((l) => /@w1 run 1: frame 1 \(seq \d+ to \d+\) not read: it is written to the new session/.test(l))).toBe(true);
    expect(given("LOST-J2")).toBe(1);
    expect(inboxOf(b, 1).map((r) => r.to_board_seq)).toEqual([post.seq]);
    expect(cursorOf(b, 1)).toBe(post.seq);
    // Both sessions had stdin open while they ran, and neither leaves a process or its end of it.
    expect([lostEnd, freshEnd].map((e) => e !== null)).toEqual([true, true]);
    expect(alive(lost!.pid)).toBe(false);
    expect(alive(fresh!.pid)).toBe(false);
    expect(openFds()).not.toContain(lostEnd);
    expect(openFds()).not.toContain(freshEnd);
    await sleep(300);
    expect(started(b)).toBe(1);
  });
});

describe("the test's own reader of the fake's runs", () => {
  it("reads whole lines only: a line the fake has not finished writing, or a blank one, is not a run yet", async () => {
    const run = JSON.stringify({ member: "w1", args: ["-p"], input: "go" });
    await writeFile(log, `${run}\n\n${run.slice(0, 20)}`);
    expect(runs("w1")).toHaveLength(1);
    await writeFile(log, `${run}\n\n${run}\n`);
    expect(runs("w1")).toHaveLength(2);
  });
});
