/**
 * Part 8a, A and B. A worker's own retire: `board_pass` with `retire` in a run retires it, "done",
 * once that run has settled and not before, with the workers it owns; a lead's is refused, and so is
 * `retire` beside `await`. Work for the worker that arrives after the pass and before the settle
 * drops the retire, whether the run is given it (a human's post) or not (an agent's post).
 * The daemon driver, against the fake model.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { boardTool } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
/** Every board and trace event as it was written, in order: "board <type> <handle>" or "trace <handle> <type>". */
let written: string[];
let offs: (() => void)[];

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-self-")));
  work = join(root, "work");
  mkdirSync(work);
  paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (id) => ({ ...model, id: id ?? model.id }),
    modelTier: (id) => (id.includes("small") ? 1 : 2),
  });
  written = [];
  offs = [
    store.onBoardAppend((env) => written.push(`board ${env.event.type} ${"handle" in env.event ? String(env.event.handle) : ""}`)),
    store.onTraceAppend((env) => written.push(`trace ${env.handle} ${env.event.type}`)),
  ];
});

afterEach(async () => {
  for (const off of offs) off();
  for (const release of releases.splice(0)) release();
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  hub.closeAll();
  store.close();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

const releases: (() => void)[] = [];
/** A model call held until `release` (or the test's end). */
function gate(): { hold: Promise<void>; release: () => void } {
  let release!: () => void;
  const hold = new Promise<void>((r) => (release = r));
  releases.push(release);
  return { hold, release };
}

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args });
const status = (b: BoardRuntime, h: string) => b.members().find((m) => m.handle === h)!.status;
const trace = (b: BoardRuntime, h: string) => store.traceEnvelopes(b.id, h).map((t) => t.event);
const settles = (b: BoardRuntime, h: string) => trace(b, h).filter((e) => e.type === "run_settled").length;
const results = (b: BoardRuntime, h: string) => trace(b, h).flatMap((e) => (e.type === "tool_result" ? [e.content.map((c) => ("text" in c ? c.text : "")).join("")] : []));
const notes = (b: BoardRuntime) => b.posts({ limit: 500 }).filter((p) => p.author === "system").map((p) => p.body);
const wakes = (b: BoardRuntime, h: string) => trace(b, h).flatMap((e) => (e.type === "context" && e.kind === "wake" ? [e.text] : []));

/** w1's pass was taken as a retire: its reply says so, and the trace holds it. */
function armed(b: BoardRuntime): void {
  expect(results(b, "w1")[0]).toBe("passed: nothing was posted. You retire when this run ends, and @h1 with you, unless work for you arrives first. End your run now with a short reply.");
  expect(trace(b, "w1").filter((e) => (e.type as string) === "retire_armed")).toHaveLength(1);
}

/** A board with a lead, w1 (the lead's) and h1 (w1's). */
function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  b.addMember({ handle: "h1", permission: "worker", owner: "w1", model: "fake/small" });
  return b;
}

