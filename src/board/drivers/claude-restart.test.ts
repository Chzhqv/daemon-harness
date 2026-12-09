/**
 * Part 9c: a restart waits for working members. Before a restart the hub drains: no board starts a
 * run, and it waits, at most a window, until no member is in a run, looking every 500 ms. It then
 * names what the restart cuts: each member still in a run, with the run, and each with a job it
 * started still running, with those jobs. The daemon writes that as a note; the next daemon tells
 * each member it names what was cut, in one system post in #general that wakes only that member.
 *
 * The fake `claude` (test/helpers/fake-claude.mjs) hangs in a command of its own (`own`, not a job of
 * the board) until the test writes the file it waits for (`gate`), so the test says when a run
 * settles. A member's commands that should outlive its run go to the background, and run until the
 * test stops them. Two hubs on one store and one state folder are the daemon before and after the
 * restart; the test does what the daemon does between them: drain, note, stop; load, tell, start.
 *
 * Every call to what the code before the part lacks (the drain, the note, the post) is made only when
 * it is there, so this file typechecks on that code and its tests fail there by what they check.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClaudeDriverConfig, ResolvedModel } from "../../config.js";
import { openMemberApi, type MemberApi } from "../../daemon/member-api.js";
import { MemberTokens } from "../../daemon/tokens.js";
import { Jobs } from "../../jobs/jobs.js";
import { statePaths, type StatePaths } from "../../paths.js";
import { GENERAL_THREAD, type BoardEvent, type TraceEvent } from "../../proto/board.js";
import type { BoardRuntime } from "../board.js";
import * as hubModule from "../hub.js";
import { BoardHub } from "../hub.js";
import { BoardStore } from "../store.js";
import { NO_WAKE_DELAY } from "../../../test/helpers/wake-delay.js";

const FAKE = fileURLToPath(new URL("../../../test/helpers/fake-claude.mjs", import.meta.url));
/** How often the drain looks, and the longest it waits before a restart. */
const LOOK_MS = 500;
const DRAIN_MS = 5 * 60_000;
/** A window the test gives the drain, which the runs in it outlast. */
const SHORT_MS = 300;

/** A member the restart cut, as the drain names it. */
interface Cut {
  board: number;
  handle: string;
  run: number | null;
  jobs: number[];
}
interface Note {
  from: string;
  members: Cut[];
}
/** What the part adds to the hub's module; absent on the code before it. */
const lib = hubModule as unknown as {
  writeRestartNote?: (stateDir: string, note: Note) => void;
  takeRestartNote?: (stateDir: string, log: (message: string) => void) => Note | null;
  restartText?: (cut: Cut) => string;
};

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
/** Every drain a test started: each has ended before the next test begins. */
const drains: Promise<unknown>[] = [];
const logged: string[] = [];

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

/** A hub of Claude Code members on the fake, on the test's one store and state folder. */
function openHub(): BoardHub {
  const h = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: (m) => logged.push(m),
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
    modelTier: (id) => (id.includes("haiku") ? 1 : id.includes("sonnet") ? 2 : 3),
    claude: claudeConfig,
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 20_000, graceMs: 300 }),
  });
  h.memberSocket = { socket: paths.memberSocket, mint: (b, handle) => tokens.mint(b, handle) };
  hubs.push(h);
  return h;
}

/** The hub's drain before a restart, at most `ms`; the code before the part has none: undefined, at once. */
function drain(h: BoardHub, ms: number): Promise<Cut[] | undefined> {
  const d = (h as unknown as { drain?: (ms: number) => Promise<Cut[]> }).drain;
  const p = d === undefined ? Promise.resolve(undefined) : d.call(h, ms);
  drains.push(p.catch(() => undefined));
  return p;
}

/** The daemon's stop after the drain: the note for the next daemon, then every run and job stopped. */
async function stopForRestart(h: BoardHub, cut: Cut[] | undefined): Promise<void> {
  lib.writeRestartNote?.(paths.stateDir, { from: "0.1.0+test", members: cut ?? [] });
  await h.interruptAll();
  await h.jobs.close("system", "the daemon is stopping");
  h.closeAll();
}

