/**
 * Phase A on a board: a member's effort, the tier rule for workers that spawn, and the
 * `model_switched` trace event when a run falls back.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { BoardError, type BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

/** Any `fake/<name>` resolves; `fake/flaky` falls back to `fake/claude-haiku`. */
function resolve(id = "fake/claude-sonnet"): ResolvedModel {
  if (!id.startsWith("fake/")) throw new Error(`unknown model "${id}"`);
  const m: ResolvedModel = { id, provider: { id: "fake", url: fake.url }, upstream: id.slice(5) };
  if (id === "fake/flaky") m.fallback = { id: "fake/claude-haiku", provider: m.provider, upstream: "claude-haiku" };
  return m;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function refused(f: () => unknown): string {
  try {
    f();
  } catch (err) {
    if (err instanceof BoardError) return `${err.code}: ${err.message}`;
    throw err;
  }
  return "allowed";
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-board-models-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  // no modelTier option: the hub reads the (missing) config file, so the built-in tiers apply
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: resolve });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("tiers", () => {
  let b: BoardRuntime;
  beforeEach(() => {
    b = hub.create({ cwd: work, leadModel: "fake/claude-opus" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/claude-sonnet" });
  });

  it("lets a lead spawn any tier", () => {
    expect(refused(() => b.addMember({ handle: "big", permission: "worker", owner: "lead", model: "fake/claude-opus" }))).toBe("allowed");
  });

  it("lets a worker spawn only a strictly lower tier", () => {
    expect(refused(() => b.addMember({ handle: "h1", permission: "worker", owner: "w1", model: "fake/claude-haiku" }))).toBe("allowed");
    expect(refused(() => b.addMember({ handle: "h2", permission: "worker", owner: "w1", model: "fake/claude-sonnet" }))).toMatch(
      /^EPERM: .*tier 2 and yours \(fake\/claude-sonnet\) is tier 2/,
    );
    expect(refused(() => b.addMember({ handle: "h3", permission: "worker", owner: "w1", model: "fake/claude-opus" }))).toMatch(/^EPERM/);
    expect(refused(() => b.addMember({ handle: "h4", permission: "worker", owner: "w1", model: "fake/mystery" }))).toMatch(
      /^EPERM: .*fake\/mystery has no known tier/,
    );
  });

  it("lets a worker retire only what it started", async () => {
    b.addMember({ handle: "h1", permission: "worker", owner: "w1", model: "fake/claude-haiku" });
    b.addMember({ handle: "w2", permission: "worker", owner: "lead", model: "fake/claude-haiku" });
    await expect(b.retire("w2", "w1")).rejects.toThrow(/does not own/);
    expect(await b.retire("h1", "w1")).toEqual(["h1"]);
  });
});

describe("effort", () => {
  it("refuses an unknown effort", () => {
    const b = hub.create({ cwd: work });
    expect(refused(() => b.addMember({ handle: "w1", permission: "worker", owner: "lead", effort: "extreme" }))).toMatch(/^EINVALID/);
  });

  it("records a member's effort and sends it with its calls", async () => {
    fake.enqueueFor("You are @w1", { text: "done" });
    const b = hub.create({ cwd: work, lead: true });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", effort: "low" });
    expect(b.fold.members.get("w1")?.options["effort"]).toBe("low");
    b.post({ author: "lead", thread: "general", body: "go", wake: ["w1"] });
    await until(() => fake.requests.length >= 1 && b.working === 0, "w1's run");
    expect(fake.requests[0]!.body.reasoning_effort).toBe("low");
  });
});

describe("fallback on a board", () => {
  it("writes model_switched and finishes the run on the fallback", async () => {
    fake.enqueueFor("You are @w1", { status: 402 }, { text: "done" });
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/flaky" });
    b.post({ author: "lead", thread: "general", body: "go", wake: ["w1"] });
    await until(() => store.traceEnvelopes(b.id, "w1").some((t) => t.event.type === "run_settled"), "w1 to settle");
    const types = store.traceEnvelopes(b.id, "w1").map((t) => t.event.type);
    expect(types).toEqual(["run_started", "context", "context", "context", "context", "wake_sections", "model_switched", "assistant_message", "run_settled"]);
    const switched = store.traceEnvelopes(b.id, "w1").find((t) => t.event.type === "model_switched")!.event;
    expect(switched).toMatchObject({ from: "fake/flaky", to: "fake/claude-haiku" });
    const settled = store.traceEnvelopes(b.id, "w1").at(-1)!.event;
    expect(settled).toMatchObject({ reason: "done" });
  });
});