describe("A. a worker's own retire", () => {
  it("retires it, done, once its run has settled and not before, with the workers it owns, and says so once", async () => {
    const b = board();
    const last = gate();
    fake.enqueueFor(
      "You are @w1",
      { toolCalls: [call("c1", "board_post", { thread: "general", body: "done: all of it", wake: [] })] },
      { toolCalls: [call("c2", "board_pass", { retire: true })] },
      { text: "bye", hold: last.hold },
    );
    b.post({ author: "lead", thread: "general", body: "do it", wake: ["w1"] });

    // Passed, its last reply held: it is still in its run, and not retired.
    await until(() => results(b, "w1").length === 2, "the pass's result");
    await until(() => fake.requests.length === 3, "the last model call");
    expect(results(b, "w1")[1]).toBe("passed: nothing was posted. You retire when this run ends, and @h1 with you, unless work for you arrives first. End your run now with a short reply.");
    expect(trace(b, "w1").some((e) => (e.type as string) === "retire_armed")).toBe(true);
    expect(status(b, "w1").state).toBe("working");
    expect(status(b, "h1").state).toBe("waiting");
    expect(notes(b)).toEqual([]);

    last.release();
    await until(() => status(b, "w1").state === "retired", "w1 retired");
    expect(status(b, "w1")).toMatchObject({ state: "retired", by: "w1", reason: "done" });
    expect(status(b, "h1")).toMatchObject({ state: "retired", by: "w1", reason: "done" });
    // Its trace is whole: the run settled, done, before the retire was written, and nothing came after.
    const settled = written.indexOf("trace w1 run_settled");
    expect(settled).toBeGreaterThan(0);
    expect(written.indexOf("board member_retired h1")).toBeGreaterThan(settled);
    expect(written.indexOf("board member_retired w1")).toBeGreaterThan(settled);
    expect(trace(b, "w1").at(-1)).toMatchObject({ type: "run_settled", reason: "done" });
    expect(notes(b)).toEqual(["retired @w1 · done (+1 worker)"]);
    // Its trace is still read.
    expect(trace(b, "w1").filter((e) => e.type === "assistant_message")).toHaveLength(3);
  });

  it("refuses a lead's retire, and a retire beside await", async () => {
    const b = board();
    const signal = new AbortController().signal;
    await expect(boardTool(b, "lead", "board_pass", { retire: true }, signal)).rejects.toThrow(/^only a worker retires itself; a lead stays for the board$/);
    await expect(boardTool(b, "w1", "board_pass", { retire: true, await: { members: ["h1"] } }, signal)).rejects.toThrow(/^`retire` and `await` do not go together$/);
    expect([status(b, "lead").state, status(b, "w1").state, status(b, "h1").state]).toEqual(["waiting", "waiting", "waiting"]);
    expect(store.boardEnvelopes(b.id).some((e) => e.event.type === "wait_armed" || e.event.type === "member_retired")).toBe(false);
  });
});

describe("B. work that arrives after the pass drops the retire", () => {
  it("an agent's post that wakes it before the settle: it stays, and gets a run for that post", async () => {
    const b = board();
    const last = gate();
    fake.enqueueFor("You are @w1", { toolCalls: [call("c1", "board_pass", { retire: true })] }, { text: "bye", hold: last.hold }, { text: "on it" });
    b.post({ author: "lead", thread: "general", body: "do it", wake: ["w1"] });
    await until(() => fake.requests.length === 2, "the last model call");

    armed(b);
    b.post({ author: "lead", thread: "general", body: "ONE MORE THING", wake: ["w1"] });
    last.release();
    await until(() => settles(b, "w1") === 2, "a second run for the post");
    expect(status(b, "w1").state).not.toBe("retired");
    expect(status(b, "h1").state).not.toBe("retired");
    expect(wakes(b, "w1")[1]).toContain("ONE MORE THING");
    expect(notes(b)).toEqual([]);
  });

  it("a human's post given to the run before the settle: it stays, though the run read it", async () => {
    const b = board();
    const last = gate();
    fake.enqueueFor("You are @w1", { toolCalls: [call("c1", "board_pass", { retire: true })] }, { text: "bye", hold: last.hold }, { text: "seen it" });
    b.post({ author: "lead", thread: "general", body: "do it", wake: ["w1"] });
    await until(() => fake.requests.length === 2, "the last model call");

    armed(b);
    const late = b.post({ author: "human", thread: "general", body: "WAIT, ALSO THIS", wake: ["w1"] });
    last.release();
    await until(() => settles(b, "w1") === 1, "the run's settle");
    // The run was given the post and its cursor passed it; the retire is dropped all the same.
    expect(trace(b, "w1").some((e) => e.type === "inbox" && e.text.includes("WAIT, ALSO THIS"))).toBe(true);
    expect(store.cursor(b.id, "w1")).toBeGreaterThanOrEqual(late.seq);
    await new Promise((r) => setTimeout(r, 200));
    expect(status(b, "w1").state).toBe("waiting");
    expect(settles(b, "w1")).toBe(1);
    expect(notes(b)).toEqual([]);
  });
});
