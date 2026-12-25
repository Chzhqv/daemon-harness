/**
 * What holds new runs back: a board's budget over the recorded cost of its runs, and the cap on runs
 * at once over every board. Neither loses a post: what was held back runs once it may.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel, type ScriptedTurn } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { LimitsConfig } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
/** Read by the hub at each use, as the config is. */
let limits: LimitsConfig;

function openHub(own = true): BoardHub {
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    ...(own ? { limits, resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }) } : {}),
  });
}

const quiet = (ms = 200): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const settled = (b: BoardRuntime, h: string): number => store.traceEnvelopes(b.id, h).filter((t) => t.event.type === "run_settled").length;
const wakes = (b: BoardRuntime, h: string): string[] => store.traceEnvelopes(b.id, h).flatMap((t) => (t.event.type === "context" && t.event.kind === "wake" ? [t.event.text] : []));
const notices = (b: BoardRuntime): string[] => b.posts({ limit: 100 }).filter((p) => p.body.startsWith("[budget]")).map((p) => p.body);
const tell = (b: BoardRuntime, h: string, body: string): void => void b.post({ author: "human", thread: "general", body, wake: [h] });
/** A turn that costs `usd`. */
const paid = (usd: number, text = "done"): ScriptedTurn => ({ text, usage: { prompt_tokens: 10, completion_tokens: 5, cost: usd } });
/** A turn that lasts until `open` is called. */
function gate(): { turn: ScriptedTurn; open: () => void } {
  let open = (): void => {};
  const hold = new Promise<void>((r) => (open = r));
  return { turn: { text: "done", hold }, open };
}
function board(...handles: string[]): BoardRuntime {
  const b = hub.create({ cwd: root, lead: false });
  for (const h of handles) b.addMember({ handle: h, permission: "worker" });
  return b;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-limits-"));
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  limits = {};
  hub = openHub();
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("a board's budget", () => {
  it("holds new runs once it is spent, tells the human once, and runs the held posts when it is raised", async () => {
    const b = board("w1");
    b.setBudget("human", 1_000_000);
    fake.enqueue(paid(0.6), paid(0.6), paid(0.1));
    tell(b, "w1", "first");
    await until(() => settled(b, "w1") === 1, "the first run");
    expect(b.info().budget).toEqual({ limit_usd_micros: 1_000_000, spent_usd_micros: 600_000, held: false, waiting: 0 });
    tell(b, "w1", "second");
    await until(() => settled(b, "w1") === 2, "the second run");
    // Spent, but nothing is held back yet, so nobody is told.
    expect(b.info().budget).toMatchObject({ spent_usd_micros: 1_200_000, held: true });
    expect(notices(b)).toEqual([]);

    tell(b, "w1", "third");
    tell(b, "w1", "fourth");
    await until(() => notices(b).length === 1, "the notice");
    await quiet();
    expect(settled(b, "w1")).toBe(2);
    expect(notices(b)).toEqual([expect.stringMatching(/cost \$1\.20 .*budget of \$1\.00[\s\S]*`daemon board budget b1 <usd>`/)]);
    expect(b.posts({ limit: 100 }).at(-1)).toMatchObject({ author: "system", wake: ["human"] });
    // Nothing is still to come on such a board: `board wait` must not wait for it.
    expect(b.info()).toMatchObject({ working: 0, due: 0, budget: { waiting: 1 } });

    b.setBudget("human", 5_000_000);
    await until(() => settled(b, "w1") === 3, "the held run");
    expect(wakes(b, "w1")[2]).toMatch(/third[\s\S]*fourth/);
    expect(b.info().budget).toMatchObject({ spent_usd_micros: 1_300_000, held: false });
    expect(b.info().budget!.spent_usd_micros).toBe(b.ledger().total.cost_usd_micros);
  });

  it("is in the recap's state: waits for you at the notice, on hold when a post answered it, and neither once it is raised", async () => {
    const now = (b: BoardRuntime): string | undefined => b.recap(0)?.state;
    const spend = async (): Promise<BoardRuntime> => {
      const b = board("w1");
      b.setBudget("human", 1_000_000);
      fake.enqueue(paid(1.2));
      tell(b, "w1", "first");
      await until(() => settled(b, "w1") === 1 && b.info().working === 0, "the first run");
      expect(now(b)).toBe("finished");
      tell(b, "w1", "second");
      await until(() => notices(b).length === 1, "the notice");
      await quiet();
      // The notice woke the human, and a run is held back.
      expect(b.info()).toMatchObject({ working: 0, due: 0, budget: { held: true, waiting: 1 } });
      expect(now(b)).toBe("waits for you");
      return b;
    };

    // Answered with a post in the notice's thread: nothing waits for the human, and the run is still held.
    const posted = await spend();
    posted.post({ author: "human", thread: "main", body: "I will look at it tomorrow", wake: [] });
    expect(posted.info()).toMatchObject({ working: 0, due: 0, budget: { held: true, waiting: 1 } });
    expect(now(posted)).toBe("on hold");

    // Answered with a budget: the notice no longer waits, and the held run starts and ends.
    const raised = await spend();
    fake.enqueue(paid(0.1));
    raised.setBudget("human", 5_000_000);
    await until(() => settled(raised, "w1") === 2 && raised.info().working === 0, "the held run");
    expect(now(raised)).toBe("finished");
  });

  it("lets a run that is under way end, though the board passes its budget meanwhile", async () => {
    const b = board("w1", "w2");
    b.setBudget("human", 500_000);
    const g = gate();
    fake.enqueueFor("You are @w1", g.turn);
    fake.enqueueFor("You are @w2", paid(0.7));
    tell(b, "w1", "long");
    tell(b, "w2", "dear");
    await until(() => settled(b, "w2") === 1, "the dear run");
    expect(b.info()).toMatchObject({ working: 1, budget: { held: true } });
    g.open();
    await until(() => settled(b, "w1") === 1, "the long run");
    expect(store.traceEnvelopes(b.id, "w1").at(-1)!.event).toMatchObject({ type: "run_settled", reason: "done" });
  });

  it("still holds after a restart, tells nobody twice, and goes on when the budget is removed", async () => {
    let b = board("w1");
    b.setBudget("human", 100_000);
    fake.enqueue(paid(0.2), paid(0.1));
    tell(b, "w1", "first");
    await until(() => settled(b, "w1") === 1, "the first run");
    tell(b, "w1", "held");
    await until(() => notices(b).length === 1, "the notice");
    hub.closeAll();
    hub = openHub();
    hub.loadAll();
    hub.startAll();
    b = hub.get(b.id);
    await quiet();
    expect(settled(b, "w1")).toBe(1);
    expect(notices(b)).toHaveLength(1);
    expect(b.info().budget).toMatchObject({ spent_usd_micros: 200_000, held: true });
    b.setBudget("human", null);
    await until(() => settled(b, "w1") === 2, "the held run");
    expect(wakes(b, "w1")[1]).toMatch(/held/);
    expect(b.info().budget).toBeNull();
  });

  it("is the config's default for a board with none of its own, and one the human removed stays removed", async () => {
    limits.boardBudgetMicros = 300_000;
    const [a, b] = [board("w1"), board("w1")];
    b.setBudget("human", null);
    fake.enqueue(paid(0.4), paid(0.4), paid(0.4));
    for (const x of [a, b]) {
      tell(x, "w1", "first");
      await until(() => settled(x, "w1") === 1, "a first run");
      tell(x, "w1", "second");
    }
    await until(() => settled(b, "w1") === 2, "the second run of the board without a budget");
    await until(() => notices(a).length === 1, "the notice of the other");
    expect(settled(a, "w1")).toBe(1);
    // A higher default is taken up the next time the board looks for work.
    limits.boardBudgetMicros = 900_000;
    fake.enqueue(paid(0.1));
    a.schedule();
    await until(() => settled(a, "w1") === 2, "the held run");
  });

  it("is not looked up for an archived board, and cannot be set on one", async () => {
    const b = board("w1");
    b.setBudget("human", 100_000);
    await b.archive("human");
    expect(b.info().budget).toBeNull();
    expect(() => b.setBudget("human", 1)).toThrow(/archived/);
  });
});

describe("the cap on runs at once", () => {
  it("starts no more than `max_runs` over every board, and gives each slot to who has waited longest", async () => {
    limits.maxRuns = 2;
    const [a, b] = [board("a1", "a2", "a3"), board("b1")];
    const gates = new Map(["a1", "a2", "b1", "a3"].map((h) => [h, gate()]));
    for (const [h, g] of gates) fake.enqueueFor(`You are @${h}`, g.turn);
    const working = (): string[] => [a, b].flatMap((x) => x.members().filter((m) => m.status.state === "working").map((m) => m.handle));
    for (const [x, h] of [[a, "a1"], [a, "a2"], [b, "b1"], [a, "a3"]] as const) {
      tell(x, h, "go");
      await quiet(20);
    }
    expect(working()).toEqual(["a1", "a2"]);
    expect(hub.slots.waiting).toBe(2);
    expect(a.info().due).toBe(1); // a3 is still to run
    gates.get("a1")!.open();
    await until(() => working().includes("b1"), "b1, which waited longest");
    expect(working()).toEqual(["a2", "b1"]);
    gates.get("a2")!.open();
    await until(() => working().includes("a3"), "a3");
    for (const g of gates.values()) g.open();
    await until(() => settled(b, "b1") === 1 && settled(a, "a3") === 1, "the last runs");
    expect(hub.slots.waiting).toBe(0);
    expect([settled(a, "a1"), settled(a, "a2")]).toEqual([1, 1]);
  });

  it.each([
    ["is retired", (b: BoardRuntime) => b.retire("w2", "human")],
    ["is on a board that is archived", (b: BoardRuntime) => b.archive("human")],
  ])("passes over a member of the queue that %s", async (_what, gone) => {
    limits.maxRuns = 1;
    const [a, b, c] = [board("w1"), board("w2"), board("w3")];
    const g = gate();
    fake.enqueueFor("You are @w1", g.turn);
    fake.enqueueFor("You are @w3", { text: "done" });
    for (const [x, h] of [[a, "w1"], [b, "w2"], [c, "w3"]] as const) {
      tell(x, h, "go");
      await quiet(20);
    }
    expect(hub.slots.waiting).toBe(2);
    await gone(b);
    await quiet(20);
    expect(hub.slots.waiting).toBe(1);
    g.open();
    await until(() => settled(c, "w3") === 1, "the member behind it");
    expect(settled(b, "w2")).toBe(0);
  });

  it("keeps a lead's wait open while the worker it waits for has no slot", async () => {
    limits.maxRuns = 1;
    const b = board("w1", "w2");
    b.addMember({ handle: "lead", permission: "orchestrator" });
    const g = gate();
    fake.enqueueFor("You are @w1", g.turn);
    fake.enqueueFor("You are @w2", { text: "done" });
    fake.enqueueFor("You are @lead", { text: "done" });
    tell(b, "w1", "go");
    await quiet(20);
    tell(b, "w2", "go");
    await b.pass("lead", { members: ["w2"] });
    await quiet();
    expect(b.fold.waits.has("lead")).toBe(true);
    g.open();
    await until(() => settled(b, "lead") === 1, "the lead's wake");
    expect(settled(b, "w2")).toBe(1);
  });

  it("takes the config's change without a restart, and keeps the last limits while the config cannot be read", async () => {
    hub.closeAll();
    hub = openHub(false);
    const config = (max: number | string): Promise<void> =>
      writeFile(paths.configFile, `default_model = "fake/m"\n[providers.fake]\nurl = "${fake.url}"\n[limits]\nmax_runs = ${max}\n`);
    await mkdir(dirname(paths.configFile), { recursive: true });
    await config(1);
    const b = board("w1", "w2");
    const [g1, g2] = [gate(), gate()];
    fake.enqueueFor("You are @w1", g1.turn);
    fake.enqueueFor("You are @w2", g2.turn);
    tell(b, "w1", "go");
    await until(() => b.working === 1, "the first run");
    await config("= broken");
    tell(b, "w2", "go");
    await quiet(50);
    expect(b.working).toBe(1);
    await config(2);
    hub.slots.freed(); // what the check of every 30 s does
    await until(() => b.working === 2, "the second run");
    g1.open();
    g2.open();
    await until(() => settled(b, "w1") === 1 && settled(b, "w2") === 1, "both runs");
  });
});
