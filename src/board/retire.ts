/**
 * The retire rules, as plain functions: when a worker has been idle long enough to be retired, which
 * members a retire takes with it, the handle a spawn gets in place of a retired one, a retired
 * handle's successor, the note a retire posts, and when a topic thread is archived. `BoardRuntime`
 * gathers the facts and acts on them.
 */
import { ALL, GENERAL_THREAD, HUMAN, MAIN_THREAD, isMemberHandle, type Handle, type PostView, type RetireReason } from "../proto/board.js";
import type { BoardFold, FoldMember } from "./fold.js";

/** A worker idle this long, with nothing holding it, is retired by the system. */
export const IDLE_RETIRE_MS = 15 * 60_000;

/** What the daemon knows of one member when it considers an idle retire. */
export interface IdleFacts {
  /** An active worker with a driver. A lead and a client are never retired this way. */
  eligible: boolean;
  /** In a run. */
  busy: boolean;
  /**
   * Since the daemon last heard from it (a trace event, a post, a job or a wait of its own), or since
   * the board was loaded.
   */
  quietMs: number;
  /** Since the newest post in a topic thread that it wrote or that names it in `wake`; null: none in the window. */
  topicMs: number | null;
  /** Something after its cursor is for it, or its wake is being delayed. */
  pending: boolean;
  /** It waits for members, or a member waits for it. */
  wait: boolean;
  /** An active member it owns. */
  liveChild: boolean;
  /** A running job it started or joined. */
  job: boolean;
  /**
   * A post it wrote is still after the cursor of another active member that is not a client (a
   * cursor passes a post only when a run settles): a builder waiting for its reviewer.
   */
  awaitsReply: boolean;
  /** A `[wake-guard]` or `[health]` post that wakes it, in a thread it has not posted in since. */
  openAlert: boolean;
  /** A client follows its trace. */
  followed: boolean;
  /** An open later post names it in `wake`: retired, it would cancel that post at its time. */
  later: boolean;
}

/** Whether a worker with these facts has been idle for `windowMs` and is to be retired. */
export function isIdle(f: IdleFacts, windowMs = IDLE_RETIRE_MS): boolean {
  return (
    f.eligible &&
    !f.busy &&
    f.quietMs >= windowMs &&
    (f.topicMs === null || f.topicMs >= windowMs) &&
    !(f.pending || f.wait || f.liveChild || f.job || f.awaitsReply || f.openAlert || f.followed || f.later)
  );
}

/**
 * The active members below `root` in the owner chain, deepest first. The walk passes through retired
 * members, so the workers of a retired worker are still found.
 */
export function subtree(members: ReadonlyMap<Handle, FoldMember>, root: Handle): Handle[] {
  const seen: Handle[] = [];
  const frontier = [root];
  while (frontier.length > 0) {
    const parent = frontier.pop()!;
    for (const m of members.values()) {
      if (m.owner === parent && m.handle !== root && !seen.includes(m.handle)) {
        seen.push(m.handle);
        frontier.push(m.handle);
      }
    }
  }
  // A parent is found before its children; reversed, the children come first.
  return seen.reverse().filter((h) => members.get(h)?.retired === null);
}

/** A handle without its `-<n>` suffix: `env` for `env`, `env-3` or `env-12`. */
export function handleBase(handle: Handle): string {
  const i = handle.lastIndexOf("-");
  if (i <= 0) return handle;
  return /^\d+$/.test(handle.slice(i + 1)) ? handle.slice(0, i) : handle;
}

/**
 * The first `<base>-<n>` (`n` from 2) that is not `taken`, `base` being `requested` without its
 * suffix: a spawn that asks for a retired `env` (or `env-2`) gets the next free `env-<n>`. The base is
 * cut so that the handle stays within 32 characters. Null when every one up to 999 is taken.
 */
export function nextFreeHandle(requested: Handle, taken: (h: Handle) => boolean): Handle | null {
  const base = handleBase(requested);
  for (let n = 2; n <= 999; n++) {
    const suffix = `-${n}`;
    const h = `${base.slice(0, Math.max(0, 32 - suffix.length))}${suffix}`;
    if (isMemberHandle(h) && !taken(h)) return h;
  }
  return null;
}

/**
 * The active member that took over a retired handle: of the active members with its base (`env` →
 * `env-2`) that joined after the retire, the last to join. A `worker-2` that was there before
 * `worker-1` retired is never named for it. Null for a handle that is not retired.
 */
export function successor(members: ReadonlyMap<Handle, FoldMember>, retired: Handle): Handle | null {
  const r = members.get(retired)?.retired;
  if (r === undefined || r === null) return null;
  const base = handleBase(retired);
  let best: FoldMember | null = null;
  for (const m of members.values()) {
    if (m.handle === retired || m.retired !== null || handleBase(m.handle) !== base || m.joined_seq <= r.seq) continue;
    if (best === null || m.joined_seq > best.joined_seq) best = m;
  }
  return best?.handle ?? null;
}

/** A window as a note says it: `15m`, or seconds for a window under a minute (tests). */
export function windowText(ms: number): string {
  return ms % 60_000 === 0 ? `${ms / 60_000}m` : `${ms / 1000}s`;
}

/**
 * The system note of a retire: "retired @x · done" (it retired itself), "· by @y", "· by @y ·
 * aborted" (it was stopped in a run), "· idle 15m", with "(+N workers)" for the members it took with it.
 */
export function retireNote(handle: Handle, by: Handle, reason: RetireReason, workers: number, windowMs = IDLE_RETIRE_MS): string {
  const why = reason === "done" ? (by === handle ? "done" : `by @${by}`) : reason === "killed" ? `by @${by} · aborted` : `idle ${windowText(windowMs)}`;
  const cascade = workers === 0 ? "" : workers === 1 ? " (+1 worker)" : ` (+${workers} workers)`;
  return `retired @${handle} · ${why}${cascade}`;
}

/**
 * Whether topic thread `thread` is to be archived: it is open and not #main or #general, its
 * participants are a list with at least one worker, every worker on it is retired (a lead or a client
 * never holds a thread open), and no post that wakes the human is newer than the last post the human
 * or a client wrote in it.
 */
export function threadSettled(fold: BoardFold, thread: number): boolean {
  if (thread === MAIN_THREAD || thread === GENERAL_THREAD) return false;
  const t = fold.threads.get(thread);
  if (t === undefined || t.archived || t.participants === ALL) return false;
  const workers = t.participants.flatMap((h) => {
    const m = fold.members.get(h);
    return m !== undefined && m.permission === "worker" ? [m] : [];
  });
  if (workers.length === 0 || workers.some((m) => m.retired === null)) return false;
  return !waitsOnHuman(fold, thread);
}

/**
 * Whether `thread` waits on the human: a post in it that wakes the human is newer than the last post
 * the human or a client wrote in it. A post that `answered` holds for does not count: the human
 * answered it in another way than with a post.
 */
export function waitsOnHuman(fold: BoardFold, thread: number, answered: (post: PostView) => boolean = () => false): boolean {
  const humanLike = (h: Handle): boolean => h === HUMAN || fold.members.get(h)?.permission === "client";
  let lastHuman = 0;
  for (const p of fold.posts) if (p.thread === thread && humanLike(p.author)) lastHuman = p.seq;
  return fold.posts.some((p) => p.thread === thread && p.seq > lastHuman && !humanLike(p.author) && p.wake.includes(HUMAN) && !answered(p));
}
