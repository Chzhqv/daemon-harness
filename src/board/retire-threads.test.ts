/**
 * Part 8a, H. A topic thread is archived once every worker in it is retired and nothing in it waits
 * on the human, checked after a retire and after a post of the human's; it leaves the threads
 * members are told of. A post into it opens it again. A question for the human holds it open, and
 * the human's answer archives it. #main and #general never are. A member of an archived thread
 * still runs a command. Topic threads are made here with `thread_created` in the log; one the
 * `thread` tool makes is archived the same way (drivers/claude-threads.test.ts, H). The daemon driver
 * against the fake model.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { boardSections } from "./member.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-threads-")));
  work = join(root, "work");
  mkdirSync(work);
  const paths = statePaths(join(root, "home"));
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
    modelTier: () => 2,
  });
});

afterEach(async () => {
  await hub.interruptAll();
  await hub.jobs.close("system", "the test is over");
  hub.closeAll();
  store.close();
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args });
const types = (b: BoardRuntime): string[] => store.boardEnvelopes(b.id).map((e) => e.event.type);
const archived = (b: BoardRuntime, slug: string): unknown => (b.threads().find((t) => t.slug === slug) as { archived?: unknown } | undefined)?.archived;
const told = (b: BoardRuntime, h: string): string => boardSections(b.fold, h).find((s) => s.kind === "threads")?.text ?? "";
const settles = (b: BoardRuntime, h: string): number => store.traceEnvelopes(b.id, h).filter((t) => t.event.type === "run_settled").length;

/** A board with a lead and its workers w1 and w2, and topic thread #room (t3) of the lead and w1. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  b.addMember({ handle: "w2", permission: "worker", owner: "lead" });
  store.appendBoard(b.id, [{ type: "thread_created", thread: 3, slug: "room", title: null, created_by: "lead", participants: ["lead", "w1"] }]);
  expect(b.threads().map((t) => t.slug)).toEqual(["main", "general", "room"]);
  return b;
}

describe("H. a topic thread is archived once nothing in it is open", () => {
  it("is archived when its worker retires, leaves the threads members are told of, and a post opens it again", async () => {
    const b = board();
    fake.enqueueFor("You are @w1,", { text: "on it" });
    b.post({ author: "lead", thread: "room", body: "work here", wake: ["w1"] });
    await until(() => settles(b, "w1") === 1, "w1's run");
    expect(told(b, "lead")).toContain("#room (t3)");

    await b.retire("w1", "lead");
    // The note goes to the thread w1 was last in, and the thread is archived after it.
    const note = b.posts().at(-1)!;
    expect([note.thread, note.body]).toEqual([3, "retired @w1 · by @lead"]);
    expect(types(b).slice(-3)).toEqual(["member_retired", "posted", "thread_archived"]);
    expect(archived(b, "room")).toBe(true);
    expect(told(b, "lead")).not.toContain("#room");
    expect(told(b, "lead")).toContain("#general (t2)");

    // A post into it opens it first, and it stays open: nothing settles it again by itself.
    const r = b.post({ author: "lead", thread: "room", body: "one more thing", wake: [] });
    expect(r.thread).toBe(3);
    expect(types(b).slice(-2)).toEqual(["thread_reopened", "posted"]);
    expect(archived(b, "room")).toBe(false);
    expect(told(b, "lead")).toContain("#room (t3)");
  });

  it("a question for the human holds it open; the human's answer archives it; a later post of the human's opens it again", async () => {
    const b = board();
    fake.enqueueFor("You are @lead,", { text: "shipping" }, { text: "noted" });
    b.post({ author: "lead", thread: "room", body: "ship?", wake: ["human"] });
    await b.retire("w1", "lead");
    expect(archived(b, "room")).toBe(false);

    b.post({ author: "human", thread: "room", body: "ship", wake: ["lead"] });
    expect(archived(b, "room")).toBe(true);
    expect(types(b).slice(-2)).toEqual(["posted", "thread_archived"]);
    await until(() => settles(b, "lead") === 1, "the lead's run for the answer");

    b.post({ author: "human", thread: "room", body: "and one more thing", wake: ["lead"] });
    expect(types(b).slice(-2)).toEqual(["thread_reopened", "posted"]);
    expect(archived(b, "room")).toBe(false);
    await until(() => settles(b, "lead") === 2, "the lead's second run");
    expect(archived(b, "room")).toBe(false);
  });

  it("stays open while a worker in it is active, and #main and #general are never archived", async () => {
    const b = board();
    store.appendBoard(b.id, [{ type: "thread_participants_added", thread: 3, handles: ["w2"] }]);
    b.post({ author: "lead", thread: "general", body: "all of you", wake: ["w1", "w2"] });
    b.post({ author: "lead", thread: "main", body: "noted", wake: [] });
    fake.enqueueFor("You are @w1,", { text: "ok" });
    fake.enqueueFor("You are @w2,", { text: "ok" });
    await until(() => settles(b, "w1") === 1 && settles(b, "w2") === 1, "both runs");

    await b.retire("w1", "lead");
    expect(archived(b, "room")).toBe(false);
    await b.retire("w2", "lead");
    expect(archived(b, "room")).toBe(true);
    expect([archived(b, "main"), archived(b, "general")]).toEqual([false, false]);
    expect(types(b).filter((t) => t === "thread_archived")).toHaveLength(1);
  });

  it("a member of an archived thread still runs a command", async () => {
    const b = board();
    await b.retire("w1", "lead");
    expect(archived(b, "room")).toBe(true);
    fake.enqueueFor("You are @lead,", { toolCalls: [call("c1", "shell", { command: "echo RAN-AFTER-ARCHIVE" })] }, { text: "done" });
    b.post({ author: "human", thread: "main", body: "run it", wake: ["lead"] });
    await until(() => settles(b, "lead") === 1, "the lead's run");
    const results = store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "tool_result" ? [t.event] : []));
    expect(results).toHaveLength(1);
    expect(results[0]!.is_error).toBe(false);
    expect(JSON.stringify(results[0]!.content)).toContain("RAN-AFTER-ARCHIVE");
    expect(archived(b, "room")).toBe(true);
  });
});