/** The next daemon's start: load and recover every board, tell what the note names, then schedule. */
function startAfterRestart(): BoardHub {
  const h = openHub();
  hub = h; // the member API finds the boards here now
  h.loadAll();
  const note = lib.takeRestartNote?.(paths.stateDir, (m) => logged.push(m)) ?? null;
  if (note !== null) (h as unknown as { tellRestart?: (note: Note) => string[] }).tellRestart?.(note);
  h.startAll();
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
/** A command of a member, in the background, as a job of the board that runs until it is stopped. */
const background = (name: string): unknown => ({ bash: { command: `until [ -f '${gate(name)}' ]; do sleep 0.05; done; echo through`, run_in_background: true } });
/** Silent for good: longer than any test. */
const SILENT = { sleep: 600_000 };

const events = (b: BoardRuntime): BoardEvent[] => store.boardEnvelopes(b.id).map((e) => e.event);
/** The `[restart]` posts of the board, in order. */
function restartPosts(b: BoardRuntime): { body: string; wake: string[]; thread: number; kind: string }[] {
  return events(b).flatMap((e) => (e.type === "posted" && e.author === "system" && e.body.startsWith("[restart]") ? [{ body: e.body, wake: e.wake, thread: e.thread, kind: e.kind }] : []));
}
const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
const runs = (b: BoardRuntime, handle: string): number => store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "run_started").length;
const jobsOf = (b: BoardRuntime, handle: string): number[] => events(b).flatMap((e) => (e.type === "job_spawned" && e.owner === handle ? [e.job] : []));
/** The trace rows of `handle`'s run `run`, from its `run_started` to the next one. */
function runRows(b: BoardRuntime, handle: string, run: number): TraceEvent[] {
  const rows: TraceEvent[] = [];
  let inRun = false;
  for (const { event } of store.traceEnvelopes(b.id, handle)) {
    if (event.type === "run_started") inRun = event.run === run;
    if (inRun) rows.push(event);
  }
  return rows;
}
const contexts = (rows: TraceEvent[], kind: string): string[] => rows.flatMap((e) => (e.type === "context" && e.kind === kind ? [e.text] : []));

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "claude-restart-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  work = join(root, "work");
  await mkdir(work);
  scenario = join(root, "scenario.json");
  process.env["FAKE_CLAUDE_SCENARIO"] = scenario;
  claudeConfig = { command: FAKE, resultGraceMs: 500 };
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  tokens = new MemberTokens();
  logged.length = 0;
  hub = openHub();
  api = await openMemberApi({ socket: paths.memberSocket, board: (id) => hub.get(id), tokens, log: () => {} });
});

afterEach(async () => {
  for (const h of hubs.splice(0)) {
    await h.interruptAll();
    await h.jobs.close("system", "the test is over");
    h.closeAll();
  }
  // A hub with no board has nobody in a run: a drain still going ends at its next look.
  await Promise.all(drains.splice(0));
  await api.close();
  store.close();
  delete process.env["FAKE_CLAUDE_SCENARIO"];
  await rm(root, { recursive: true, force: true });
});

/**
 * A board a restart cuts: @w2's run started two jobs in the background and settled (j1, j2), @w1 is in
 * its run with a job of its own in the background (j3), @w3 is in its run with none, and the lead is
 * idle. The second run of each worker is the one after the restart.
 */
async function cutBoard(): Promise<BoardRuntime> {
  await script({
    lead: [[{ text: "the lead has nothing to do" }]],
    w1: [[background("j-w1"), gated("w1"), SILENT], [{ text: "picked up after the restart" }]],
    w2: [[background("j-w2a"), background("j-w2b"), { text: "both started" }], [{ text: "noted" }]],
    w3: [[gated("w3"), SILENT], [{ text: "resumed" }]],
  });
  const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
  for (const h of ["w1", "w2", "w3"]) b.addMember({ handle: h, permission: "worker", owner: "lead", driver: "claude" });
  b.post({ author: "human", thread: "general", body: "w2, start your two jobs", wake: ["w2"] });
  await until(() => settles(b, "w2").length === 1 && jobsOf(b, "w2").length === 2, "w2's run and its two jobs");
  b.post({ author: "human", thread: "general", body: "w1, start your job and work", wake: ["w1"] });
  await until(() => jobsOf(b, "w1").length === 1 && existsSync(ready("w1")), "w1's job and its run to hang");
  b.post({ author: "human", thread: "general", body: "w3, work", wake: ["w3"] });
  await until(() => existsSync(ready("w3")), "w3's run to hang");
  expect(settles(b, "w2")).toEqual(["done"]);
  expect([jobsOf(b, "w2"), jobsOf(b, "w1")]).toEqual([[1, 2], [3]]);
  expect(hub.working).toBe(2);
  return b;
}

