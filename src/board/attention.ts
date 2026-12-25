/**
 * What waits for the human on a board: the list `daemon attention` prints. It is a reading of the
 * board's log and of its members' last settles, and holds nothing of its own. (It is not a member's
 * inbox, which is what a working member is told mid-run.)
 *
 * Two things wait for the human:
 * - a post that woke them and that they have not answered: no post of theirs (or of a client, their
 *   own session) is newer in its thread. A topic thread is kept open by the same test
 *   (`threadSettled`), but only by that one: a post the human has marked seen, or one that was
 *   superseded, leaves this list and still keeps its thread open until the human posts in it;
 * - a member on hold at a usage limit. The daemon says each hold in a `[health]` post, which wakes
 *   nobody, so no post that woke the human says it.
 *
 * A post is a message: it leaves the list once answered, or once the human has seen it
 * (`human_seen`). A hold is a state that ends by itself, so it cannot be marked seen: it is listed
 * for as long as it lasts, until the member runs again, is retired, or its limit resets.
 */
import { HUMAN, type BoardSeq, type Handle, type AttentionItem, type PostView, type TraceEvent } from "../proto/board.js";
import type { BoardFold } from "./fold.js";

/** The posts that woke the human and still wait for them, oldest first. */
export function openAsks(fold: BoardFold): PostView[] {
  const lastHuman = new Map<number, BoardSeq>();
  for (const p of fold.posts) if (fold.isHumanLike(p.author)) lastHuman.set(p.thread, p.seq);
  return fold.posts.filter(
    (p) => p.wake.includes(HUMAN) && !fold.isHumanLike(p.author) && p.superseded_by === null && p.seq > fold.seenThrough && p.seq > (lastHuman.get(p.thread) ?? 0),
  );
}

/** A member's last `run_settled`, with the time it was written. */
export interface LastSettle {
  at_ms: number;
  event: Extract<TraceEvent, { type: "run_settled" }>;
}

/**
 * The hold a member that is in no run is on, from its last settle: null when that run was not held
 * or the hold's time has come. `through` is the board seq its held run had read (`held_through`),
 * which is not when the hold began: the run may have posted since.
 */
export function openHold(settle: LastSettle | null, now: number): { through: BoardSeq; since_ms: number; until_ms: number | null; error: string } | null {
  if (settle === null || settle.event.held_through === undefined) return null;
  const until = settle.event.held_until ?? null;
  if (until !== null && now >= until) return null;
  return { through: settle.event.held_through, since_ms: settle.at_ms, until_ms: until, error: settle.event.error ?? "" };
}

/**
 * What waits for the human on a board, oldest first. `settleOf` gives a member's last settle (null: it never ended a
 * run); `working` says who is in a run now, and so on no hold.
 */
export function boardAttention(fold: BoardFold, settleOf: (handle: Handle) => LastSettle | null, working: (handle: Handle) => boolean, now: number): AttentionItem[] {
  const items: AttentionItem[] = openAsks(fold).map((p) => ({
    board: fold.id,
    title: fold.title,
    kind: "post",
    from: p.author,
    thread: fold.threads.get(p.thread)?.slug ?? null,
    seq: p.seq,
    at_ms: p.at_ms,
    text: p.body,
    resumes_ms: null,
    from_retired: fold.members.get(p.author)?.retired != null,
  }));
  for (const m of fold.activeMembers()) {
    if (m.permission === "client" || working(m.handle)) continue;
    const hold = openHold(settleOf(m.handle), now);
    if (hold === null) continue;
    items.push({ board: fold.id, title: fold.title, kind: "hold", from: m.handle, thread: null, seq: hold.through, at_ms: hold.since_ms, text: hold.error, resumes_ms: hold.until_ms, from_retired: false });
  }
  return items.sort((a, b) => a.at_ms - b.at_ms || a.seq - b.seq);
}
