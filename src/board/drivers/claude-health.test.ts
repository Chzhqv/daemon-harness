/**
 * Part 9b: the silent-member check, with Claude Code members. A member in a run that nothing has been
 * heard from for the window gets one `[health]` post that wakes only its owner, and again only after
 * it has been heard from and then silent for another window. One that waits on a job of its own, or
 * on a job it joined, is not silent. The hub runs the check on its tick.
 *
 * The fake `claude` (test/helpers/fake-claude.mjs) hangs in a command of its own (`own`, a process
 * of Claude Code's, not a job of the board) until the test writes the file it waits for (`gate`), so
 * the test says when a member is heard from again. The check is called with a `now` the test
 * chooses, from when the board last heard from the member, read from the log and the trace.
 */
import { existsSync, writeFileSync } from "node:fs";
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
import { GENERAL_THREAD, MAIN_THREAD, type BoardEvent } from "../../proto/board.js";
import type { BoardRuntime } from "../board.js";
import { BoardHub } from "../hub.js";
import { BoardStore } from "../store.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../../../test/helpers/fake-claude.mjs", import.meta.url));
/** The window a member may be silent in a run before its owner is told: 10 minutes. */
const WINDOW = 10 * 60_000;

let root: string;
let work: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;
let api: MemberApi;
let tokens: MemberTokens;
let scenario: string;
let claudeConfig: ClaudeDriverConfig;
const hubs: BoardHub[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A hub of Claude Code members on the fake; `options` are spread in, so this file typechecks against a hub without them. */
function openHub(options: object = {}): BoardHub {
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
    ...options,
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

/** The file a member's fake waits for; `ready` is made once it waits. */
const gate = (name: string): string => join(root, `gate-${name}`);
const ready = (name: string): string => join(root, `ready-${name}`);
const open = (name: string): void => writeFileSync(gate(name), "");
/** A step that hangs: a command of the fake's own that waits for the gate, printing nothing meanwhile. */
const gated = (name: string): unknown => ({ own: `touch '${ready(name)}'; until [ -f '${gate(name)}' ]; do sleep 0.02; done` });
/** A member's command that runs as a job of the board until its gate is opened. */
const gatedCommand = (name: string): string => `until [ -f '${gate(name)}' ]; do sleep 0.05; done; echo through`;
/** Silent for good: longer than any test. */
const SILENT = { sleep: 600_000 };

/** The board's silent-member check at `now`; code without it reports nobody. */
function reportSilent(b: BoardRuntime, now: number): string[] {
  const check = (b as unknown as { reportSilent?: (now: number) => string[] }).reportSilent;
  return check === undefined ? [] : check.call(b, now);
}

const events = (b: BoardRuntime): BoardEvent[] => store.boardEnvelopes(b.id).map((e) => e.event);
/** The member an event of the board's log is an act of, as the board counts what it hears. */
function actor(e: BoardEvent): string | null {
  if (e.type === "posted") return e.author;
  if (e.type === "member_added") return e.handle;
  if (e.type === "job_spawned" || e.type === "job_ended") return e.owner;
  if (e.type === "job_joined" || e.type === "job_delivered" || e.type === "wait_armed") return e.member;
  if (e.type === "job_stop") return e.by;
  return null;
}
/** When the board last heard from `handle`: its newest trace row, or the newest event of its own in the log. */
function heardAt(b: BoardRuntime, handle: string): number {
  const trace = store.traceEnvelopes(b.id, handle).at(-1)?.at_ms ?? 0;
  const own = store
    .boardEnvelopes(b.id)
    .filter((e) => actor(e.event) === handle)
    .at(-1)?.at_ms;
  return Math.max(trace, own ?? 0);
}
/** The `[health]` posts of the board, in order. */
function health(b: BoardRuntime): { seq: number; body: string; wake: string[]; thread: number }[] {
  return store.boardEnvelopes(b.id).flatMap((e) =>
    e.event.type === "posted" && e.event.author === "system" && e.event.body.startsWith("[health]") ? [{ seq: e.seq, body: e.event.body, wake: e.event.wake, thread: e.event.thread }] : [],
  );
}
const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
/** What started each run of `handle`: the seq of the event that woke it. */
const triggers = (b: BoardRuntime, handle: string): number[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_started" ? [t.event.trigger.seq] : []));
const results = (b: BoardRuntime, handle: string): number => store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "tool_result").length;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-health-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  tokens = new MemberTokens();
  hub = openHub();
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  for (const h of hubs.splice(0)) {
    await h.interruptAll();
    await h.jobs.close("system", "the test is over");
    h.closeAll();
  }
  await api.close();
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  await rm(root, { recursive: true, force: true });
});

