/**
 * Part 8c, C, D and I. Who pins, unpins and supersedes what. The reference's rules: only the lead
 * and the human pin or unpin; a superseded post is not pinned, unpinned or superseded again; a
 * missing post is refused; a worker supersedes only its own posts, never one the human pinned. The
 * user's rule B: what the human wrote or pinned, only the human supersedes or unpins, and the lead
 * is told to ask the human. After a restart the fold, rebuilt from the log, refuses the same.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardError } from "./errors.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let paths: StatePaths;
let store: BoardStore;
let hub: BoardHub;

const model: ResolvedModel = { id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" };
const openHub = (s: BoardStore): BoardHub =>
  new BoardHub({ ...NO_WAKE_DELAY, store: s, paths, logMessage: () => {}, resolveModel: (id) => ({ ...model, id: id ?? model.id }), modelTier: () => 2 });

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), "dossier-rules-")));
  paths = statePaths(join(root, "home"));
  mkdirSync(paths.stateDir, { recursive: true });
  store = BoardStore.open(paths.db);
  hub = openHub(store);
});

afterEach(() => {
  hub.closeAll();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

/** A board with a lead and two workers; nobody is woken by any post here, so nothing runs. */
function board(): BoardRuntime {
  const b = hub.create({ cwd: root, lead: false });
  b.addMember({ handle: "lead", permission: "orchestrator", model: "fake/fake-model" });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead", model: "fake/fake-model" });
  b.addMember({ handle: "w2", permission: "worker", owner: "lead", model: "fake/fake-model" });
  return b;
}

/** A post in #general that wakes nobody; its seq. */
const say = (b: BoardRuntime, author: string, extra: { pinned?: boolean; supersedes?: number } = {}): number =>
  b.post({ author, thread: "general", body: `from @${author}`, wake: [], ...extra }).seq;

/** What `act` was refused with, as a member reads it; it must be refused, and must write nothing. */
function refused(b: BoardRuntime, act: () => unknown): string {
  const head = b.fold.head;
  try {
    act();
  } catch (err) {
    if (!(err instanceof BoardError)) throw err;
    expect(b.fold.head, "a refusal writes nothing").toBe(head);
    return `${err.code}: ${err.message}`;
  }
  throw new Error("it was not refused");
}

const dossier = (b: BoardRuntime): number[] => b.fold.dossier.map((p) => p.seq);
const ASK = 'ask the human (a post in #main that wakes ["human"])';

describe("C. refused, each with its text", () => {
  it("a worker's pin, as it posts and later", () => {
    const b = board();
    const own = say(b, "w1");
    expect(refused(b, () => say(b, "w1", { pinned: true }))).toBe("EPERM: only the lead or the human pins a post; ask your lead to pin it");
    expect(refused(b, () => b.pin("w1", own, true))).toBe("EPERM: only the lead or the human pins or unpins a post; ask your lead");
    const pinned = say(b, "lead", { pinned: true });
    expect(refused(b, () => b.pin("w1", pinned, false))).toBe("EPERM: only the lead or the human pins or unpins a post; ask your lead");
  });

  it("a worker's supersede of a post not its own, and of its own post the human pinned", () => {
    const b = board();
    const other = say(b, "w2");
    const leads = say(b, "lead");
    const humans = say(b, "human");
    for (const old of [other, leads, humans]) {
      const author = b.fold.postAt(old)!.author;
      expect(refused(b, () => say(b, "w1", { supersedes: old }))).toBe(`EPERM: a worker supersedes only its own posts, and #${old} is @${author}'s`);
    }
    const own = say(b, "w1");
    b.pin("human", own, true);
    expect(refused(b, () => say(b, "w1", { supersedes: own }))).toBe(`EPERM: the human pinned #${own}, so only the human supersedes or unpins it: tell your lead what changed`);
  });

  it("a supersede of a missing post, or of one already superseded", () => {
    const b = board();
    expect(refused(b, () => say(b, "lead", { supersedes: 999 }))).toBe("EINVALID: there is no post #999 on b1 to supersede");
    const old = say(b, "w1");
    const by = say(b, "w1", { supersedes: old });
    for (const who of ["w1", "lead", "human"]) {
      expect(refused(b, () => say(b, who, { supersedes: old }))).toBe(
        `EINVALID: #${old} was already superseded by #${by}, and a superseded post is not superseded again: supersede #${by} instead`,
      );
    }
  });

  it("a pin or an unpin of a superseded post, or of a missing one", () => {
    const b = board();
    const old = say(b, "lead", { pinned: true });
    const by = say(b, "lead", { supersedes: old });
    for (const who of ["lead", "human"]) {
      expect(refused(b, () => b.pin(who, old, true))).toBe(`EINVALID: #${old} was superseded by #${by}, and a superseded post is neither pinned nor unpinned: pin #${by} instead`);
      expect(refused(b, () => b.pin(who, old, false))).toBe(`EINVALID: #${old} was superseded by #${by}, and a superseded post is neither pinned nor unpinned`);
      expect(refused(b, () => b.pin(who, 999, true))).toBe("EINVALID: there is no post #999 on b1");
    }
  });

  it("rule B: the lead's supersede and unpin of a post the human wrote or pinned, with a refusal that says to ask the human", () => {
    const b = board();
    const wrote = say(b, "human", { pinned: true });
    const leadPinnedHumans = say(b, "human");
    b.pin("lead", leadPinnedHumans, true); // the lead may pin the human's post; the human still wrote it
    const humanPinnedLeads = say(b, "lead");
    b.pin("human", humanPinnedLeads, true);
    const humanPinnedWorkers = say(b, "w1");
    b.pin("human", humanPinnedWorkers, true);
    for (const seq of [wrote, leadPinnedHumans]) {
      const text = `EPERM: the human wrote #${seq}, so only the human supersedes or unpins it: ${ASK}`;
      expect(refused(b, () => say(b, "lead", { supersedes: seq }))).toBe(text);
      expect(refused(b, () => b.pin("lead", seq, false))).toBe(text);
    }
    for (const seq of [humanPinnedLeads, humanPinnedWorkers]) {
      const text = `EPERM: the human pinned #${seq}, so only the human supersedes or unpins it: ${ASK}`;
      expect(refused(b, () => say(b, "lead", { supersedes: seq }))).toBe(text);
      expect(refused(b, () => b.pin("lead", seq, false))).toBe(text);
    }
    expect(dossier(b)).toEqual([wrote, leadPinnedHumans, humanPinnedLeads, humanPinnedWorkers]);
  });
});

