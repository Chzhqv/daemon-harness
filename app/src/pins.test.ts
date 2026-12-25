/** The app's pure helpers for a post's marks and the dossier, held to the rules of the daemon's fold. */
import { describe, expect, it } from "vitest";
import type { PostView } from "./api.ts";
import { dossierOf, feedStart, pinAction, pinChanges, pinnedLabel, postMarks, postOf, threadPosts, whereIs, type BoardNote } from "./pins.ts";
import { BoardFold } from "../../src/board/fold.ts";

const post = (seq: number, over: Partial<PostView> = {}): PostView => ({ seq, thread: 1, at_ms: 1000 + seq, author: "lead", kind: "chat", body: `post ${seq}`, wake: [], reply_to: null, pinned: false, supersedes: null, superseded_by: null, ...over });
const posted = (seq: number, over: Record<string, unknown> = {}): BoardNote => ({ seq, at_ms: 1000 + seq, event: { type: "posted", thread: 1, author: "lead", kind: "chat", body: `post ${seq}`, wake: [], refs: [], origin: "tool", ...over } });
const pin = (seq: number, target: number, pinned: boolean, by = "human"): BoardNote => ({ seq, at_ms: 1000 + seq, event: { type: "pin_changed", target, pinned, by } });

/** Applies notes to a map of posts the way the app does. */
function apply(posts: Map<number, PostView>, ...notes: BoardNote[]): (number | null)[] {
  return notes.map((n) => {
    const change = pinChanges((seq) => posts.get(seq), n);
    for (const p of change.posts) posts.set(p.seq, p);
    return change.missing;
  });
}

describe("a post's marks", () => {
  it("reads them from the post, and reads none from a daemon that sends none", () => {
    expect(postMarks(post(5, { pinned: true, reply_to: 2, supersedes: 3, superseded_by: 9 }))).toEqual({ pinned: true, replyTo: 2, supersedes: 3, supersededBy: 9 });
    expect(postMarks(post(5))).toEqual({ pinned: false, replyTo: null, supersedes: null, supersededBy: null });
    const old: PostView = { seq: 5, thread: 1, at_ms: 1, author: "lead", kind: "chat", body: "x", wake: [] };
    expect(postMarks(old)).toEqual({ pinned: false, replyTo: null, supersedes: null, supersededBy: null });
  });

  it("offers Pin, Unpin, or nothing on a superseded post", () => {
    expect([pinAction(post(1)), pinAction(post(1, { pinned: true })), pinAction(post(1, { superseded_by: 4 })), pinAction(post(1, { pinned: true, superseded_by: 4 }))]).toEqual(["pin", "unpin", null, null]);
  });

  it("makes the post of a posted event, with the marks it was posted with", () => {
    expect(postOf(posted(7, { thread: 2, author: "human", body: "Never push.", wake: ["lead"], pinned: true, supersedes: 3, reply_to: 6 }))).toEqual({
      seq: 7,
      thread: 2,
      at_ms: 1007,
      author: "human",
      kind: "chat",
      body: "Never push.",
      wake: ["lead"],
      reply_to: 6,
      pinned: true,
      supersedes: 3,
      superseded_by: null,
    });
    // The event leaves out what does not apply.
    expect(postOf(posted(8))).toMatchObject({ reply_to: null, pinned: false, supersedes: null, superseded_by: null, wake: [] });
  });
});

describe("the dossier", () => {
  it("is the posts pinned now, oldest first, and never a superseded one", () => {
    const posts = [post(9, { pinned: true }), post(2), post(4, { pinned: true }), post(6, { pinned: true, superseded_by: 8 }), post(1, { pinned: true, thread: 3 })];
    expect(dossierOf(posts).map((p) => p.seq)).toEqual([1, 4, 9]);
    expect(dossierOf([])).toEqual([]);
    expect([pinnedLabel(1), pinnedLabel(12)]).toEqual(["Pinned (1)", "Pinned (12)"]);
  });
});

