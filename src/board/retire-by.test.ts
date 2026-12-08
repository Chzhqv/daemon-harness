/**
 * Part 8a, C and F. The retire by an owner or the human: who may retire whom, the subtree deepest
 * first, a working member stopped at once ("killed"), and the note. A job that ends after its owner
 * retired goes to the first active member up the owner chain. The fake model, a real job engine.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardEvent } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
const releases: (() => void)[] = [];

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-by-")));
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
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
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

/** A model call that does not answer until the test is over. */
function held(): Promise<void> {
  return new Promise<void>((resolve) => releases.push(resolve));
}

const events = (b: BoardRuntime): BoardEvent[] => store.boardEnvelopes(b.id).map((e) => e.event);
const status = (b: BoardRuntime, h: string) => b.members().find((m) => m.handle === h)!.status;
const notes = (b: BoardRuntime) => b.posts({ limit: 500 }).filter((p) => p.author === "system").map((p) => ({ thread: p.thread, body: p.body, wake: p.wake }));

/** A board with a lead, w1 (the lead's) with w2 below it, and w3 (the lead's). */
function board(): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  b.addMember({ handle: "w2", permission: "worker", owner: "w1", model: "fake/small" });
  b.addMember({ handle: "w3", permission: "worker", owner: "lead" });
  return b;
}

describe("C. the retire by an owner or the human", () => {
  it("refuses a member that does not own the target, takes the subtree deepest first, and says so once", async () => {
    const b = board();
    await expect(b.retire("w1", "w3")).rejects.toThrow(/^@w3 does not own @w1 and cannot retire it$/);
    await expect(b.retire("w2", "w3")).rejects.toThrow(/does not own/);
    await expect(b.retire("lead", "w1")).rejects.toThrow(/^@w1 cannot retire @lead: only the human retires a lead$/);
    expect(events(b).filter((e) => e.type === "member_retired")).toEqual([]);

    // The owner retires w1, and w2 goes with it, first.
    expect(await b.retire("w1", "lead")).toEqual(["w2", "w1"]);
    expect(events(b).filter((e) => e.type === "member_retired")).toEqual([
      { type: "member_retired", handle: "w2", by: "lead", reason: "done" },
      { type: "member_retired", handle: "w1", by: "lead", reason: "done" },
    ]);
    // One note, in the thread of w1's newest post (it has none: #general), waking nobody.
    expect(notes(b)).toEqual([{ thread: 2, body: "retired @w1 · by @lead (+1 worker)", wake: [] }]);
    // Retired is final: a second retire does nothing and says nothing.
    expect(await b.retire("w1", "lead")).toEqual([]);
    expect(notes(b)).toHaveLength(1);
  });

  it("stops a member in a run at once, records killed, and the human retires a lead too", async () => {
    const b = board();
    fake.enqueueFor("You are @w3", { text: "never answered", hold: held() });
    b.post({ author: "lead", thread: "general", body: "go", wake: ["w3"] });
    await until(() => status(b, "w3").state === "working" && fake.requests.some((r) => JSON.stringify(r.body.messages[0]).includes("You are @w3")), "w3 in a model call");

    const t0 = Date.now();
    expect(await b.retire("w3", "human")).toEqual(["w3"]);
    expect(Date.now() - t0, "stopped at once, with no grace for the run").toBeLessThan(5_000);
    // Its trace is whole before the retire returns: the run settled, interrupted.
    expect(store.traceEnvelopes(b.id, "w3").at(-1)!.event).toMatchObject({ type: "run_settled", reason: "interrupted" });
    expect(status(b, "w3")).toMatchObject({ state: "retired", by: "human", reason: "killed" });
    expect(notes(b).at(-1)).toEqual({ thread: 2, body: "retired @w3 · by @human · aborted", wake: [] });

    // The human may retire a lead; its workers go with it. Its note goes where it last spoke: #main.
    b.post({ author: "lead", thread: "main", body: "on it", wake: [] });
    expect(await b.retire("lead", "human")).toEqual(["w2", "w1", "lead"]);
    expect(notes(b).at(-1)).toEqual({ thread: 1, body: "retired @lead · by @human (+2 workers)", wake: [] });
  });
});

describe("F. a job that ends after its owner retired", () => {
  it("goes to the first active member up the owner chain, past a retired one between them", async () => {
    const b = board();
    fake.enqueueFor("You are @lead", { text: "noted" });
    const gate = join(root, "go");
    const scope = b.jobScope("w2");
    const job = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w2", command: `while [ ! -e ${gate} ]; do sleep 0.05; done; echo finished`, cwd: work, foreground: false }).job;
    // The retire is written, and the job ends by itself before anything stops it.
    store.appendBoard(b.id, [
      { type: "member_retired", handle: "w2", by: "lead", reason: "done" },
      { type: "member_retired", handle: "w1", by: "lead", reason: "done" },
    ]);
    writeFileSync(gate, "");

    await until(() => events(b).some((e) => e.type === "job_ended"), "the job's end");
    expect(events(b).find((e) => e.type === "job_ended")).toMatchObject({ job: job.id, ended: "exited", exit_code: 0, owed: ["w2", "lead"] });
    // The lead is woken by it, and is told whose job it was.
    await until(() => store.traceEnvelopes(b.id, "lead").some((t) => t.event.type === "run_settled"), "the lead's run");
    const told = store.traceEnvelopes(b.id, "lead").flatMap((t) => (t.event.type === "context" && t.event.text.startsWith(`Job j${job.id} has ended`) ? [t.event.text] : []));
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("which @w2 started; @w2 is retired, so its end comes to you");
    expect(told[0]).toContain("finished");
  });

  it("tells nobody else of a job stopped with its member", async () => {
    const b = board();
    const scope = b.jobScope("w2");
    const job = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "w2", command: "sleep 300", cwd: work, foreground: false }).job;
    await b.retire("w1", "lead");
    expect(events(b).find((e) => e.type === "job_ended")).toMatchObject({ job: job.id, ended: "stopped", stopped_by: "lead", owed: ["w2"] });
    expect(status(b, "lead").state).toBe("waiting");
    expect(store.traceEnvelopes(b.id, "lead")).toEqual([]);
  });
});
