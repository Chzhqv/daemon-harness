/**
 * Part 9b: the empty-run guard with the daemon's own driver, against the fake model. A run that
 * settles done with no assistant message that has content and no post or pass of its member gets one
 * `[health]` post, which wakes only its owner; the member is not woken again for it. A run with a
 * turn, a post or a pass gets none, and a failed run keeps its own post and only that one.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { GENERAL_THREAD } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

function call(id: string, name: string, args: unknown): { id: string; name: string; arguments: unknown } {
  return { id, name, arguments: args };
}

const NOOP = (handle: string, run = 1): string => `[health] @${handle} run ${run} settled with no assistant turn and no board action (run_noop)`;
const settles = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_settled" ? [t.event.reason] : []));
const triggers = (b: BoardRuntime, handle: string): number[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "run_started" ? [t.event.trigger.seq] : []));
/** The assistant messages of `handle` that have content: its turns. */
const turns = (b: BoardRuntime, handle: string): number =>
  store.traceEnvelopes(b.id, handle).filter((t) => t.event.type === "assistant_message" && t.event.content.length > 0).length;
/** The `[health]` posts of the board, in order. */
function health(b: BoardRuntime): { seq: number; body: string; wake: string[]; thread: number }[] {
  return store.boardEnvelopes(b.id).flatMap((e) =>
    e.event.type === "posted" && e.event.author === "system" && e.event.body.startsWith("[health]") ? [{ seq: e.seq, body: e.event.body, wake: e.event.wake, thread: e.event.thread }] : [],
  );
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "health-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
  hub = new BoardHub({ ...NO_WAKE_DELAY, store, paths, logMessage: () => {}, resolveModel: () => model });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("the empty-run guard, with the daemon's driver", () => {
  it("C2. a model turn whose message has no content gets one [health] post, waking only the lead, and the member is not woken again", async () => {
    fake.enqueueFor("You are @w1", { text: "" });
    fake.enqueueFor("You are @lead", { text: "noted" });
    const b = hub.create({ cwd: work, lead: true });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => settles(b, "w1").length === 1 && settles(b, "lead").length === 1, "w1's run and the lead's");
    expect(settles(b, "w1")).toEqual(["done"]);
    // The reply is recorded, with its usage, and no content: that is no turn.
    expect(store.traceEnvelopes(b.id, "w1").filter((t) => t.event.type === "assistant_message").map((t) => (t.event.type === "assistant_message" ? t.event.content : null))).toEqual([[]]);
    expect(turns(b, "w1")).toBe(0);
    const posts = health(b);
    expect(posts).toEqual([{ seq: expect.any(Number), body: NOOP("w1"), wake: ["lead"], thread: GENERAL_THREAD }]);
    expect(triggers(b, "lead")).toEqual([posts[0]!.seq]);
    await sleep(300);
    expect(triggers(b, "w1")).toHaveLength(1);
    expect(fake.requests).toHaveLength(2);
    expect(health(b)).toHaveLength(1);
  });

  it("D4. none for a run with an assistant message and no board action, one with a post, or one that ends in a pass; a failed run keeps its own post, and only that one", async () => {
    fake.enqueueFor("You are @talker", { text: "looked: nothing to do" });
    fake.enqueueFor("You are @poster", { toolCalls: [call("p1", "board_post", { thread: "general", body: "progress: half done", wake: [] })] }, { text: "" });
    fake.enqueueFor("You are @passer", { toolCalls: [call("q1", "board_pass", {})] }, { text: "" });
    fake.enqueueFor("You are @failer", { status: 500 });
    const b = hub.create({ cwd: work, lead: false });
    const handles = ["talker", "poster", "passer", "failer"];
    for (const h of handles) b.addMember({ handle: h, permission: "worker" });
    b.post({ author: "human", thread: "general", body: "go", wake: handles });
    await until(() => handles.every((h) => settles(b, h).length === 1) && health(b).length > 0, "the four runs");
    expect(handles.map((h) => settles(b, h)[0])).toEqual(["done", "done", "done", "error"]);
    await sleep(300);
    expect(health(b).map((p) => p.body)).toEqual([expect.stringMatching(/^\[health\] @failer run 1 failed: /)]);
  });
});
