/**
 * The pure fold of a board's log, and `deliverable`: what a member must
 * be told is a function of the log alone. Nothing here does I/O or knows about runs; the runtime
 * state (who is working) and the durable cursors live in `BoardRuntime`.
 */
import {
  ALL,
  GENERAL_THREAD,
  HUMAN,
  MAIN_THREAD,
  SYSTEM,
  type BoardEnvelope,
  type BoardId,
  type BoardSeq,
  type BranchCheckResult,
  type Handle,
  type JobEndedEvent,
  type Participants,
  type Permission,
  type PostView,
  type Recipe,
  type RetireReason,
} from "../proto/board.js";
import { subtree } from "./retire.js";

export interface FoldMember {
  handle: Handle;
  permission: Permission;
  owner: Handle | null;
  driver: string | null;
  cwd: string;
  options: Record<string, unknown>;
  joined_seq: BoardSeq;
  joined_ms: number;
  /** Its retire: when, by whom, why, and the seq of its `member_retired`. */
  retired: { at_ms: number; seq: BoardSeq; by: Handle; reason: RetireReason } | null;
}

export interface FoldThread {
  id: number;
  slug: string;
  title: string | null;
  created_by: Handle;
  participants: Participants;
  /** For an explicit list: the seq at which each handle joined. */
  joinedAt: Map<Handle, BoardSeq>;
  /** Put away (the automatic archive, or the `thread` tool): left out of what members are told of the board's threads. A post into it opens it again. */
  archived: boolean;
}

/** A job that has been spawned and has not ended. */
export interface FoldJob {
  id: number;
  owner: Handle;
  command: string;
  cwd: string;
  pid: number;
  start: string;
  log: string;
  spawned_ms: number;
  /** True while its caller still waits for it. */
  foreground: boolean;
  /** Members that joined it by running the same command. */
  joined: Handle[];
  /** Who is stopping it, once someone is. */
  stop: { by: Handle; reason: string; timeout: boolean } | null;
}

/** A member's armed wait (`wait_armed`): whom it waits for, and until when. */
export interface FoldWait {
  /** The seq of its `wait_armed`. */
  seq: BoardSeq;
  members: Handle[];
  /** When its time limit passes (ms since the epoch); null when it has none. */
  deadline: number | null;
}

/** An open later post (`later_set`): what is posted for the human, and the slot it is due at next. */
export interface FoldLater {
  id: number;
  thread: number;
  body: string;
  wake: Handle[];
  /** Its first slot, in ms since the epoch. */
  due_ms: number;
  /** The interval of one that repeats; null: it is posted once. */
  every_ms: number | null;
  by: Handle;
  /** The slot it is due at next: its first, or the first after the last slot it was posted for. */
  next_ms: number;
}

/**
 * The slot an open later post is posted for at `now`: the latest of its slots that has passed, so
 * the slots missed before it are skipped. Null while its next slot is still ahead.
 */
export function laterSlot(later: Pick<FoldLater, "next_ms" | "every_ms">, now: number): number | null {
  if (now < later.next_ms) return null;
  if (later.every_ms === null) return later.next_ms;
  return later.next_ms + Math.floor((now - later.next_ms) / later.every_ms) * later.every_ms;
}

/**
 * What wakes a member: a post, the end of a job it is owed (`job` set), or the end of its wait that
 * it is told of (`wait` set: all it waited for stopped, or its time limit passed).
 */
export type Deliverable = { kind: "notified"; seq: BoardSeq; from: Handle; thread: number; job?: number; wait?: "met" | "timed_out" };

