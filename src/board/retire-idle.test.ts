/**
 * Part 8a, E. The idle retire, with the window shortened through the hub's options: a quiet worker
 * is retired by the system, "idle", and so is one whose hold is lifted; a worker that something
 * holds is not (a run, pending work, a wait of its own, an active worker it owns, a running job, a
 * post of its own that its reviewer has not finished, an alert it has not answered, a client
 * following its trace); a lead never is. The daemon driver against the fake model, a real job engine.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

const WINDOW = 400;

let root: string;
let fake: FakeModel;
const opened: { hub: BoardHub; store: BoardStore }[] = [];
const releases: (() => void)[] = [];

beforeEach(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "retire-idle-")));
  fake = await startFakeModel();
});

afterEach(async () => {
  for (const release of releases.splice(0)) release();
  for (const { hub, store } of opened.splice(0)) {
    await hub.interruptAll();
    await hub.jobs.close("system", "the test is over");
    hub.closeAll();
    store.close();
  }
  await fake.close();
  rmSync(root, { recursive: true, force: true });
});

/** A hub whose workers are idle after `WINDOW` ms, checked as often; started, so its check runs. */
function openHub(name: string, wakeDelayMs = 0): { hub: BoardHub; store: BoardStore; work: string } {
  const paths = statePaths(join(root, name));
  mkdirSync(paths.stateDir, { recursive: true });
  const work = join(root, `${name}-work`);
  mkdirSync(work);
  const store = BoardStore.open(paths.db);
  const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
  // The window, shortened through a spread, so that this file also typechecks against a hub without the option.
  const idle: object = { idleRetireMs: WINDOW };
  const hub = new BoardHub({
    ...idle,
    store,
    paths,
    logMessage: () => {},
    agentWakeDelayMs: wakeDelayMs,
    agentWakeDelayMaxMs: wakeDelayMs,
    resolveModel: (id) => ({ ...model, id: id ?? model.id }),
    modelTier: (id) => (id.includes("tiny") ? 0 : id.includes("small") ? 1 : 2),
  });
  hub.startAll();
  opened.push({ hub, store });
  return { hub, store, work };
}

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
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const status = (b: BoardRuntime, h: string) => b.members().find((m) => m.handle === h)!.status;
const retired = (b: BoardRuntime, h: string): boolean => status(b, h).state === "retired";
const inRun = (b: BoardRuntime, h: string): boolean => status(b, h).state === "working" && fake.requests.some((r) => JSON.stringify(r.body.messages[0]).includes(`You are @${h},`));

