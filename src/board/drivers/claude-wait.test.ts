/**
 * A member that waits for others: `board_pass` with `await`, as Claude Code members call it. The
 * fake `claude` (test/helpers/fake-claude.mjs) calls a board tool the way the member plugin does,
 * from the plugin written for the member, through the member socket with the run's token.
 *
 * A worker that must not stop yet waits in a command for a file the test writes (`gate`): the test
 * says when it goes on, and nothing depends on how long a step takes. The hub starts a wake by agent
 * posts at once (`NO_WAKE_DELAY`); the delay has tests of its own.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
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
import type { BoardEvent, WaitEndedEvent } from "../../proto/board.js";
import type { BoardRuntime } from "../board.js";
import { BoardHub } from "../hub.js";
import { memberPrompt } from "../member.js";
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
    await sleep(10);
  }
}
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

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

async function script(s: Record<string, unknown[][]>): Promise<void> {
  await writeFile(scenario, JSON.stringify(s));
}

/** What the fake wrote of each run of `member`: its arguments and its first message. */
function runs(member: string): { args: string[]; input: string }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .slice(0, -1) // what follows the last newline: nothing, or a line not finished yet
    .filter((l) => l.trim() !== "")
    .map((l) => JSON.parse(l) as { member: string; args: string[]; input: string })
    .filter((r) => r.member === member);
}

const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
/** The tool results of a member, in order, without the line the fake adds to each. */
const results = (b: BoardRuntime, handle: string): { text: string; isError: boolean }[] =>
  store
    .traceEnvelopes(b.id, handle)
    .flatMap((t) => (t.event.type === "tool_result" ? [{ text: t.event.content.map((c) => (c.type === "text" ? c.text : "")).join("").replace(/\n\[tools: [^\]]*\]$/, ""), isError: t.event.is_error }] : []));
const events = (b: BoardRuntime): BoardEvent[] => store.boardEnvelopes(b.id).map((e) => e.event);
const waitEnds = (b: BoardRuntime): WaitEndedEvent[] => events(b).filter((e): e is WaitEndedEvent => e.type === "wait_ended");
const waitsArmed = (b: BoardRuntime): BoardEvent[] => events(b).filter((e) => e.type === "wait_armed");
/** The seq of the post whose body starts with `start`. */
const postSeq = (b: BoardRuntime, start: string): number =>
  store.boardEnvelopes(b.id).find((e) => e.event.type === "posted" && e.event.body.startsWith(start))!.seq;
/** True once a command of `handle` has started as a job. */
const commandOf = (b: BoardRuntime, handle: string): boolean => events(b).some((e) => e.type === "job_spawned" && e.owner === handle);

/** The file a gated command waits for; writing it lets the command end. */
const gate = (name: string): string => join(root, `gate-${name}`);
const blocked = (name: string): unknown => ({ bash: `until [ -f '${gate(name)}' ]; do sleep 0.05; done; echo through` });
const open = (name: string): void => writeFileSync(gate(name), "");
const pass = (args: unknown): unknown => ({ tool: { name: "board_pass", arguments: args } });
const report = (body: string, wake = ["lead"]): unknown => ({ tool: { name: "board_post", arguments: { thread: "general", body, wake } } });

/** A Claude Code lead with Claude Code workers `handles`, owned by it; the human's post wakes the lead and them. */
function board(handles: string[], wake = ["lead", ...handles]): BoardRuntime {
  const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
  for (const h of handles) b.addMember({ handle: h, permission: "worker", owner: "lead", driver: "claude" });
  b.post({ author: "human", thread: "general", body: "go", wake });
  return b;
}

const MET = (who: string): string => `Every member you awaited has stopped: ${who}. Read their reports with board_read.`;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-wait-"));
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

