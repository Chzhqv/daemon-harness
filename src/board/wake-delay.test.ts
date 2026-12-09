/**
 * The delay of a wake whose only cause is posts by agents: it waits for the burst to end, 2 s after
 * the last post and at most 8 s after the first, so that a burst of reports starts one run. A post
 * by the human or the system, a job's end and the end of a wait start the run at once. The hubs here
 * are given short numbers; the daemon's own are asserted.
 *
 * The posts of a burst are made by the test with a pause between them far shorter than the delay.
 * Under load the pauses grow, and so does every timer: a timer of the board never fires before one
 * of the test that is due earlier, so the order the tests rely on holds.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { Jobs } from "../jobs/jobs.js";
import { statePaths, type StatePaths } from "../paths.js";
import { AGENT_WAKE_DELAY_MAX_MS, AGENT_WAKE_DELAY_MS, type BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

/** The delay after the last agent post, and its upper bound after the first, for these hubs. */
const DELAY = 400;
const MAX = 1600;

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
const hubs: BoardHub[] = [];

function openHub(delayMs = DELAY, maxMs = MAX, jobs?: Jobs): BoardHub {
  const hub = new BoardHub({
    store,
    paths,
    ...(jobs !== undefined ? { jobs } : {}),
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    agentWakeDelayMs: delayMs,
    agentWakeDelayMaxMs: maxMs,
  });
  hubs.push(hub);
  return hub;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args });
/** When each of the member's runs started (ms since the epoch). */
const starts = (b: BoardRuntime, h: string): number[] => store.traceEnvelopes(b.id, h).flatMap((t) => (t.event.type === "run_started" ? [t.at_ms] : []));
const settled = (b: BoardRuntime, h: string): number => store.traceEnvelopes(b.id, h).filter((t) => t.event.type === "run_settled").length;
/** The wake text of each of the member's runs. */
const wakes = (b: BoardRuntime, h: string): string[] => store.traceEnvelopes(b.id, h).flatMap((t) => (t.event.type === "context" && t.event.kind === "wake" ? [t.event.text] : []));
/** A post by `author` in #general that wakes the lead; when it was written. */
const report = (b: BoardRuntime, author: string, body: string): number => {
  const seq = b.post({ author, thread: "general", body, wake: ["lead"] }).seq;
  return store.boardEnvelopes(b.id).find((e) => e.seq === seq)!.at_ms;
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-wake-delay-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
});