export class BoardFold {
  readonly id: BoardId;
  cwd = "";
  projectRoot = "";
  title: string | null = null;
  head: BoardSeq = 0;
  createdMs = 0;
  updatedMs = 0;
  archived = false;
  /** The budget the human set, in micro-dollars (null: none); undefined: never set, so the config's default holds. */
  budget: number | null | undefined = undefined;
  /** The recipe the board works by; null: none. */
  recipe: Recipe | null = null;
  /** A check of the branches that began and has not ended; null: none runs. */
  openCheck: { by: Handle; command: string; handles: readonly Handle[] } | null = null;
  /** The last check of the branches that ran to its end (`branches_checked`); null: none yet. */
  lastCheck: { seq: BoardSeq; at_ms: number; by: Handle; command: string; results: readonly BranchCheckResult[] } | null = null;
  /** The budget the last `budget_reached` was written for; null once a budget is set after it. */
  budgetReached: number | null = null;
  /** The seq up to which the human has seen what waited for them (`human_seen`); 0: nothing yet. */
  seenThrough: BoardSeq = 0;
  readonly threads = new Map<number, FoldThread>();
  readonly members = new Map<Handle, FoldMember>();
  readonly posts: PostView[] = [];
  /** The jobs that are running: spawned and not ended. */
  readonly jobs = new Map<number, FoldJob>();
  /** How each job that has ended did so: its `job_ended` event, by job number. */
  readonly endedJobs = new Map<number, { seq: BoardSeq; at_ms: number; event: JobEndedEvent }>();
  /** The members that were given a job's end by asking for it, after it had ended. */
  readonly #jobGiven = new Map<number, Set<Handle>>();
  /** The highest job number given out; the next job is one more. */
  lastJob = 0;
  /** The armed wait of each member that has one. */
  readonly waits = new Map<Handle, FoldWait>();
  /** The open later posts, by number: set, and neither posted for the one time nor cancelled. */
  readonly laters = new Map<number, FoldLater>();
  /** How each later post that is no longer open ended: posted (a one-time one) or cancelled. */
  readonly endedLaters = new Map<number, "posted" | "cancelled">();
  /** The highest later post's number given out; the next is one more. */
  lastLater = 0;
  /** The board's dossier: the posts pinned now (never a superseded one), oldest first. */
  readonly dossier: PostView[] = [];
  /** Each superseded post's seq, with the seq of the post that superseded it. */
  readonly superseded = new Map<BoardSeq, BoardSeq>();
  /**
   * The pinned posts whose pin is the human's (or a client's): a post the human pinned as it posted
   * it, or pinned later, the lead's pin of it included. Only the human unpins or supersedes them.
   */
  readonly humanPins = new Set<BoardSeq>();

  constructor(id: BoardId) {
    this.id = id;
  }

