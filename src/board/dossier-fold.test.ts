/**
 * Part 8c, A. The fold keeps the dossier from the log alone: a pin puts a post in it, in seq order;
 * a supersede unpins the old post and takes it out; an unpin takes it out; a pin of a superseded
 * post leaves it as it was. Which pins are the human's comes from the same events, by the same code
 * at load and live.
 */
import { describe, expect, it } from "vitest";
import { BoardEventSchema, type BoardEvent } from "../proto/board.js";
import { BoardFold } from "./fold.js";

function build(events: BoardEvent[]): BoardFold {
  const fold = new BoardFold(1);
  events.forEach((event, i) => fold.apply({ board: 1, seq: i + 1, at_ms: 1000 + i, event }));
  return fold;
}

const base: BoardEvent[] = [
  { type: "created", cwd: "/w", project_root: "/w" },
  { type: "member_added", handle: "lead", permission: "orchestrator", owner: null, cwd: "/w", options: {} },
  { type: "member_added", handle: "w1", permission: "worker", owner: "lead", cwd: "/w", options: {} },
];
/** A post in #general; `extra` sets `pinned` and `supersedes`. */
const post = (author: string, extra: { pinned?: boolean; supersedes?: number } = {}): BoardEvent => ({
  type: "posted",
  thread: 2,
  author,
  kind: "chat",
  body: `by ${author}`,
  wake: [],
  refs: [],
  origin: "explicit",
  ...extra,
});
const pin = (target: number, pinned: boolean, by: string): BoardEvent => ({ type: "pin_changed", target, pinned, by });
const seqs = (fold: BoardFold): number[] => fold.dossier.map((p) => p.seq);

describe("A. the dossier in the fold", () => {
  it("the log's schema takes a post's pin and supersede, and pin_changed", () => {
    expect(BoardEventSchema.parse(post("lead", { pinned: true, supersedes: 4 }))).toMatchObject({ pinned: true, supersedes: 4 });
    expect(BoardEventSchema.parse(pin(4, false, "human"))).toEqual({ type: "pin_changed", target: 4, pinned: false, by: "human" });
  });

  it("a pin puts a post in the dossier, oldest first whatever order the pins came in", () => {
    // 4: the lead's, pinned as posted; 5: a worker's, pinned later; 6: the human's, pinned as posted.
    const fold = build([...base, post("lead", { pinned: true }), post("w1"), post("human", { pinned: true }), pin(5, true, "lead")]);
    expect(seqs(fold)).toEqual([4, 5, 6]);
    expect(fold.posts.map((p) => p.pinned)).toEqual([true, true, true]);
  });

  it("a supersede unpins the old post and takes it out; the new post is in the dossier only when pinned itself", () => {
    const unpinned = build([...base, post("lead", { pinned: true }), post("lead", { supersedes: 4 })]);
    expect(seqs(unpinned)).toEqual([]);
    expect(unpinned.postAt(4)).toMatchObject({ pinned: false, superseded_by: 5 });
    expect(unpinned.postAt(5)).toMatchObject({ pinned: false, supersedes: 4, superseded_by: null });
    expect([...unpinned.superseded]).toEqual([[4, 5]]);

    const replaced = build([...base, post("lead", { pinned: true }), post("w1", { pinned: false }), post("lead", { supersedes: 4, pinned: true })]);
    expect(seqs(replaced)).toEqual([6]);
    expect([...replaced.superseded]).toEqual([[4, 6]]);
  });

  it("an unpin takes the post out", () => {
    const fold = build([...base, post("lead", { pinned: true }), post("lead", { pinned: true }), pin(4, false, "lead")]);
    expect(seqs(fold)).toEqual([5]);
    expect(fold.postAt(4)?.pinned).toBe(false);
  });

  it("a pin or an unpin of a superseded post, or a second supersede of it, leaves the dossier as it was", () => {
    const events = [...base, post("lead", { pinned: true }), post("lead", { pinned: true }), post("lead", { supersedes: 4 })];
    const before = build(events);
    expect(seqs(before)).toEqual([5]);
    for (const late of [pin(4, true, "lead"), pin(4, true, "human"), pin(4, false, "lead"), post("lead", { supersedes: 4, pinned: true })]) {
      const fold = build([...events, late]);
      const extra = late.type === "posted" ? [7] : [];
      expect(seqs(fold), JSON.stringify(late)).toEqual([5, ...extra]);
      expect(fold.postAt(4), JSON.stringify(late)).toMatchObject({ pinned: false, superseded_by: 6 });
      expect(fold.superseded.get(4), JSON.stringify(late)).toBe(6);
      expect(fold.humanPins.has(4), JSON.stringify(late)).toBe(false);
    }
  });

  it("the human's pins: pinned by the human as posted or later, the human's pin of a post the lead pinned included; an unpin or a supersede ends one", () => {
    const client: BoardEvent = { type: "member_added", handle: "ui", permission: "client", owner: null, cwd: "/w", options: {} };
    const events = [
      ...base,
      client,
      post("human", { pinned: true }), // 5: the human's, as posted
      post("lead", { pinned: true }), // 6: the lead's
      post("w1"), // 7: a worker's, pinned later by the human
      post("ui", { pinned: true }), // 8: a client's, as posted
      post("human"), // 9: the human's, pinned later by the lead: the pin is the lead's
      pin(7, true, "human"),
      pin(6, true, "human"), // the human's pin of the lead's pin makes it the human's
      pin(9, true, "lead"),
    ];
    const fold = build(events);
    expect(seqs(fold)).toEqual([5, 6, 7, 8, 9]);
    expect([...fold.humanPins].sort((a, b) => a - b)).toEqual([5, 6, 7, 8]);
    // The lead's pin again of a post the human pinned leaves the pin the human's.
    expect(build([...events, pin(6, true, "lead")]).humanPins.has(6)).toBe(true);
    // An unpin, or a supersede, ends the human's pin.
    const after = build([...events, pin(5, false, "human"), post("human", { supersedes: 7 })]);
    expect(seqs(after)).toEqual([6, 8, 9]);
    expect([...after.humanPins].sort((a, b) => a - b)).toEqual([6, 8]);
  });
});