describe("D. allowed", () => {
  it("the lead supersedes and unpins a worker's post the human did not pin, and pins the human's post", () => {
    const b = board();
    const a = say(b, "w1");
    const c = say(b, "w2");
    b.pin("lead", a, true);
    b.pin("lead", c, true);
    const human = say(b, "human");
    b.pin("lead", human, true);
    expect(dossier(b)).toEqual([a, c, human]);
    expect(b.fold.humanPins.has(human)).toBe(false); // the pin is the lead's; the human still wrote the post
    const by = say(b, "lead", { supersedes: a, pinned: true });
    b.pin("lead", c, false);
    expect(dossier(b)).toEqual([human, by]);
    expect(b.fold.postAt(a)).toMatchObject({ pinned: false, superseded_by: by });
    expect(b.fold.postAt(c)?.pinned).toBe(false);
    // A worker supersedes its own post the lead pinned: it leaves the dossier.
    const own = say(b, "w2", { pinned: false });
    b.pin("lead", own, true);
    say(b, "w2", { supersedes: own });
    expect(dossier(b)).toEqual([human, by]);
  });

  it("the human supersedes and unpins any post, the human's own pins included", () => {
    const b = board();
    const leads = say(b, "lead", { pinned: true });
    const workers = say(b, "w1");
    b.pin("lead", workers, true);
    const humans = say(b, "human", { pinned: true });
    const other = say(b, "w2");
    b.pin("human", other, true);
    expect(dossier(b)).toEqual([leads, workers, humans, other]);
    const s1 = say(b, "human", { supersedes: leads });
    const s2 = say(b, "human", { supersedes: humans, pinned: true });
    b.pin("human", workers, false);
    b.pin("human", other, false);
    expect(dossier(b)).toEqual([s2]);
    expect([...b.fold.superseded]).toEqual([
      [leads, s1],
      [humans, s2],
    ]);
    expect([...b.fold.humanPins]).toEqual([s2]);
  });

  it("the human's pin of a post the lead pinned makes it the human's: the lead's unpin is then refused", () => {
    const b = board();
    const seq = say(b, "lead", { pinned: true });
    expect(b.fold.humanPins.has(seq)).toBe(false);
    b.pin("human", seq, true);
    expect(b.fold.humanPins.has(seq)).toBe(true);
    b.pin("lead", seq, true); // the lead's pin again leaves it the human's
    expect(refused(b, () => b.pin("lead", seq, false))).toBe(`EPERM: the human pinned #${seq}, so only the human supersedes or unpins it: ${ASK}`);
    expect(dossier(b)).toEqual([seq]);
  });
});

describe("I. after a daemon restart", () => {
  it("the dossier, the superseded posts and the human's pins are the same, and rule B still refuses the lead", () => {
    const b = board();
    const leads = say(b, "lead", { pinned: true });
    const humans = say(b, "human", { pinned: true });
    const workers = say(b, "w1");
    b.pin("human", workers, true);
    const replaced = say(b, "w2");
    b.pin("lead", replaced, true);
    const by = say(b, "w2", { supersedes: replaced });
    const unpinned = say(b, "lead", { pinned: true });
    b.pin("lead", unpinned, false);
    const before = {
      dossier: dossier(b),
      superseded: [...b.fold.superseded],
      human: [...b.fold.humanPins].sort((x, y) => x - y),
      posts: b.fold.posts.map((p) => [p.seq, p.pinned, p.supersedes, p.superseded_by]),
    };
    expect(before.dossier).toEqual([leads, humans, workers]);
    expect(before.superseded).toEqual([[replaced, by]]);
    expect(before.human).toEqual([humans, workers]);

    hub.closeAll();
    store.close();
    store = BoardStore.open(paths.db);
    hub = openHub(store);
    expect(hub.loadAll()).toMatchObject({ boards: 1 });
    const again = hub.get(b.id);
    expect({
      dossier: dossier(again),
      superseded: [...again.fold.superseded],
      human: [...again.fold.humanPins].sort((x, y) => x - y),
      posts: again.fold.posts.map((p) => [p.seq, p.pinned, p.supersedes, p.superseded_by]),
    }).toEqual(before);
    expect(refused(again, () => again.pin("lead", workers, false))).toBe(`EPERM: the human pinned #${workers}, so only the human supersedes or unpins it: ${ASK}`);
    expect(refused(again, () => say(again, "lead", { supersedes: humans }))).toBe(`EPERM: the human wrote #${humans}, so only the human supersedes or unpins it: ${ASK}`);
    expect(refused(again, () => say(again, "w1", { supersedes: by }))).toBe(`EPERM: a worker supersedes only its own posts, and #${by} is @w2's`);
    expect(again.fold.superseded.get(by)).toBeUndefined();
    again.pin("lead", leads, false); // the lead's own pin: still the lead's to take out
    expect(dossier(again)).toEqual([humans, workers]);
  });
});