describe("a lead waits for its workers with board_pass", () => {
  it("A. a lead waiting for w1 and w2 is not started by w1's post, gets one run once both have stopped, and that run is given both posts and the note that the wait was met", async () => {
    await script({
      lead: [[pass({ await: { members: ["w1", "w2"] } }), { text: "waiting for both" }], [{ text: "both reported" }]],
      w1: [[report("W1 REPORT: parser fixed"), { text: "reported" }]],
      w2: [[blocked("w2"), report("W2 REPORT: tests added"), { text: "reported" }]],
    });
    const b = board(["w1", "w2"]);
    await until(() => settles(b, "lead").length === 1 && settles(b, "w1").length === 1 && commandOf(b, "w2"), "the pass, w1's report and w2 at work");
    expect(results(b, "lead")[0]).toEqual({ text: expect.stringMatching(/^waiting for @w1, @w2 to stop\. End your run now/), isError: false });
    expect(waitsArmed(b)).toEqual([expect.objectContaining({ member: "lead", members: ["w1", "w2"], timeout_ms: null })]);
    // w1's post waits in the log, past the lead's cursor, and starts nothing while w2 works.
    const w1Post = postSeq(b, "W1 REPORT");
    await sleep(300);
    expect(store.cursor(b.id, "lead")).toBeLessThan(w1Post);
    expect(settles(b, "lead")).toEqual(["done"]);
    expect(waitEnds(b)).toEqual([]);

    open("w2");
    await until(() => settles(b, "lead").length === 2, "the lead's wake");
    expect(waitEnds(b)).toEqual([expect.objectContaining({ member: "lead", why: "met", members: ["w1", "w2"], working: [] })]);
    const input = runs("lead")[1]!.input;
    expect(input).toContain(MET("@w1, @w2"));
    expect(input).toContain("W1 REPORT: parser fixed");
    expect(input).toContain("W2 REPORT: tests added");
    expect(input.indexOf(MET("@w1, @w2"))).toBeLessThan(input.indexOf("W1 REPORT"));
    // It fires once.
    await sleep(300);
    expect(settles(b, "lead")).toEqual(["done", "done"]);
    expect(waitEnds(b)).toHaveLength(1);
  });

  it("B. a wait whose members do not all stop ends once at its limit, names who still works, and that run is given what was held", async () => {
    await script({
      lead: [[blocked("lead"), pass({ await: { members: ["w1", "w2"], timeout: 1000 } }), { text: "waiting" }], [{ text: "w2 is slow" }]],
      w1: [[report("W1 REPORT: done"), { text: "reported" }]],
      w2: [[blocked("w2"), { text: "never reported" }]],
    });
    const b = board(["w1", "w2"]);
    // The lead passes once w1 has reported and stopped, while w2 still works.
    await until(() => settles(b, "w1").length === 1 && commandOf(b, "w2"), "w1's report and w2 at work");
    open("lead");
    await until(() => settles(b, "lead").length === 2, "the wake at the limit");
    expect(waitEnds(b)).toEqual([expect.objectContaining({ member: "lead", why: "timed_out", members: ["w1", "w2"], working: ["w2"] })]);
    const armed = store.boardEnvelopes(b.id).find((e) => e.event.type === "wait_armed")!;
    const ended = store.boardEnvelopes(b.id).find((e) => e.event.type === "wait_ended")!;
    expect(ended.at_ms - armed.at_ms).toBeGreaterThanOrEqual(1000);
    const input = runs("lead")[1]!.input;
    expect(input).toContain("Your wait on @w1, @w2 timed out; still working: @w2. Read the board with board_read, then wait again with board_pass (`await`) or go on.");
    expect(input).toContain("W1 REPORT: done");
    // w2 stops later: the wait is over, so that starts nothing.
    open("w2");
    await until(() => settles(b, "w2").length === 1, "w2's run");
    await sleep(300);
    expect(settles(b, "lead")).toHaveLength(2);
    expect(waitEnds(b)).toHaveLength(1);
  });
});