describe("the drain before a restart", () => {
  it("A. waits while a member is in a run, and starts no run meanwhile; once the run settles done, it ends at its next look and names nobody", async () => {
    await script({ lead: [[{ text: "the lead has nothing to do" }]], w1: [[gated("w1"), { text: "finished" }]], w2: [[{ text: "w2 should not run" }]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    for (const h of ["w1", "w2"]) b.addMember({ handle: h, permission: "worker", owner: "lead", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => existsSync(ready("w1")), "w1's run to hang");

    let endedAt: number | null = null;
    const drained = drain(hub, 60_000).then((cut) => {
      endedAt = Date.now();
      return cut;
    });
    // Two looks and more: the run is open, so the drain goes on.
    await sleep(2 * LOOK_MS + 200);
    expect(endedAt).toBeNull();
    expect(hub.working).toBe(1);

    // A human's post wakes a member at once, as a rule; while the hub drains it starts no run.
    b.post({ author: "human", thread: "general", body: "w2, go", wake: ["w2"] });
    await sleep(LOOK_MS + 200);
    expect(runs(b, "w2")).toBe(0);
    expect(endedAt).toBeNull();

    open("w1");
    await until(() => settles(b, "w1").length === 1, "w1's run to settle");
    const settledAt = Date.now();
    expect(settles(b, "w1")).toEqual(["done"]);
    const cut = await drained;
    expect(cut).toEqual([]);
    // At its next look: within one look of the settle, and some slack for a loaded machine.
    expect(endedAt!).toBeGreaterThanOrEqual(settledAt - 20);
    expect(endedAt! - settledAt).toBeLessThan(LOOK_MS + 1_500);
    // Still no run for w2: what wakes it stays in the log, for the next daemon.
    await sleep(200);
    expect(runs(b, "w2")).toBe(0);
    expect(runs(b, "lead")).toBe(0);
  });

  it("B. past its window it ends anyway, naming each member in a run with the run and each with jobs still running with the jobs; the runs then settle interrupted when the hub stops", async () => {
    const b = await cutBoard();
    const t0 = Date.now();
    const cut = await drain(hub, SHORT_MS);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(SHORT_MS);
    // Both runs are still open: the window ended the drain, not the runs.
    expect(hub.working).toBe(2);
    expect(cut).toEqual([
      { board: b.id, handle: "w1", run: 1, jobs: [3] },
      { board: b.id, handle: "w2", run: null, jobs: [1, 2] },
      { board: b.id, handle: "w3", run: 1, jobs: [] },
    ]);

    await stopForRestart(hub, cut);
    expect(settles(b, "w1")).toEqual(["interrupted"]);
    expect(settles(b, "w3")).toEqual(["interrupted"]);
    // Each job was stopped by the stopping daemon, and its end is owed to its starter.
    const ends = events(b).flatMap((e) => (e.type === "job_ended" ? [{ job: e.job, ended: e.ended, by: e.stopped_by, owed: e.owed }] : []));
    expect(ends.sort((x, y) => x.job - y.job)).toEqual([
      { job: 1, ended: "stopped", by: "system", owed: ["w2"] },
      { job: 2, ended: "stopped", by: "system", owed: ["w2"] },
      { job: 3, ended: "stopped", by: "system", owed: ["w1"] },
    ]);
  });

  it("D. on an idle board it ends at once, before its first look, and names nobody", async () => {
    await script({ lead: [[{ text: "the lead has nothing to do" }]], w1: [[{ text: "done at once" }]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "w1's run");
    expect(hub.working).toBe(0);

    const t0 = Date.now();
    const cut = await drain(hub, DRAIN_MS);
    expect(Date.now() - t0).toBeLessThan(LOOK_MS);
    expect(cut).toEqual([]);
  });

  it("T9. its window is on the monotonic clock: with the wall clock moved 10 minutes ahead right after it starts, a drain of 1 s still waits for the gated run, past its first look, and then names it", async () => {
    await script({ lead: [[{ text: "the lead has nothing to do" }]], w1: [[gated("w1"), SILENT]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => existsSync(ready("w1")), "w1's run to hang");

    const wall = Date.now.bind(Date);
    const t0 = performance.now();
    let endedAt: number | null = null;
    const drained = drain(hub, 1000).then((cut) => {
      endedAt = performance.now();
      return cut;
    });
    // Right after the drain starts, the wall clock jumps 10 minutes ahead.
    const moved = vi.spyOn(Date, "now").mockImplementation(() => wall() + 10 * 60_000);
    try {
      // Past its first look: the run is open and the drain's second is not over, so it goes on.
      await sleep(LOOK_MS + 200);
      expect(endedAt).toBeNull();
      expect(hub.working).toBe(1);
      const cut = await drained;
      expect(endedAt! - t0).toBeGreaterThanOrEqual(1000);
      expect(cut).toEqual([{ board: b.id, handle: "w1", run: 1, jobs: [] }]);
    } finally {
      moved.mockRestore();
    }
  });

  it("T10. during a long drain, a post to a member in a run reaches it as more input, is read in that run, and starts no run", async () => {
    const framesLog = join(root, "frames.ndjson");
    process.env["FAKE_CLAUDE_FRAMES"] = framesLog;
    try {
      /** What the fake logged of the frames after a run's first message: each as it arrived, and as it was read. Whole lines only. */
      const frames = (): { frame?: string; replayed?: string }[] =>
        existsSync(framesLog)
          ? readFileSync(framesLog, "utf8")
              .split("\n")
              .slice(0, -1)
              .filter((l) => l.trim() !== "")
              .map((l) => JSON.parse(l) as { frame?: string; replayed?: string })
          : [];
      // The run waits in a command of the board (a job), so the session reads its input meanwhile.
      const waiting = { bash: `touch '${ready("w1")}'; until [ -f '${gate("w1")}' ]; do sleep 0.02; done; echo through` };
      await script({ lead: [[{ text: "the lead has nothing to do" }]], w1: [[waiting, { text: "finished" }]] });
      const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
      b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
      b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
      await until(() => existsSync(ready("w1")), "w1's command to start");

      let ended = false;
      const drained = drain(hub, DRAIN_MS).then((cut) => {
        ended = true;
        return cut;
      });
      await sleep(LOOK_MS + 200);
      expect(ended).toBe(false);
      // The post wakes w1, which is in a run: it is written into that run's session at once.
      b.post({ author: "human", thread: "general", body: "w1, one more thing", wake: ["w1"] });
      await until(() => frames().some((f) => f.frame?.includes("w1, one more thing") === true), "the post to reach w1's session");
      expect(ended).toBe(false);
      expect(runs(b, "w1")).toBe(1);

      // The command ends: at that tool boundary the session reads the frame, in the same run.
      expect(frames().some((f) => f.replayed !== undefined)).toBe(false);
      open("w1");
      await until(() => settles(b, "w1").length === 1, "w1's run to settle");
      expect(settles(b, "w1")).toEqual(["done"]);
      expect(frames().some((f) => f.replayed?.includes("w1, one more thing") === true)).toBe(true);
      expect(await drained).toEqual([]);
      // No run was started for it, before the run settled or after.
      await sleep(LOOK_MS);
      expect(runs(b, "w1")).toBe(1);
      expect(runs(b, "lead")).toBe(0);
    } finally {
      delete process.env["FAKE_CLAUDE_FRAMES"];
    }
  });

  it("while it drains, no idle worker is retired", async () => {
    await script({ lead: [[{ text: "the lead has nothing to do" }]], w1: [[{ text: "done at once" }]] });
    const b = hub.create({ cwd: work, leadDriver: "claude", leadModel: "sonnet" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", driver: "claude" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1, "w1's run");
    await drain(hub, DRAIN_MS);
    // An hour on, w1 has been idle for four windows; the drain keeps it.
    expect(await b.retireIdle(Date.now() + 60 * 60_000)).toEqual([]);
    expect(b.fold.members.get("w1")?.retired).toBeNull();
  });
});

describe("after a restart", () => {
  it("C. the next daemon tells each member the note names what was cut, in one [restart] post in #general that wakes only it; each runs once, given the post, its stopped jobs' ends and its cut run's posts; nobody else is told, and loading again tells nobody", async () => {
    const b = await cutBoard();
    const cut = await drain(hub, SHORT_MS);
    await stopForRestart(hub, cut);
    // The old daemon's last word: the runs were cut, the jobs stopped.
    expect([settles(b, "w1"), settles(b, "w3")]).toEqual([["interrupted"], ["interrupted"]]);

    const next = startAfterRestart();
    const b2 = next.get(b.id);
    expect(existsSync(join(paths.stateDir, "restart.json"))).toBe(false);
    const texts = {
      w1: "[restart] @w1: the daemon restarted while your run 1 was open: the run was cut, and your job j3 was stopped.",
      w2: "[restart] @w2: the daemon restarted while your jobs j1, j2 ran: they were stopped.",
      w3: "[restart] @w3: the daemon restarted while your run 1 was open: the run was cut.",
    };
    expect(restartPosts(b2)).toEqual(
      (["w1", "w2", "w3"] as const).map((h) => ({ body: texts[h], wake: [h], thread: GENERAL_THREAD, kind: "system" })),
    );

    await until(() => ["w1", "w2", "w3"].every((h) => runs(b2, h) === 2 && settles(b2, h).length === 2), "each worker's run after the restart");
    // The cut run's posts come again, with the note that the run before was interrupted.
    const interrupted = "Your previous run was interrupted";
    const w1 = runRows(b2, "w1", 2);
    expect(contexts(w1, "job_end").map((t) => t.split("\n")[0])).toEqual([expect.stringMatching(/^Job j3 has ended: .*, which you started\.$/)]);
    const w1Wake = contexts(w1, "wake").join("\n");
    for (const part of [texts.w1, "w1, start your job and work", interrupted]) expect(w1Wake).toContain(part);
    const w2 = runRows(b2, "w2", 2);
    expect(contexts(w2, "job_end").map((t) => t.split("\n")[0])).toEqual([
      expect.stringMatching(/^Job j1 has ended: .*, which you started\.$/),
      expect.stringMatching(/^Job j2 has ended: .*, which you started\.$/),
    ]);
    expect(contexts(w2, "wake").join("\n")).toContain(texts.w2);
    expect(contexts(w2, "wake").join("\n")).not.toContain(interrupted);
    const w3 = runRows(b2, "w3", 2);
    expect(contexts(w3, "job_end")).toEqual([]);
    const w3Wake = contexts(w3, "wake").join("\n");
    for (const part of [texts.w3, "w3, work", interrupted]) expect(w3Wake).toContain(part);
    for (const h of ["w1", "w2", "w3"]) expect(settles(b2, h).at(-1)).toBe("done");

    // Once each: nothing more wakes them, and the lead, which the note does not name, never ran.
    await sleep(LOOK_MS);
    expect(["w1", "w2", "w3"].map((h) => runs(b2, h))).toEqual([2, 2, 2]);
    expect(runs(b2, "lead")).toBe(0);
    expect(restartPosts(b2)).toHaveLength(3);

    // Loading again: the note is gone, so nobody is told anything more.
    await next.interruptAll();
    await next.jobs.close("system", "the daemon is stopping");
    next.closeAll();
    const again = startAfterRestart();
    const b3 = again.get(b.id);
    await sleep(LOOK_MS);
    expect(restartPosts(b3)).toHaveLength(3);
    expect(["lead", "w1", "w2", "w3"].map((h) => runs(b3, h))).toEqual([0, 2, 2, 2]);
  });

  it("the [restart] post says what was cut: the run, its jobs, or both; one job or several", () => {
    const text = (cut: Omit<Cut, "board">): string | undefined => lib.restartText?.({ board: 1, ...cut });
    expect(text({ handle: "w1", run: 3, jobs: [4, 5] })).toBe("[restart] @w1: the daemon restarted while your run 3 was open: the run was cut, and your jobs j4, j5 were stopped.");
    expect(text({ handle: "w1", run: 3, jobs: [4] })).toBe("[restart] @w1: the daemon restarted while your run 3 was open: the run was cut, and your job j4 was stopped.");
    expect(text({ handle: "w1", run: 3, jobs: [] })).toBe("[restart] @w1: the daemon restarted while your run 3 was open: the run was cut.");
    expect(text({ handle: "w1", run: null, jobs: [4, 5] })).toBe("[restart] @w1: the daemon restarted while your jobs j4, j5 ran: they were stopped.");
    expect(text({ handle: "w1", run: null, jobs: [4] })).toBe("[restart] @w1: the daemon restarted while your job j4 ran: it was stopped.");
  });
});