describe("what a board event changes", () => {
  it("adds a new post, pinned when it was posted pinned", () => {
    const posts = new Map<number, PostView>();
    expect(apply(posts, posted(3), posted(4, { pinned: true }))).toEqual([null, null]);
    expect([...posts.values()].map((p) => [p.seq, p.pinned])).toEqual([[3, false], [4, true]]);
    expect(dossierOf(posts.values()).map((p) => p.seq)).toEqual([4]);
  });

  it("unpins and marks the post a new one supersedes; the first supersede stands", () => {
    const posts = new Map([[3, post(3, { pinned: true })]]);
    apply(posts, posted(5, { supersedes: 3, pinned: true }));
    expect(posts.get(3)).toMatchObject({ pinned: false, superseded_by: 5 });
    expect(posts.get(5)).toMatchObject({ pinned: true, supersedes: 3, superseded_by: null });
    // A second post that names #3 is posted, but #3 stays superseded by #5.
    apply(posts, posted(6, { supersedes: 3 }));
    expect(posts.get(3)).toMatchObject({ superseded_by: 5 });
    expect(posts.get(6)).toMatchObject({ supersedes: 3 });
    // A post that supersedes one that is not loaded is added by itself.
    expect(pinChanges((seq) => posts.get(seq), posted(7, { supersedes: 1 })).posts.map((p) => p.seq)).toEqual([7]);
  });

  it("marks the post a new one supersedes also when the new post was loaded before its event came (a read of the dossier gave it)", () => {
    // #9 came with the dossier, which holds pinned posts only: #3 is still as it was loaded, pinned.
    const posts = new Map([[3, post(3, { pinned: true })], [9, post(9, { pinned: true, supersedes: 3, body: "as board.get gave it" })]]);
    expect(apply(posts, posted(9, { supersedes: 3, pinned: true }))).toEqual([null]);
    expect(posts.get(3)).toMatchObject({ pinned: false, superseded_by: 9 });
    expect(posts.get(9)?.body).toBe("as board.get gave it");
    expect(dossierOf(posts.values()).map((p) => p.seq)).toEqual([9]);
  });

  it("pins and unpins a loaded post, leaves a superseded one, and reports a pinned post that is not loaded", () => {
    const posts = new Map([[3, post(3)], [4, post(4, { superseded_by: 6 })]]);
    expect(apply(posts, pin(7, 3, true))).toEqual([null]);
    expect(posts.get(3)!.pinned).toBe(true);
    expect(apply(posts, pin(8, 3, false))).toEqual([null]);
    expect(posts.get(3)!.pinned).toBe(false);
    // A superseded post is neither pinned nor unpinned.
    expect(pinChanges((seq) => posts.get(seq), pin(9, 4, true))).toEqual({ posts: [], missing: null });
    // Nothing to do: no new object, so nothing is drawn again.
    expect(pinChanges((seq) => posts.get(seq), pin(10, 3, false))).toEqual({ posts: [], missing: null });
    // A post older than the loaded ones was pinned: the dossier must be read. Its unpin changes nothing here.
    expect(pinChanges((seq) => posts.get(seq), pin(11, 1, true))).toEqual({ posts: [], missing: 1 });
    expect(pinChanges((seq) => posts.get(seq), pin(12, 1, false))).toEqual({ posts: [], missing: null });
  });

  it("changes nothing in place, leaves a loaded post as it is, and ignores every other event", () => {
    const three = post(3, { pinned: true });
    const posts = new Map([[3, three]]);
    const change = pinChanges((seq) => posts.get(seq), posted(5, { supersedes: 3 }));
    expect(three).toEqual(post(3, { pinned: true }));
    expect(change.posts[0]).not.toBe(three);
    // The posted event of a post that board.get gave already (pinned since): the post is kept.
    posts.set(6, post(6, { pinned: true }));
    expect(pinChanges((seq) => posts.get(seq), posted(6))).toEqual({ posts: [], missing: null });
    for (const type of ["member_added", "job_spawned", "thread_created", "archived"]) {
      expect(pinChanges((seq) => posts.get(seq), { seq: 20, at_ms: 1, event: { type, target: 3, pinned: false } })).toEqual({ posts: [], missing: null });
    }
    expect(pinChanges((seq) => posts.get(seq), { seq: 21, at_ms: 1, event: { type: "pin_changed", pinned: true } })).toEqual({ posts: [], missing: null });
  });

  it("comes to the marks the daemon's fold comes to, over one history of posts, pins and supersedes", () => {
    const history: BoardNote[] = [
      posted(1, { author: "human", pinned: true }),
      posted(2),
      pin(3, 2, true, "lead"),
      posted(4, { supersedes: 1, pinned: true, author: "human" }),
      pin(5, 1, true), // refused by the board; the fold ignores one in the log all the same
      posted(6, { supersedes: 2 }),
      posted(7, { supersedes: 2, pinned: true }), // #2 is superseded already: #7 is only a new pinned post
      pin(8, 7, false, "lead"),
      posted(9, { reply_to: 6 }),
      pin(10, 9, true),
      pin(11, 4, false),
      pin(12, 4, true),
    ];
    // The daemon's own fold, given the same events: the one place this test reaches out of the app.
    const fold = new BoardFold(1);
    const posts = new Map<number, PostView>();
    for (const note of history) {
      fold.apply({ board: 1, seq: note.seq, at_ms: note.at_ms, event: note.event } as never);
      apply(posts, note);
    }
    const marks = (p: { seq: number; pinned?: boolean; supersedes?: number | null; superseded_by?: number | null; reply_to?: number | null }) => [p.seq, p.pinned, p.supersedes, p.superseded_by, p.reply_to];
    expect([...posts.values()].sort((a, b) => a.seq - b.seq).map(marks)).toEqual(fold.posts.map(marks));
    expect(dossierOf(posts.values()).map((p) => p.seq)).toEqual(fold.dossier.map((p) => p.seq));
    expect(dossierOf(posts.values()).map((p) => p.seq)).toEqual([4, 9]);
  });
});