/** A board with a lead and a quiet worker `q`, whose idle retire shows the window has passed. */
function board(hub: BoardHub, work: string): BoardRuntime {
  const b = hub.create({ cwd: work, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator" });
  b.addMember({ handle: "q", permission: "worker", owner: "lead" });
  return b;
}

/** Waits until `q` is retired, then three windows more: every hold below has been checked several times. */
async function windowPassed(b: BoardRuntime): Promise<void> {
  await until(() => retired(b, "q"), "the quiet worker's idle retire");
  await sleep(3 * WINDOW);
}

describe("E. the idle retire", () => {
  it("retires a quiet worker as the system, idle, with its note, and never a lead", async () => {
    const { hub, work } = openHub("quiet");
    const b = board(hub, work);
    await windowPassed(b);
    expect(status(b, "q")).toMatchObject({ state: "retired", by: "system", reason: "idle" });
    expect(b.posts().filter((p) => p.author === "system").map((p) => [p.thread, p.body, p.wake])).toEqual([[2, "retired @q · idle 0.4s", []]]);
    expect(status(b, "lead").state).toBe("waiting");
  });

  it("keeps a worker in a run, one with an active worker of its own, and one with a running job, until that ends", async () => {
    const { hub, work } = openHub("held");
    const b = board(hub, work);
    // In a run.
    const run = gate();
    fake.enqueueFor("You are @busy,", { text: "done at last", hold: run.hold });
    b.addMember({ handle: "busy", permission: "worker", owner: "lead" });
    b.post({ author: "lead", thread: "general", body: "go", wake: ["busy"] });
    // An active worker of its own (which is in a run itself).
    const kid = gate();
    fake.enqueueFor("You are @kid,", { text: "kid done", hold: kid.hold });
    b.addMember({ handle: "par", permission: "worker", owner: "lead" });
    b.addMember({ handle: "kid", permission: "worker", owner: "par", model: "fake/small" });
    b.post({ author: "human", thread: "general", body: "go", wake: ["kid"] });
    // A running job.
    b.addMember({ handle: "jobber", permission: "worker", owner: "lead" });
    const scope = b.jobScope("jobber");
    const job = scope.engine.start({ scope: scope.scope, book: scope.book, owner: "jobber", command: "sleep 300", cwd: work, foreground: false }).job;
    await until(() => inRun(b, "busy") && inRun(b, "kid"), "both runs");

    await windowPassed(b);
    expect([retired(b, "busy"), retired(b, "par"), retired(b, "kid"), retired(b, "jobber"), retired(b, "lead")]).toEqual([false, false, false, false, false]);

    // Each hold lifted, the worker goes once it has been quiet for the window. The stopped job's end
    // is told to its owner, which runs for it first.
    fake.enqueueFor("You are @jobber,", { text: "noted" });
    run.release();
    kid.release();
    await b.stopJob("lead", job.id, "the test is done with it");
    await until(() => ["busy", "par", "kid", "jobber"].every((h) => retired(b, h)), "the four idle retires");
    for (const h of ["busy", "par", "kid", "jobber"]) expect(status(b, h)).toMatchObject({ by: "system", reason: "idle" });
    expect(status(b, "lead").state).toBe("waiting");
  });

  it("keeps a builder while its reviewer has not finished with its post, then retires both", async () => {
    const { hub, work } = openHub("pair");
    const b = board(hub, work);
    const review = gate();
    fake.enqueueFor("You are @reviewer,", { text: "looks fine", hold: review.hold });
    b.addMember({ handle: "builder", permission: "worker", owner: "lead" });
    b.addMember({ handle: "reviewer", permission: "worker", owner: "lead" });
    b.post({ author: "builder", thread: "general", body: "please review my change", wake: ["reviewer"] });
    await until(() => inRun(b, "reviewer"), "the review run");

    await windowPassed(b);
    expect([retired(b, "builder"), retired(b, "reviewer")]).toEqual([false, false]);

    // The review's run settles: its cursor passes the post, and nothing holds either any more.
    review.release();
    await until(() => retired(b, "builder") && retired(b, "reviewer"), "both idle retires");
  });

  it("keeps a worker with a wait of its own, one with an alert it has not answered, and one whose trace a client follows", async () => {
    const { hub, store, work } = openHub("more");
    const b = board(hub, work);
    // A wait of its own, on a worker below a retired one: no active worker of its own holds it.
    b.addMember({ handle: "own", permission: "worker", owner: "lead" });
    b.addMember({ handle: "mid", permission: "worker", owner: "own", model: "fake/small" });
    b.addMember({ handle: "g", permission: "worker", owner: "mid", model: "fake/tiny" });
    store.appendBoard(b.id, [{ type: "member_retired", handle: "mid", by: "own", reason: "done" }]);
    const g = gate();
    fake.enqueueFor("You are @g,", { text: "g done", hold: g.hold });
    b.post({ author: "human", thread: "general", body: "go", wake: ["g"] });
    await until(() => inRun(b, "g"), "g's run");
    await b.pass("own", { members: ["g"] });
    expect(b.fold.waits.get("own")?.members).toEqual(["g"]);
    // An alert it has not answered: it ran for it, and posted nothing in that thread since.
    fake.enqueueFor("You are @alerted,", { text: "noted" });
    b.addMember({ handle: "alerted", permission: "worker", owner: "lead" });
    b.post({ author: "system", thread: "general", body: "[health] @x run 1 failed: boom", wake: ["alerted"] });
    await until(() => store.traceEnvelopes(b.id, "alerted").some((t) => t.event.type === "run_settled"), "the alerted worker's run");
    // A client follows its trace.
    b.addMember({ handle: "watched", permission: "worker", owner: "lead" });
    const unfollow = (b as BoardRuntime & { follow(handle: string): () => void }).follow("watched");

    await windowPassed(b);
    expect([retired(b, "own"), retired(b, "alerted"), retired(b, "watched")]).toEqual([false, false, false]);

    // The follower goes: so does the worker. Answering the alert in its thread lifts that hold too.
    unfollow();
    await until(() => retired(b, "watched"), "the idle retire of the worker nobody follows");
    b.post({ author: "alerted", thread: "general", body: "seen, nothing to do", wake: [] });
    await until(() => retired(b, "alerted"), "the idle retire of the worker that answered");
    expect(retired(b, "own")).toBe(false);
  });

  it("keeps a worker whose wake is pending", async () => {
    // Posts by agents wake after a delay; here a long one, so the wake stays pending.
    const { hub, work } = openHub("pending", 60_000);
    const b = board(hub, work);
    b.addMember({ handle: "pend", permission: "worker", owner: "lead" });
    b.post({ author: "lead", thread: "general", body: "when you can", wake: ["pend"] });
    await windowPassed(b);
    expect(status(b, "pend").state).toBe("waiting");
  });

  it("keeps a worker that an open later post wakes, so the post is made, and retires it once the post is cancelled", async () => {
    const { hub, work } = openHub("later");
    const b = board(hub, work);
    b.addMember({ handle: "due", permission: "worker", owner: "lead" });
    b.addMember({ handle: "daily", permission: "worker", owner: "lead" });
    const once = b.later({ by: "human", thread: "general", body: "start the report", wake: ["due"], dueMs: Date.now() + 60 * 60_000 });
    const every = b.later({ by: "human", thread: "general", body: "the daily check", wake: ["daily"], dueMs: Date.now() + 60 * 60_000, everyMs: 24 * 60 * 60_000 });

    await windowPassed(b);
    expect([retired(b, "due"), retired(b, "daily")]).toEqual([false, false]);
    expect(b.fold.laters.size).toBe(2); // neither was cancelled for a retired member

    // With the post gone, nothing holds the worker any more.
    b.cancelLater("human", once.later);
    b.cancelLater("human", every.later);
    await until(() => retired(b, "due") && retired(b, "daily"), "the idle retires after the later posts were cancelled");
    expect(status(b, "due")).toMatchObject({ by: "system", reason: "idle" });
  });
});