describe("the silent-member check", () => {
  it("A1. a worker that hangs is reported to its lead once, at 10 minutes and not before, and again only after it is heard from and silent for another 10 minutes; only the lead is woken", async () => {
    await script({ w1: [[gated("w1"), SILENT]], lead: [[{ text: "noted" }], [{ text: "noted again" }]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => existsSync(ready("w1")), "w1 to hang");

    const t0 = heardAt(b, "w1");
    expect(reportSilent(b, t0 + WINDOW - 1)).toEqual([]);
    expect(health(b)).toEqual([]);
    expect(reportSilent(b, t0 + WINDOW)).toEqual(["w1"]);
    const [first] = health(b);
    expect(first).toEqual({ seq: expect.any(Number), body: "[health] @w1 has been working with no activity for 10m", wake: ["lead"], thread: GENERAL_THREAD });
    // The post wakes the lead, and only the lead.
    await until(() => settles(b, "lead").length === 1, "the lead's run");
    expect(triggers(b, "lead")).toEqual([first!.seq]);
    // Once: a later check finds it still silent, and says nothing more.
    expect(reportSilent(b, t0 + 5 * WINDOW)).toEqual([]);
    expect(health(b)).toHaveLength(1);

    // Heard from again (its command ends: its call and the result are in its trace), then silent.
    open("w1");
    await until(() => results(b, "w1") === 1, "w1's command to end");
    const t1 = heardAt(b, "w1");
    expect(t1).toBeGreaterThan(t0);
    expect(reportSilent(b, t1 + WINDOW - 1)).toEqual([]);
    expect(reportSilent(b, t1 + WINDOW)).toEqual(["w1"]);
    const second = health(b)[1]!;
    expect(second).toEqual({ seq: expect.any(Number), body: "[health] @w1 has been working with no activity for 10m", wake: ["lead"], thread: GENERAL_THREAD });
    await until(() => settles(b, "lead").length === 2, "the lead's second run");
    expect(triggers(b, "lead")).toEqual([first!.seq, second.seq]);
    // @w1 itself was never woken by either: it is still in its one run.
    expect(triggers(b, "w1")).toHaveLength(1);
    expect(settles(b, "w1")).toEqual([]);
    expect(health(b)).toHaveLength(2);
  });

  it("A2. a lead that hangs is reported to the human, in #main, once, at 10 minutes and not before", async () => {
    await script({ lead: [[gated("lead"), SILENT]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    b.post({ author: "human", thread: "main", body: "go", wake: ["lead"] });
    await until(() => existsSync(ready("lead")), "the lead to hang");

    const t0 = heardAt(b, "lead");
    expect(reportSilent(b, t0 + WINDOW - 1)).toEqual([]);
    expect(reportSilent(b, t0 + WINDOW)).toEqual(["lead"]);
    expect(health(b)).toEqual([{ seq: expect.any(Number), body: "[health] @lead has been working with no activity for 10m", wake: ["human"], thread: MAIN_THREAD }]);
    expect(reportSilent(b, t0 + 5 * WINDOW)).toEqual([]);

    open("lead");
    await until(() => results(b, "lead") === 1, "the lead's command to end");
    const t1 = heardAt(b, "lead");
    expect(reportSilent(b, t1 + WINDOW - 1)).toEqual([]);
    expect(reportSilent(b, t1 + WINDOW)).toEqual(["lead"]);
    expect(health(b).map((p) => p.wake)).toEqual([["human"], ["human"]]);
    // Nobody ran for it: the lead is still in its one run.
    expect(triggers(b, "lead")).toHaveLength(1);
  });

  it("B. a member waiting on a job of its own (in the foreground or the background) or on one it joined is not reported, however long it is silent; once the job has ended, it is reported after 10 minutes of silence", async () => {
    await script({
      w1: [[{ bash: gatedCommand("own") }, SILENT]],
      w2: [[{ bash: { command: gatedCommand("shared"), run_in_background: true } }, SILENT]],
      w3: [[{ bash: gatedCommand("shared") }, SILENT]],
    });
    const b = hub.create({ cwd: work, lead: false });
    for (const h of ["w1", "w2", "w3"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1", "w2"] });
    await until(() => ["w1", "w2"].every((h) => events(b).some((e) => e.type === "job_spawned" && e.owner === h)) && results(b, "w2") === 1, "w1's and w2's commands");
    // w3 runs the command w2 left in the background, and so joins it.
    b.post({ author: "human", thread: "general", body: "w3, go", wake: ["w3"] });
    await until(() => events(b).some((e) => e.type === "job_joined" && e.member === "w3"), "w3 to join w2's command");

    const quiet = ["w1", "w2", "w3"].map((h) => heardAt(b, h));
    expect(reportSilent(b, Math.max(...quiet) + 100 * WINDOW)).toEqual([]);
    expect(health(b)).toEqual([]);

    open("own");
    open("shared");
    await until(() => events(b).filter((e) => e.type === "job_ended").length === 2 && results(b, "w1") === 1 && results(b, "w3") === 1, "both commands to end");
    const after = ["w1", "w2", "w3"].map((h) => heardAt(b, h));
    expect(reportSilent(b, Math.min(...after) + WINDOW - 1)).toEqual([]);
    expect(reportSilent(b, Math.max(...after) + WINDOW).sort()).toEqual(["w1", "w2", "w3"]);
    expect(health(b).map((p) => p.body).sort()).toEqual(["w1", "w2", "w3"].map((h) => `[health] @${h} has been working with no activity for 10m`));
    // No owner: the human is told.
    expect(health(b).every((p) => p.wake.length === 1 && p.wake[0] === "human")).toBe(true);
  });
});

describe("the empty-run guard", () => {
  const NOOP = (handle: string, run = 1): string => `[health] @${handle} run ${run} settled with no assistant turn and no board action (run_noop)`;
  /** The assistant messages of `handle` that have content: its turns. */
  const turns = (b: BoardRuntime, handle: string): number =>
    store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "assistant_message" && t.event.content.length > 0).length;
  const postsOf = (b: BoardRuntime, handle: string): string[] => events(b).flatMap((e) => (e.type === "posted" && e.author === handle ? [e.body] : []));

  it("C1. a Claude Code run that writes no assistant message gets one [health] post, waking only its lead, and the member is not woken again", async () => {
    await script({ w1: [[]], lead: [[{ text: "noted" }]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "lead").length === 1, "w1's run and the lead's");
    expect(settles(b, "w1")).toEqual(["done"]);
    // Its result's cost is recorded as an assistant message with no content: that is no turn.
    expect(store.traceEnvelopes(b.id, "w1").some((t) => t.event.type === "assistant_message" && t.event.content.length === 0)).toBe(true);
    expect(turns(b, "w1")).toBe(0);
    const posts = health(b);
    expect(posts).toEqual([{ seq: expect.any(Number), body: NOOP("w1"), wake: ["lead"], thread: GENERAL_THREAD }]);
    expect(triggers(b, "lead")).toEqual([posts[0]!.seq]);
    await sleep(300);
    expect(triggers(b, "w1")).toHaveLength(1);
    expect(health(b)).toHaveLength(1);
  });

  it("D1. none for a run with an assistant message and no board action, for a run with a post, or for one that ends in a pass, though neither of the last two has a turn", async () => {
    await script({
      talker: [[{ text: "looked: nothing to do" }]],
      // A call of a Code Mode script: no line in the stream, so the run has no assistant message.
      poster: [[{ tool: { name: "board_post", arguments: { thread: "general", body: "progress: half done", wake: [] } }, unseen: true }]],
      passer: [[{ tool: { name: "board_pass", arguments: {} }, unseen: true }]],
    });
    const b = hub.create({ cwd: work, lead: false });
    for (const h of ["talker", "poster", "passer"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["talker", "poster", "passer"] });
    await until(() => ["talker", "poster", "passer"].every((h) => settles(b, h).length === 1), "the three runs");
    expect(["talker", "poster", "passer"].map((h) => settles(b, h)[0])).toEqual(["done", "done", "done"]);
    expect(["talker", "poster", "passer"].map((h) => turns(b, h))).toEqual([1, 0, 0]);
    expect(postsOf(b, "poster")).toEqual(["progress: half done"]);
    await sleep(300);
    expect(health(b)).toEqual([]);
  });

  it("D2. none for an interrupted run: a worker retired while its run has said nothing", async () => {
    await script({ w1: [[SILENT]] });
    const b = hub.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => store.traceEnvelopes(b.id, "w1").some((t) => t.event.type === "context" && t.event.kind === "claude_session"), "w1's session to start");
    await b.retire("w1", "human");
    await until(() => settles(b, "w1").length === 1, "w1's run to settle");
    expect(settles(b, "w1")).toEqual(["interrupted"]);
    await sleep(300);
    expect(health(b)).toEqual([]);
  });

  it("D3. none for a failed run, which keeps its own post and only that one, nor for a run held at a usage limit", async () => {
    await script({ w1: [[{ error: "boom" }]], w2: [[{ error: "You've hit your 5-hour limit · resets 3am" }]] });
    const b = hub.create({ cwd: work, lead: false });
    for (const h of ["w1", "w2"]) b.addMember({ handle: h, permission: "worker", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1", "w2"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "w2").length === 1 && health(b).length === 2, "both runs and their posts");
    expect(turns(b, "w1") + turns(b, "w2")).toBe(0);
    await sleep(300);
    const bodies = health(b).map((p) => p.body).sort();
    expect(bodies).toEqual([expect.stringMatching(/^\[health\] @w1 run 1 failed: claude: boom$/), expect.stringMatching(/^\[health\] @w2 run 1 stopped at a usage limit: /)]);
  });
});

describe("the hub's tick", () => {
  it("E. runs the check: a hanging member is reported without the test calling it, and nothing more is posted once the hub stops", async () => {
    const window = 1000;
    // A window of a second, checked every 50 ms; the member socket serves this hub from now on.
    const ticking = openHub({ healthStallMs: window, checkMs: 50 });
    hub = ticking;
    await script({ w1: [[gated("w1"), SILENT]] });
    const b = ticking.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    ticking.startAll();
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => existsSync(ready("w1")), "w1 to hang");
    await until(() => health(b).length > 0, "the tick to report w1");
    expect(health(b)[0]).toEqual({ seq: expect.any(Number), body: "[health] @w1 has been working with no activity for 1s", wake: ["human"], thread: GENERAL_THREAD });

    // Heard from again: the tick would report it once more a window from now, but the hub stops first.
    open("w1");
    await until(() => results(b, "w1") === 1, "w1's command to end");
    await ticking.interruptAll();
    ticking.closeAll();
    const posted = health(b).length;
    await sleep(3 * window);
    expect(health(b)).toHaveLength(posted);
    expect(settles(b, "w1")).toEqual(["interrupted"]);
  });
});

describe("a model that is still writing", () => {
  it("T11. a member whose model streams thinking and text every 200 ms for three windows, with no message, is not silent: no [health] post, and its trace, the board's log and its cost are unchanged by it; once the deltas stop for a window, it gets one post", async () => {
    const window = 1000;
    const ticking = openHub({ healthStallMs: window, checkMs: 50 });
    hub = ticking;
    const started = join(root, "stream-started");
    const ended = join(root, "stream-ended");
    await script({ w1: [[{ stream: { ms: 3 * window, every: 200, started, ended } }, SILENT]] });
    const b = ticking.create({ cwd: work, lead: false });
    b.addMember({ handle: "w1", permission: "worker", driver: "claude" });
    ticking.startAll();
    b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
    await until(() => existsSync(started), "w1's model to start writing");
    const at = Date.now();
    const trace = store.traceEnvelopes(b.id, "w1");
    const log = store.boardEnvelopes(b.id);
    const cost = b.ledger(at);

    await until(() => existsSync(ended), "w1's model to stop writing");
    // Three windows long, a piece every 200 ms: never a window without one, so never reported.
    expect(health(b)).toEqual([]);
    // What was written is not recorded: no trace row, no event, no cost.
    expect(store.traceEnvelopes(b.id, "w1")).toEqual(trace);
    expect(store.boardEnvelopes(b.id)).toEqual(log);
    expect(b.ledger(at)).toEqual(cost);

    // Then nothing more: reported once, a window after the last piece, and not again.
    await until(() => health(b).length > 0, "the tick to report w1");
    expect(health(b)).toEqual([{ seq: expect.any(Number), body: "[health] @w1 has been working with no activity for 1s", wake: ["human"], thread: GENERAL_THREAD }]);
    await sleep(2 * window);
    expect(health(b)).toHaveLength(1);
    expect(settles(b, "w1")).toEqual([]);
  });
});