afterEach(async () => {
  for (const hub of hubs.splice(0)) {
    await hub.interruptAll();
    await hub.jobs.close("system", "the test is over");
    hub.closeAll();
  }
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("the delay of a wake by agent posts (H)", () => {
  it("is the daemon's 2 s after the last agent post and 8 s at most after the first, unless a hub is given others", () => {
    expect(AGENT_WAKE_DELAY_MS).toBe(2_000);
    expect(AGENT_WAKE_DELAY_MAX_MS).toBe(8_000);
    expect(new BoardHub({ store, paths, logMessage: () => {} }).agentWakeDelay).toEqual({ ms: 2_000, maxMs: 8_000 });
    expect(openHub(5, 20).agentWakeDelay).toEqual({ ms: 5, maxMs: 20 });
  });

  it("three agent posts in a burst start one run, a delay after the last of them, and that run is given all three", async () => {
    fake.enqueueFor("You are @lead", { text: "read all three" });
    const b = openHub().create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    const at: number[] = [];
    for (const body of ["REPORT-ONE", "REPORT-TWO", "REPORT-THREE"]) {
      at.push(report(b, "w1", body));
      await sleep(DELAY / 4);
    }
    await until(() => settled(b, "lead") === 1, "the lead's run");
    await sleep(DELAY * 2); // nothing more starts
    expect(starts(b, "lead")).toHaveLength(1);
    expect(starts(b, "lead")[0]!).toBeGreaterThanOrEqual(at[2]! + DELAY);
    expect(wakes(b, "lead")[0]).toEqual(expect.stringContaining("REPORT-ONE"));
    expect(wakes(b, "lead")[0]).toEqual(expect.stringContaining("REPORT-TWO"));
    expect(wakes(b, "lead")[0]).toEqual(expect.stringContaining("REPORT-THREE"));
    expect(fake.requests).toHaveLength(1);
  });

  it("counts a member whose wake the delay holds back as due, not working, so that a board with it is not quiet", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    fake.enqueueFor("You are @lead", { text: "read it", hold });
    const b = openHub().create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    // Read through a wider type, so that this file also typechecks against a board without `due`.
    const counts = (): [number, number | undefined] => {
      const info = b.info() as { working: number; due?: number };
      return [info.working, info.due];
    };
    expect(counts()).toEqual([0, 0]);
    report(b, "w1", "REPORT-ONE");
    expect(counts()).toEqual([0, 1]);
    await until(() => counts()[0] === 1, "the lead's run");
    expect(counts()).toEqual([1, 0]);
    release();
    await until(() => settled(b, "lead") === 1, "the end of the lead's run");
    expect(counts()).toEqual([0, 0]);
  });

  it("agent posts that keep coming start the run at the upper bound after the first, while they still come", async () => {
    fake.enqueueFor("You are @lead", ...Array.from({ length: 30 }, () => ({ text: "read" })));
    const b = openHub().create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.addMember({ handle: "w2", permission: "worker", owner: "lead" });
    const first = report(b, "w1", "post 0");
    let last = first;
    for (let i = 1; Date.now() < first + MAX + 2 * DELAY; i++) {
      await sleep(DELAY / 4);
      last = report(b, i % 2 === 0 ? "w1" : "w2", `post ${i}`);
      // Ten worker posts in a row in one thread would bring the wake guard's system post, which starts
      // the run at once. A human post that wakes nobody ends the row, and is no message to the lead.
      if (i % 5 === 0) b.post({ author: "human", thread: "general", body: "noted", wake: [] });
    }
    await until(() => starts(b, "lead").length > 0 && b.working === 0, "the lead's run");
    const start = starts(b, "lead")[0]!;
    expect(start).toBeGreaterThanOrEqual(first + MAX);
    expect(start).toBeLessThan(last);
  });

  it("a human post, a system post, a job's end and the end of a wait start the run at once, past a delay that would last a minute", async () => {
    // A command that runs past 100 ms is moved to the background, and its end is owed to the lead.
    const hub = openHub(60_000, 60_000, new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 100, graceMs: 300 }));
    fake.enqueueFor(
      "You are @lead",
      { text: "seen the human" },
      { text: "seen the system" },
      { toolCalls: [call("c1", "shell", { command: "sleep 0.5; echo finished" })] },
      { text: "started it" },
      { text: "seen the job's end" },
      { text: "seen the wait's end" },
    );
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    // A post by w1 first: it waits for the delay of a minute, and the posts below start the run past it.
    report(b, "w1", "an agent's post");
    await sleep(50);
    expect(starts(b, "lead")).toHaveLength(0);

    b.post({ author: "human", thread: "main", body: "from the human", wake: ["lead"] });
    await until(() => settled(b, "lead") === 1, "the run the human's post started");
    expect(wakes(b, "lead")[0]).toContain("from the human");

    b.post({ author: "system", thread: "general", body: "from the system", wake: ["lead"] });
    await until(() => settled(b, "lead") === 2, "the run the system's post started");

    b.post({ author: "human", thread: "main", body: "start a job", wake: ["lead"] });
    await until(() => settled(b, "lead") === 3, "the run that started the job");
    await until(() => settled(b, "lead") === 4, "the run the job's end started");
    const ended = store.boardEnvelopes(b.id).find((e) => e.event.type === "job_ended")!;
    expect(ended.event).toMatchObject({ owner: "lead", owed: ["lead"] });
    expect(starts(b, "lead")[3]!).toBeGreaterThanOrEqual(ended.at_ms);

    // w1 is in no run with nothing waiting for it: a wait on it is met at once, and its end is told at once.
    b.pass("lead", { members: ["w1"] });
    await until(() => settled(b, "lead") === 5, "the run the wait's end started");
    expect(wakes(b, "lead")[4]).toContain("Every member you awaited has stopped: @w1.");
    expect(store.boardEnvelopes(b.id).map((e) => e.event.type).filter((t) => t.startsWith("wait_"))).toEqual(["wait_armed", "wait_ended"]);
  });

  it("T-G3f. the delay is on the monotonic clock: with the wall clock moved an hour back once the delay has opened, the member's run still starts a delay after the agent's post", async () => {
    fake.enqueueFor("You are @lead", { text: "read it" });
    const b = openHub(300, 1200).create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    // Every wait of this test is on the monotonic clock: none reads the moved one, and no time in
    // the trace is read, only how many runs it has.
    const runs = (): number => store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_started").length;
    const seenAt = async (cond: () => boolean, ms: number): Promise<number | null> => {
      const end = performance.now() + ms;
      for (;;) {
        if (cond()) return performance.now();
        if (performance.now() > end) return null;
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    try {
      const postedAt = performance.now();
      b.post({ author: "w1", thread: "general", body: "REPORT-ONE", wake: ["lead"] });
      // The schedule's microtask has run before any macrotask: the delay has opened, and it holds
      // the wake back, so the lead is due and in no run.
      await new Promise((r) => setImmediate(r));
      expect([b.info().due, runs()]).toEqual([1, 0]);
      // The wall clock jumps an hour back.
      moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
      const startedAt = await seenAt(() => runs() > 0, 5_000);
      expect(startedAt, "the lead's run had started 5 s after the post").not.toBeNull();
      expect(startedAt! - postedAt).toBeLessThan(3_000);
      expect(await seenAt(() => settled(b, "lead") === 1, 5_000)).not.toBeNull();
    } finally {
      moved?.mockRestore();
    }
  });
});