describe("where a post is shown", () => {
  it("starts a thread's feed at the oldest post board.get gave, or at the first when it gave them all", () => {
    expect(feedStart([post(40), post(41), post(42)], 3)).toBe(40);
    expect(feedStart([post(40), post(41)], 3)).toBe(0);
    expect(feedStart([], 500)).toBe(0);
    expect(feedStart([], 0)).toBe(0);
  });

  it("lists a thread's posts from there on, oldest first, without an older pinned post", () => {
    const posts = [post(45, { thread: 2 }), post(44), post(41), post(7, { pinned: true }), post(43, { thread: 2 })];
    expect(threadPosts(posts, 1, 40).map((p) => p.seq)).toEqual([41, 44]);
    expect(threadPosts(posts, 2, 40).map((p) => p.seq)).toEqual([43, 45]);
    expect(threadPosts(posts, 1, 0).map((p) => p.seq)).toEqual([7, 41, 44]);
    expect(threadPosts(posts, undefined, 0)).toEqual([]);
  });

  it("finds a post in its thread, among the pinned ones only, or nowhere", () => {
    const posts = new Map([[7, post(7, { pinned: true })], [8, post(8, { pinned: true, superseded_by: 50 })], [41, post(41, { thread: 2 })]]);
    const get = (seq: number): PostView | undefined => posts.get(seq);
    expect(whereIs(get, 40, 41)).toEqual({ in: "thread", thread: 2 });
    expect(whereIs(get, 40, 7)).toEqual({ in: "pinned" });
    expect(whereIs(get, 0, 7)).toEqual({ in: "thread", thread: 1 });
    expect(whereIs(get, 40, 8)).toEqual({ in: "nowhere" });
    expect(whereIs(get, 40, 12)).toEqual({ in: "nowhere" });
  });
});