  apply(env: BoardEnvelope): void {
    this.head = env.seq;
    const event = env.event;
    // The human's note that they have seen a post is not work on the board: it must not make an old
    // board the project's latest, which is the one a new session of theirs joins.
    if (event.type !== "human_seen") this.updatedMs = env.at_ms;
    switch (event.type) {
      case "created":
        this.cwd = event.cwd;
        this.projectRoot = event.project_root;
        this.title = event.title ?? null;
        this.createdMs = env.at_ms;
        // The two built-in threads are seeded by `created`.
        this.threads.set(MAIN_THREAD, {
          id: MAIN_THREAD,
          slug: "main",
          title: null,
          created_by: HUMAN,
          participants: [HUMAN],
          joinedAt: new Map([[HUMAN, env.seq]]),
          archived: false,
        });
        this.threads.set(GENERAL_THREAD, {
          id: GENERAL_THREAD,
          slug: "general",
          title: null,
          created_by: HUMAN,
          participants: ALL,
          joinedAt: new Map(),
          archived: false,
        });
        break;
      case "thread_created": {
        const joinedAt = new Map<Handle, BoardSeq>();
        if (event.participants !== ALL) for (const h of event.participants) joinedAt.set(h, env.seq);
        this.threads.set(event.thread, {
          id: event.thread,
          slug: event.slug,
          title: event.title ?? null,
          created_by: event.created_by,
          participants: event.participants === ALL ? ALL : [...event.participants],
          joinedAt,
          archived: false,
        });
        break;
      }
      case "thread_participants_added": {
        const thread = this.threads.get(event.thread);
        if (thread !== undefined) this.#addParticipants(thread, event.handles, env.seq);
        break;
      }
      case "thread_archived":
      case "thread_reopened": {
        const thread = this.threads.get(event.thread);
        if (thread !== undefined) thread.archived = event.type === "thread_archived";
        break;
      }
      case "thread_renamed": {
        const thread = this.threads.get(event.thread);
        if (thread !== undefined) thread.title = event.title;
        break;
      }
      case "member_added":
        this.members.set(event.handle, {
          handle: event.handle,
          permission: event.permission,
          owner: event.owner ?? null,
          driver: event.driver ?? null,
          cwd: event.cwd,
          options: { ...event.options },
          joined_seq: env.seq,
          joined_ms: env.at_ms,
          retired: null,
        });
        break;
      case "archived":
        this.archived = true;
        break;
      case "restored":
        this.archived = false;
        break;
      case "budget_set":
        this.budget = event.usd_micros;
        this.budgetReached = null;
        break;
      case "budget_reached":
        this.budgetReached = event.limit_usd_micros;
        break;
      case "recipe_set":
        this.recipe = event.recipe;
        break;
      case "branches_check_started":
        this.openCheck = { by: event.by, command: event.command, handles: event.handles };
        break;
      case "branches_checked":
        this.openCheck = null;
        // An interrupted check has no results: what the one before it said still stands.
        if (!event.interrupted) this.lastCheck = { seq: env.seq, at_ms: env.at_ms, by: event.by, command: event.command, results: event.results };
        break;
      case "human_seen":
        this.seenThrough = Math.max(this.seenThrough, event.through);
        break;
      case "member_retired": {
        const member = this.members.get(event.handle);
        if (member !== undefined && member.retired === null) {
          member.retired = { at_ms: env.at_ms, seq: env.seq, by: event.by, reason: event.reason };
        }
        // A retired member waits for nobody.
        this.waits.delete(event.handle);
        break;
      }
      case "job_spawned":
        this.lastJob = Math.max(this.lastJob, event.job);
        this.jobs.set(event.job, {
          id: event.job,
          owner: event.owner,
          command: event.command,
          cwd: event.cwd,
          pid: event.pid,
          start: event.start,
          log: event.log,
          spawned_ms: env.at_ms,
          foreground: event.foreground,
          joined: [],
          stop: null,
        });
        break;
      case "job_moved": {
        const job = this.jobs.get(event.job);
        if (job !== undefined) job.foreground = false;
        break;
      }
      case "job_joined": {
        const job = this.jobs.get(event.job);
        if (job !== undefined && !job.joined.includes(event.member)) job.joined.push(event.member);
        break;
      }
      case "job_stop": {
        const job = this.jobs.get(event.job);
        // The first stop is the one that is named: a later one only repeats the signals.
        if (job !== undefined && job.stop === null) job.stop = { by: event.by, reason: event.reason, timeout: event.timeout };
        break;
      }
      case "job_ended":
        this.jobs.delete(event.job);
        this.endedJobs.set(event.job, { seq: env.seq, at_ms: env.at_ms, event });
        break;
      case "job_delivered": {
        const given = this.#jobGiven.get(event.job) ?? new Set<Handle>();
        given.add(event.member);
        this.#jobGiven.set(event.job, given);
        break;
      }
      case "wait_armed":
        // It replaces the member's wait, if it had one.
        this.waits.set(event.member, {
          seq: env.seq,
          members: [...event.members],
          deadline: event.timeout_ms === null ? null : env.at_ms + event.timeout_ms,
        });
        break;
      case "wait_ended":
        this.waits.delete(event.member);
        break;
      case "later_set":
        this.lastLater = Math.max(this.lastLater, event.later);
        this.laters.set(event.later, {
          id: event.later,
          thread: event.thread,
          body: event.body,
          wake: [...event.wake],
          due_ms: event.due_ms,
          every_ms: event.every_ms,
          by: event.by,
          next_ms: event.due_ms,
        });
        break;
      case "later_fired": {
        const later = this.laters.get(event.later);
        if (later === undefined) break;
        if (later.every_ms === null) {
          // Posted for its one time: it is done.
          this.laters.delete(event.later);
          this.endedLaters.set(event.later, "posted");
          break;
        }
        // The first of its slots (`due_ms + k * every_ms`) after the one it was posted for.
        const k = Math.floor((event.slot_ms - later.due_ms) / later.every_ms) + 1;
        later.next_ms = later.due_ms + Math.max(0, k) * later.every_ms;
        break;
      }
      case "later_cancelled":
        if (this.laters.delete(event.later)) this.endedLaters.set(event.later, "cancelled");
        break;
      case "posted": {
        // The post it replaces is unpinned and leaves the dossier first.
        if (event.supersedes !== undefined) this.#supersede(event.supersedes, env.seq);
        const post: PostView = {
          seq: env.seq,
          thread: event.thread,
          at_ms: env.at_ms,
          author: event.author,
          kind: event.kind,
          body: event.body,
          wake: [...event.wake],
          refs: [...event.refs],
          reply_to: event.reply_to ?? null,
          origin: event.origin,
          pinned: false,
          supersedes: event.supersedes ?? null,
          superseded_by: null,
        };
        this.posts.push(post);
        if (event.pinned === true) this.#pin(post, event.author);
        // Waking someone in a thread invites them into it (a fold rule).
        const thread = this.threads.get(event.thread);
        if (thread !== undefined) {
          this.#addParticipants(
            thread,
            event.wake.filter((h) => h !== ALL),
            env.seq,
          );
        }
        break;
      }
      case "pin_changed": {
        const post = this.postAt(event.target);
        // A post that is not there or has been superseded keeps the dossier as it was (the board refuses both).
        if (post === undefined || post.superseded_by !== null) break;
        if (event.pinned) this.#pin(post, event.by);
        else this.#unpin(post.seq);
        break;
      }
    }
  }

  /**
   * True for the human and for a client (a person's tool): what they write or pin, only they
   * supersede or unpin.
   */
  isHumanLike(handle: Handle): boolean {
    return handle === HUMAN || this.members.get(handle)?.permission === "client";
  }

  /** Puts `post` in the dossier, in seq order; a pin by the human or a client makes the pin theirs. */
  #pin(post: PostView, by: Handle): void {
    post.pinned = true;
    if (!this.dossier.includes(post)) {
      let i = this.dossier.length;
      while (i > 0 && this.dossier[i - 1]!.seq > post.seq) i -= 1;
      this.dossier.splice(i, 0, post);
    }
    if (this.isHumanLike(by)) this.humanPins.add(post.seq);
  }

  /** Takes post `seq` out of the dossier, whoever pinned it. */
  #unpin(seq: BoardSeq): void {
    const i = this.dossier.findIndex((p) => p.seq === seq);
    if (i >= 0) this.dossier.splice(i, 1);
    const post = this.postAt(seq);
    if (post !== undefined) post.pinned = false;
    this.humanPins.delete(seq);
  }

  /** Post `old` is replaced by post `by`: unpinned and out of the dossier. The first supersede of a post stands. */
  #supersede(old: BoardSeq, by: BoardSeq): void {
    const post = this.postAt(old);
    if (post === undefined || post.superseded_by !== null) return;
    this.#unpin(old);
    post.superseded_by = by;
    this.superseded.set(old, by);
  }

  /**
   * Adds each handle not yet on an explicit list, from `seq` on. `human` is in every thread
   * (`wasParticipant`), so it is never added: a post that wakes the human, or a
   * `thread_participants_added` that names it, lists only the others. A thread created with
   * `human` on its list (#main) keeps it. `BoardStore` writes `participants_json` by the same rule.
   */
  #addParticipants(thread: FoldThread, handles: readonly Handle[], seq: BoardSeq): void {
    if (thread.participants === ALL) return;
    for (const h of handles) {
      if (h === HUMAN) continue;
      if (!thread.participants.includes(h)) {
        thread.participants.push(h);
        thread.joinedAt.set(h, seq);
      }
    }
  }

  threadBySlug(slug: string): FoldThread | undefined {
    for (const thread of this.threads.values()) if (thread.slug === slug) return thread;
    return undefined;
  }

  /** True when `handle` was a participant of `thread` at `seq`. `human` is in every thread. */
  wasParticipant(threadId: number, handle: Handle, seq: BoardSeq): boolean {
    if (handle === HUMAN) return true;
    const thread = this.threads.get(threadId);
    if (thread === undefined) return false;
    if (thread.participants === ALL) {
      const member = this.members.get(handle);
      return member !== undefined && member.joined_seq <= seq;
    }
    const joined = thread.joinedAt.get(handle);
    return joined !== undefined && joined <= seq;
  }

  /** True when `handle` participates in `thread` now. */
  participates(threadId: number, handle: Handle): boolean {
    return this.wasParticipant(threadId, handle, this.head);
  }

  /** The post at `seq`; undefined when that event is not a post. */
  postAt(seq: BoardSeq): PostView | undefined {
    let lo = 0;
    let hi = this.posts.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.posts[mid]!.seq < seq) lo = mid + 1;
      else hi = mid;
    }
    const p = this.posts[lo];
    return p !== undefined && p.seq === seq ? p : undefined;
  }

  activeMembers(): FoldMember[] {
    return [...this.members.values()].filter((m) => m.retired === null);
  }

  /** True when `handle` has been given the end of job `job`: its wait was answered with it, or it asked afterwards. */
  jobEndGiven(job: number, handle: Handle): boolean {
    return this.endedJobs.get(job)?.event.delivered_to.includes(handle) === true || this.#jobGiven.get(job)?.has(handle) === true;
  }

  /** The member's owner chain, nearest first. */
  ownerChain(handle: Handle): Handle[] {
    const out: Handle[] = [];
    let current = this.members.get(handle)?.owner ?? null;
    while (current !== null && !out.includes(current)) {
      out.push(current);
      current = this.members.get(current)?.owner ?? null;
    }
    return out;
  }

  /** Active members whose owner chain contains `handle`, deepest first, found through retired ones too. */
  subtree(handle: Handle): Handle[] {
    return subtree(this.members, handle);
  }
}

