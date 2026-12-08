/**
 * The wake guard (A): workers that keep waking each other in one thread. At the tenth worker post
 * in a row there that wakes someone, with no post by the human, a lead or the system in between, a
 * system post in that thread wakes the authors' lead, and only it. A worker post that wakes nobody
 * neither counts nor breaks the run; the notice itself ends it, so a loop that goes on tells the
 * lead again at the next ten. Nobody is told when the first orchestrator up the author's owner chain
 * is retired or there is none, and the next waking post is checked again.
 *
 * Posts by agents never start a run on these hubs (their delay is ten minutes), so the workers
 * stay idle however often they are woken; the notice, a system post, starts the lead's run at once.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { PostView } from "../proto/board.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;

const NOTICE =
  "[wake-guard] 10 agent-to-agent wakes in a row in #general with no post from the lead or the human. @lead: check whether this exchange is converging; any post of yours here resets the count.";

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-wake-guard-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  // Every notice starts a run of the lead: it reads it and stops.
  fake.enqueueFor("You are @lead", ...Array.from({ length: 12 }, () => ({ text: "noted" })));
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  hub = new BoardHub({
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    agentWakeDelayMs: 600_000,
    agentWakeDelayMaxMs: 600_000,
  });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

/** A board with a lead and the workers `handles`, which the lead owns. */
function board(handles = ["w1", "w2"]): BoardRuntime {
  const b = hub.create({ cwd: work });
  for (const h of handles) b.addMember({ handle: h, permission: "worker", owner: "lead" });
  return b;
}

/** `n` posts in #general, each by the next of `who` in turn, waking the one after it. */
function volley(b: BoardRuntime, n: number, who = ["w1", "w2"]): void {
  for (let i = 0; i < n; i++) {
    b.post({ author: who[i % who.length]!, thread: "general", body: `again ${i}`, wake: [who[(i + 1) % who.length]!] });
  }
}

const notices = (b: BoardRuntime): PostView[] => b.fold.posts.filter((p) => p.author === "system" && p.body.startsWith("[wake-guard]"));
const general = (b: BoardRuntime): number => b.resolveThread("general").id;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 10_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}
/** The texts of the `wake` context rows of `handle`'s runs. */
const wakes = (b: BoardRuntime, handle: string): string[] =>
  store.traceEnvelopes(b.id, handle).flatMap((t) => (t.event.type === "context" && t.event.kind === "wake" ? [t.event.text] : []));

describe("the wake guard (A)", () => {
  it("tells the lead once, at the tenth waking worker post in a row, by a system post in that thread that wakes only the lead", async () => {
    const b = board();
    volley(b, 9);
    expect(notices(b)).toEqual([]);
    volley(b, 1);
    const [notice, ...more] = notices(b);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ author: "system", kind: "system", thread: general(b), wake: ["lead"] });
    // It comes right after the tenth post.
    expect(b.fold.posts.at(-1)!.seq).toBe(notice!.seq);
    expect(b.fold.posts.at(-2)!.body).toBe("again 0");
    expect(notice!.body).toBe(NOTICE);
    // A system post: the lead's run starts at once, given the notice whole.
    await until(() => wakes(b, "lead").some((w) => w.includes(notice!.body)), "the lead's run with the notice");
    expect(wakes(b, "w1")).toEqual([]);
    expect(wakes(b, "w2")).toEqual([]);
  });

  it("does not count a worker post that wakes nobody, and is not broken by one", () => {
    const b = board();
    b.post({ author: "w1", thread: "general", body: "a note", wake: [] });
    volley(b, 5);
    b.post({ author: "w2", thread: "general", body: "another note", wake: [] });
    volley(b, 4);
    expect(notices(b)).toEqual([]);
    volley(b, 1);
    expect(notices(b)).toHaveLength(1);
  });

  it("is broken by a post of the lead, of the human and of the system", () => {
    const b = board();
    volley(b, 9);
    b.post({ author: "lead", thread: "general", body: "carry on", wake: [] });
    volley(b, 9);
    b.post({ author: "human", thread: "general", body: "and on", wake: [] });
    volley(b, 9);
    b.post({ author: "system", thread: "general", body: "[note] a system post", wake: [] });
    volley(b, 9);
    expect(notices(b)).toEqual([]);
    volley(b, 1);
    expect(notices(b)).toHaveLength(1);
  });

  it("tells the lead again at the next ten when the loop goes on", () => {
    const b = board();
    volley(b, 19);
    expect(notices(b)).toHaveLength(1);
    volley(b, 1);
    expect(notices(b)).toHaveLength(2);
    volley(b, 10);
    expect(notices(b)).toHaveLength(3);
    // Each notice follows a tenth post: ten waking worker posts lie between two notices.
    const seqs = notices(b).map((p) => p.seq);
    for (const [from, to] of [[0, seqs[0]!], [seqs[0]!, seqs[1]!], [seqs[1]!, seqs[2]!]] as const) {
      expect(b.fold.posts.filter((p) => p.seq > from && p.seq < to && p.author !== "system").length).toBe(10);
    }
  });

  it("tells nobody when the lead is retired", () => {
    const b = board();
    // A retire through the board takes the lead's workers with it, and a new member needs an active
    // owner: only the log can hold a retired lead whose workers still post.
    store.appendBoard(b.id, [{ type: "member_retired", handle: "lead", by: "human", reason: "done" }]);
    expect(b.fold.members.get("lead")?.retired).not.toBeNull();
    volley(b, 25);
    expect(notices(b)).toEqual([]);
  });

  it("checks again at the next waking post when the tenth was by a worker with no lead", () => {
    const b = board(["w1"]);
    // Added by the human: no orchestrator up its owner chain.
    b.addMember({ handle: "solo", permission: "worker" });
    // w1, solo, w1, …: the tenth post is solo's, and nobody is told.
    volley(b, 10, ["w1", "solo"]);
    expect(b.fold.posts.at(-1)!.author).toBe("solo");
    expect(notices(b)).toEqual([]);
    // The eleventh is w1's, whose lead is told.
    volley(b, 1, ["w1", "solo"]);
    const [notice, ...more] = notices(b);
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ author: "system", thread: general(b), wake: ["lead"] });
  });
});
