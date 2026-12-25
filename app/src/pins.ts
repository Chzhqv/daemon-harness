/**
 * Pure helpers for a post's marks (pinned, the post it answers, the post it replaces, the post
 * that replaced it) and for the dossier: the posts pinned now, which every member is given.
 *
 * The app holds no truth of its own here. The marks are the posts' own fields as `board.get` gives
 * them, and they are kept up to date from the board's live events by the rules of the daemon's
 * fold (`BoardFold`): a post that supersedes another unpins it and marks it, the first supersede of
 * a post stands, and a superseded post is neither pinned nor unpinned.
 */
import type { PostView } from "./api.ts";

type Raw = Record<string, unknown>;

/** A board event as the live view gives it: its seq and time are the envelope's. */
export interface BoardNote {
  seq: number;
  at_ms: number;
  event: Raw & { type: string };
}

export interface PostMarks {
  /** In the board's dossier now. */
  pinned: boolean;
  /** The post it answers. */
  replyTo: number | null;
  /** The earlier post it replaces. */
  supersedes: number | null;
  /** The later post that replaced it. */
  supersededBy: number | null;
}

const seqOrNull = (v: unknown): number | null => (typeof v === "number" ? v : null);

/** A post's marks. A daemon older than the marks sends none: then the post has none. */
export function postMarks(p: PostView): PostMarks {
  return { pinned: p.pinned === true, replyTo: seqOrNull(p.reply_to), supersedes: seqOrNull(p.supersedes), supersededBy: seqOrNull(p.superseded_by) };
}

/** The dossier: the posts pinned now, oldest first. A superseded post is never in it. */
export function dossierOf(posts: Iterable<PostView>): PostView[] {
  return [...posts].filter((p) => p.pinned === true && seqOrNull(p.superseded_by) === null).sort((a, b) => a.seq - b.seq);
}

/** What the button on a post does. A superseded post has none: the daemon neither pins nor unpins it. */
export function pinAction(p: PostView): "pin" | "unpin" | null {
  const m = postMarks(p);
  return m.supersededBy !== null ? null : m.pinned ? "unpin" : "pin";
}

/** The post a `posted` event makes, with the marks it was posted with. */
export function postOf(note: BoardNote): PostView {
  const e = note.event;
  return {
    seq: note.seq,
    thread: Number(e["thread"]),
    at_ms: note.at_ms,
    author: String(e["author"]),
    kind: String(e["kind"]),
    body: String(e["body"]),
    wake: Array.isArray(e["wake"]) ? (e["wake"] as string[]) : [],
    reply_to: seqOrNull(e["reply_to"]),
    pinned: e["pinned"] === true,
    supersedes: seqOrNull(e["supersedes"]),
    superseded_by: null,
  };
}

/**
 * What a board event changes in the loaded posts: the posts to put in place of the ones with their
 * seq (new objects; nothing is changed in place), and `missing`: a post that was pinned but is not
 * loaded, so the dossier must be read again. Any other event changes nothing.
 *
 * - `posted`: the new post. When it supersedes a loaded post that no post superseded before, that
 *   post too: unpinned and marked. A new post that is loaded already is left as it is, since what
 *   `board.get` gave is at least as new as its event. The post it replaces is still marked: a
 *   read of the dossier alone can have loaded the new post, and it gives no post that is not pinned.
 * - `pin_changed`: its target, pinned or unpinned. A superseded target stays as it is.
 */
export function pinChanges(get: (seq: number) => PostView | undefined, note: BoardNote): { posts: PostView[]; missing: number | null } {
  const e = note.event;
  if (e.type === "posted") {
    const post = postOf(note);
    const old = post.supersedes != null ? get(post.supersedes) : undefined;
    const replaced = old !== undefined && postMarks(old).supersededBy === null ? [{ ...old, pinned: false, superseded_by: note.seq }] : [];
    return { posts: get(note.seq) !== undefined ? replaced : [...replaced, post], missing: null };
  }
  if (e.type === "pin_changed") {
    const target = seqOrNull(e["target"]);
    const pinned = e["pinned"] === true;
    if (target === null) return { posts: [], missing: null };
    const post = get(target);
    // An unpin of a post that is not loaded changes nothing shown: it was not in the dossier here.
    if (post === undefined) return { posts: [], missing: pinned ? target : null };
    const m = postMarks(post);
    if (m.supersededBy !== null || m.pinned === pinned) return { posts: [], missing: null };
    return { posts: [{ ...post, pinned }], missing: null };
  }
  return { posts: [], missing: null };
}

/**
 * The seq a thread's feed starts at. `board.get` gives a board's newest `asked` posts: when it gave
 * that many, older ones may exist, and the feed starts at the oldest it gave. Fewer: every post is
 * loaded, and the feed starts at the board's first.
 */
export function feedStart(got: readonly PostView[], asked: number): number {
  return got.length >= asked && got.length > 0 ? got[0]!.seq : 0;
}

/**
 * A thread's feed: its loaded posts from `from` on, oldest first. An older post is loaded only
 * because it is pinned, and it is shown in the dossier, not alone above a gap in its thread.
 */
export function threadPosts(posts: Iterable<PostView>, thread: number | undefined, from: number): PostView[] {
  return [...posts].filter((p) => p.thread === thread && p.seq >= from).sort((a, b) => a.seq - b.seq);
}

/**
 * Where post `seq` can be shown: in its thread's feed, only among the pinned posts (it is older
 * than the feed starts), or nowhere (it is not loaded).
 */
export function whereIs(get: (seq: number) => PostView | undefined, from: number, seq: number): { in: "thread"; thread: number } | { in: "pinned" } | { in: "nowhere" } {
  const post = get(seq);
  if (post === undefined) return { in: "nowhere" };
  if (post.seq >= from) return { in: "thread", thread: post.thread };
  return dossierOf([post]).length === 1 ? { in: "pinned" } : { in: "nowhere" };
}

/** The first entry of the thread list, e.g. "Pinned (3)". */
export const pinnedLabel = (n: number): string => `Pinned (${n})`;