describe("C. what ends a wait at once", () => {
  /** The lead waits for w1, which stops later without a post; `then` is what wakes the lead meanwhile. */
  async function waiting(lead: unknown[], others: Record<string, unknown[][]> = {}): Promise<BoardRuntime> {
    await script({ lead: [lead, [{ text: "woken" }]], w1: [[blocked("w1"), { text: "stopped" }]], ...others });
    const b = board(["w1", ...Object.keys(others)]);
    await until(() => settles(b, "lead").length === 1 && commandOf(b, "w1"), "the pass and w1 at work");
    expect(waitsArmed(b)).toHaveLength(1);
    return b;
  }
  /** The wait ended `woken` before the run it started, and w1's stop afterwards starts nothing more. */
  async function endedOnce(b: BoardRuntime, cause: number): Promise<void> {
    await until(() => settles(b, "lead").length === 2, "the lead's run");
    expect(waitEnds(b)).toEqual([expect.objectContaining({ member: "lead", why: "woken", members: ["w1"] })]);
    const ended = store.boardEnvelopes(b.id).find((e) => e.event.type === "wait_ended")!.seq;
    expect(ended).toBeGreaterThan(cause);
    const started = store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_started")[1]!.event;
    expect(started).toMatchObject({ trigger: { seq: cause } });
    expect(runs("lead")[1]!.input).not.toMatch(/you awaited|Your wait on/);
    open("w1");
    await until(() => settles(b, "w1").length === 1, "w1's stop");
    await sleep(300);
    expect(settles(b, "lead")).toHaveLength(2);
    expect(waitEnds(b)).toHaveLength(1);
  }

  it("a human post that wakes the waiter starts its run at once and ends the wait", async () => {
    const b = await waiting([pass({ await: { members: ["w1"] } }), { text: "waiting" }]);
    const q = b.post({ author: "human", thread: "main", body: "QUESTION: how far along?", wake: ["lead"] }).seq;
    await endedOnce(b, q);
    expect(runs("lead")[1]!.input).toContain("QUESTION: how far along?");
  });

  it("a job's end owed to the waiter starts its run at once and ends the wait", async () => {
    const b = await waiting([
      { bash: { command: `until [ -f '${gate("job")}' ]; do sleep 0.05; done; echo finished`, run_in_background: true } },
      pass({ await: { members: ["w1"] } }),
      { text: "waiting" },
    ]);
    open("job");
    await until(() => events(b).some((e) => e.type === "job_ended" && e.owner === "lead"), "the end of the lead's job");
    const end = store.boardEnvelopes(b.id).find((e) => e.event.type === "job_ended" && e.event.owner === "lead")!;
    expect(end.event).toMatchObject({ owed: ["lead"] });
    await endedOnce(b, end.seq);
    expect(runs("lead")[1]!.input).toMatch(/Job j\d+ has ended: `until/);
  });

  it("a waking post by a member it does not wait for starts its run at once and ends the wait", async () => {
    const b = await waiting([pass({ await: { members: ["w1"] } }), { text: "waiting" }], { w2: [[blocked("w2"), report("W2 NOTE: unrelated finding"), { text: "noted" }]] });
    await until(() => commandOf(b, "w2"), "w2 at work");
    open("w2");
    await until(() => events(b).some((e) => e.type === "posted" && e.author === "w2"), "w2's post");
    await endedOnce(b, postSeq(b, "W2 NOTE"));
    expect(runs("lead")[1]!.input).toContain("W2 NOTE: unrelated finding");
  });
});

describe("D. whom a member may wait for", () => {
  it("refuses a worker's wait on a member it does not own, on itself, on a retired member, on an unknown handle and on an empty list, each saying which and why; it takes one on a member it owns, and a lead's on anyone", async () => {
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    for (const [h, owner] of [["w1", "lead"], ["w2", "lead"], ["w3", "w1"], ["w4", "w1"]] as const) b.addMember({ handle: h, permission: "worker", owner, driver: "claude" });
    await b.retire("w4", "w1");
    await script({
      w1: [
        [
          pass({ await: { members: ["w2"] } }),
          pass({ await: { members: ["w1"] } }),
          pass({ await: { members: ["@w4"] } }),
          pass({ await: { members: ["nobody"] } }),
          pass({ await: { members: [] } }),
          pass({ await: { members: ["w3"], timeout: 60_000 } }),
          { text: "done" },
        ],
      ],
      lead: [[pass({ await: { members: ["w2", "w3"] } }), { text: "waiting" }]],
    });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => settles(b, "w1").length >= 1, "w1's run");
    const hint = "you can wait for @w3";
    expect(results(b, "w1")).toEqual([
      { text: `EPERM: cannot await @w2: a worker waits only for members it started (its workers and theirs), and @w2 is not one; ${hint}`, isError: true },
      { text: `EINVALID: cannot await @w1: that is you; ${hint}`, isError: true },
      { text: `EINVALID: cannot await @w4: it is retired; ${hint}`, isError: true },
      { text: `EINVALID: cannot await @nobody: there is no such member on this board; ${hint}`, isError: true },
      { text: "EINVALID: `await` needs at least one member", isError: true },
      { text: expect.stringMatching(/^waiting for @w3 to stop \(at most 60000 ms\)\. End your run now/), isError: false },
    ]);
    // Only the one it may have was armed.
    expect(waitsArmed(b)).toEqual([expect.objectContaining({ member: "w1", members: ["w3"], timeout_ms: 60_000 })]);

    // The lead waits for anyone: its own worker, and a worker of a worker.
    b.post({ author: "human", thread: "main", body: "go", wake: ["lead"] });
    await until(() => settles(b, "lead").length >= 1, "the lead's run");
    expect(results(b, "lead")[0]).toEqual({ text: expect.stringMatching(/^waiting for @w2, @w3 to stop\./), isError: false });
    expect(waitsArmed(b)).toEqual([expect.objectContaining({ member: "w1" }), expect.objectContaining({ member: "lead", members: ["w2", "w3"] })]);
  });
});

describe("E. a wait survives a daemon killed while it is armed (AGENTS.md rule 3)", () => {
  /** The daemon is gone: its boards act no more, and its runs never settle. A new one starts on the same database. */
  function restart(): void {
    const old = hub;
    killed.push(...old.list().map((info) => old.get(info.id)));
    old.closeAll();
    hub = openHub();
  }

  it("after the start the wait still holds, w1's post starts nothing, and the wait fires once when both have stopped", async () => {
    await script({
      lead: [[pass({ await: { members: ["w1", "w2"] } }), { text: "waiting" }], [{ text: "both reported" }]],
      w1: [[blocked("never"), { text: "never said" }], [report("W1 REPORT: done"), { text: "reported" }]],
      w2: [[blocked("never"), { text: "never said" }], [blocked("w2"), report("W2 REPORT: done"), { text: "reported" }]],
    });
    const b = board(["w1", "w2"]);
    await until(() => settles(b, "lead").length === 1 && commandOf(b, "w1") && commandOf(b, "w2"), "the pass, and w1 and w2 at work");
    const cursor = store.cursor(b.id, "lead");

    restart();
    expect(hub.loadAll()).toEqual({ boards: 1, interrupted: 2, jobs: 2 });
    const now = hub.get(b.id);
    expect(now.fold.waits.get("lead")).toMatchObject({ members: ["w1", "w2"], deadline: null });
    hub.startAll();
    // w1 and w2 pick up their interrupted runs; w1 reports and stops, and that starts nothing.
    await until(() => settles(now, "w1").length === 2 && commandOf(now, "w2") && events(now).filter((e) => e.type === "job_spawned" && e.owner === "w2").length === 2, "w1's report and w2 at work again");
    await sleep(300);
    expect(settles(now, "lead")).toEqual(["done"]);
    expect(store.cursor(b.id, "lead")).toBe(cursor);
    expect(store.cursor(b.id, "lead")).toBeLessThan(postSeq(now, "W1 REPORT"));
    expect(waitEnds(now)).toEqual([]);

    open("w2");
    await until(() => settles(now, "lead").length === 2, "the lead's wake");
    expect(waitEnds(now)).toEqual([expect.objectContaining({ member: "lead", why: "met", members: ["w1", "w2"] })]);
    const input = runs("lead")[1]!.input;
    expect(input).toContain(MET("@w1, @w2"));
    expect(input).toContain("W1 REPORT: done");
    expect(input).toContain("W2 REPORT: done");
    await sleep(300);
    expect(settles(now, "lead")).toHaveLength(2);
    expect(waitEnds(now)).toHaveLength(1);
  });

  it("a wait whose limit passed while no daemon ran fires once at the start", async () => {
    await script({
      // Long enough for the run to settle before the daemon dies; the test then waits it out.
      lead: [[pass({ await: { members: ["w1"], timeout: 2500 } }), { text: "waiting" }], [{ text: "timed out" }]],
      w1: [[blocked("never"), { text: "never said" }], [{ text: "picked up" }]],
    });
    const b = board(["w1"]);
    await until(() => settles(b, "lead").length === 1 && commandOf(b, "w1"), "the pass, and w1 at work");
    restart();
    const armed = store.boardEnvelopes(b.id).find((e) => e.event.type === "wait_armed")!;
    await until(() => Date.now() > armed.at_ms + 2500, "the limit to pass while no daemon runs");
    expect(waitEnds(b)).toEqual([]);

    expect(hub.loadAll()).toEqual({ boards: 1, interrupted: 1, jobs: 1 });
    const now = hub.get(b.id);
    hub.startAll();
    await until(() => settles(now, "lead").length === 2 && settles(now, "w1").length === 2, "the wake at the start, and w1's run");
    expect(waitEnds(now)).toEqual([expect.objectContaining({ member: "lead", why: "timed_out", members: ["w1"], working: ["w1"] })]);
    expect(runs("lead")[1]!.input).toContain("Your wait on @w1 timed out; still working: @w1.");
    await sleep(300);
    expect(settles(now, "lead")).toHaveLength(2);
    expect(waitEnds(now)).toHaveLength(1);
  });
});

describe("F. a plain pass", () => {
  it("settles the wake without a post, moves the cursor as a settled run does, and clears an armed wait", async () => {
    await script({
      lead: [[pass({ await: { members: ["w1"] } }), pass({}), pass({}), { text: "nothing to say" }]],
      w1: [[blocked("w1"), { text: "stopped" }]],
    });
    const b = board(["w1"]);
    await until(() => settles(b, "lead").length === 1 && commandOf(b, "w1"), "the lead's run and w1 at work");
    expect(results(b, "lead")).toEqual([
      { text: expect.stringMatching(/^waiting for @w1 to stop\./), isError: false },
      { text: "passed: nothing was posted, and your wait on @w1 is over. End your run now with a short reply.", isError: false },
      { text: "passed: nothing was posted. End your run now with a short reply.", isError: false },
    ]);
    expect(waitEnds(b)).toEqual([expect.objectContaining({ member: "lead", why: "passed", members: ["w1"] })]);
    expect(events(b).filter((e) => e.type === "posted" && e.author === "lead")).toEqual([]);
    // The cursor moved to what the run was given, as for any settled run.
    const trace = store.traceEnvelopes(b.id, "lead").map((t) => t.event);
    const started = trace.find((e) => e.type === "run_started")!;
    const settled = trace.find((e) => e.type === "run_settled")!;
    expect(started.type === "run_started" && started.to_board_seq).toBe(store.cursor(b.id, "lead"));
    expect(settled).toMatchObject({ reason: "done", cursor: store.cursor(b.id, "lead") });
    // With no wait, w1's stop starts nothing.
    open("w1");
    await until(() => settles(b, "w1").length === 1, "w1's stop");
    await sleep(300);
    expect(settles(b, "lead")).toHaveLength(1);
  });
});

describe("the briefing", () => {
  it("says the await rule and the line against sleeping or polling once each, and not the line they replace", async () => {
    await script({ lead: [[{ text: "read" }]], w1: [[{ text: "read" }]] });
    const b = board(["w1"]);
    await until(() => settles(b, "lead").length === 1 && settles(b, "w1").length === 1, "both runs");
    const prompt = (h: string): string => {
      const args = runs(h)[0]!.args;
      return args[args.indexOf("--append-system-prompt") + 1]!;
    };
    const count = (text: string, part: string): number => text.split(part).length - 1;
    const lead = prompt("lead");
    expect(count(lead, "- `await` is for an owner or the lead: to sleep until workers stop, call board_pass with `await: { members: [...] }`; you wake once.")).toBe(1);
    expect(count(lead, "- Never sleep or poll: replies, finished jobs and the end of a wait wake you.")).toBe(1);
    const worker = prompt("w1");
    expect(count(worker, "- Never sleep or poll: replies and finished jobs wake you.")).toBe(1);
    for (const text of [lead, worker]) {
      expect(text).not.toContain("Never wait inside a run");
      expect(text).not.toContain("end your run; their reports wake you");
      // The Code Mode briefing lists the fields of `await` (and a worker's `retire`, from 8a).
      expect(text).toContain(`- board_pass {await?${text === worker ? ", retire?" : ""}}: Settle this wake without posting.`);
      expect(text).toMatch(/\n {6}members: Handles to wait for: [^\n]+\n {6}timeout\?: Wake anyway after this long, in ms\. Default: no limit\./);
      // job_wait says what it said.
      expect(text).toContain("Use it in place of sleep or a loop. You need not wait at all: a job's end is sent to you as a message, and one you were given here is not sent again.");
    }
    // A worker is told the rule only when it can start helpers of its own; the daemon driver's prompt says the same lines.
    const own = "- `await` is for an owner or the lead: to sleep until members you own (your workers and theirs) stop, call board_pass with `await: { members: [...] }`; you wake once.";
    expect(count(worker, own)).toBe(runs("w1")[0]!.args.join(" ").includes("member_spawn") ? 1 : 0);
    expect(count(memberPrompt(b.fold, "w1", true), own)).toBe(1);
    expect(count(memberPrompt(b.fold, "w1", false), own)).toBe(0);
    expect(count(memberPrompt(b.fold, "lead", true), "- Never sleep or poll:")).toBe(1);
    expect(count(memberPrompt(b.fold, "w1", true), "- Never sleep or poll:")).toBe(1);
  });
});