/** What `env` must tell `handle`, if anything. */
export function deliverable(handle: Handle, env: BoardEnvelope, fold: BoardFold): Deliverable | null {
  const event = env.event;
  // The end of a wait is told to the member that waited when it was met or timed out; when the
  // member was woken by something else, or passed, there is nothing to tell.
  if (event.type === "wait_ended") {
    if (event.member !== handle || (event.why !== "met" && event.why !== "timed_out")) return null;
    return { kind: "notified", seq: env.seq, from: SYSTEM, thread: GENERAL_THREAD, wait: event.why };
  }
  // A job's end is owed to its starter and to those that joined, unless they have been given it.
  if (event.type === "job_ended") {
    if (!event.owed.includes(handle) || fold.jobEndGiven(event.job, handle)) return null;
    return { kind: "notified", seq: env.seq, from: SYSTEM, thread: GENERAL_THREAD, job: event.job };
  }
  if (event.type !== "posted") return null;
  return postWakes(fold, handle, { ...event, seq: env.seq }) ? { kind: "notified", seq: env.seq, from: event.author, thread: event.thread } : null;
}

/**
 * True when the post wakes `handle`: it names `handle` in its `wake` list, or names `all` and
 * `handle` was in its thread when it was posted. `all` wakes neither the human nor a client (the
 * human's own session): only a post that names them does. A post never wakes its author.
 */
export function postWakes(fold: BoardFold, handle: Handle, post: { seq: BoardSeq; author: Handle; thread: number; wake: readonly Handle[] }): boolean {
  if (post.author === handle) return false;
  if (post.wake.includes(handle)) return true;
  return !fold.isHumanLike(handle) && post.wake.includes(ALL) && fold.wasParticipant(post.thread, handle, post.seq);
}

/**
 * True when `d` starts its member's run at once, without the wait for more agent posts: a post by
 * the human or the system, a job's end, a wait's end, or a post by a client (a person's tool).
 */
export function immediate(d: Deliverable, fold: BoardFold): boolean {
  return d.from === HUMAN || d.from === SYSTEM || fold.members.get(d.from)?.permission === "client";
}

/**
 * True when `wait` holds `d` back: it is a post by a member the wait is for. Nothing else is held: a
 * human or system post, a job's end, the end of a wait, a post by a member the wait is not for.
 */
export function heldBy(wait: FoldWait | undefined, d: Deliverable, fold: BoardFold): boolean {
  return wait !== undefined && !immediate(d, fold) && wait.members.includes(d.from);
}
