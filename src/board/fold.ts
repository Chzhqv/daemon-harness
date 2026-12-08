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
  type Handle,
  type JobEndedEvent,
  type Participants,
  type Permission,
  type PostView,
  type RetireReason,
} from "../proto/board.js";

export interface FoldMember {
  handle: Handle;
  permission: Permission;
  owner: Handle | null;
  driver: string | null;
  cwd: string;
  options: Record<string, unknown>;
  joined_seq: BoardSeq;
  joined_ms: number;
  retired: { at_ms: number; by: Handle; reason: RetireReason } | null;
}

export interface FoldThread {
  id: number;
  slug: string;
  title: string | null;
  created_by: Handle;
  participants: Participants;
  /** For an explicit list: the seq at which each handle joined. */
  joinedAt: Map<Handle, BoardSeq>;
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

/** What wakes a member: a post, or (`job` set) the end of a job it is owed. */
export type Deliverable = { kind: "notified"; seq: BoardSeq; from: Handle; thread: number; job?: number };

export class BoardFold {
  readonly id: BoardId;
  cwd = "";
  projectRoot = "";
  title: string | null = null;
  head: BoardSeq = 0;
  createdMs = 0;
  updatedMs = 0;
  archived = false;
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

  constructor(id: BoardId) {
    this.id = id;
  }

  apply(env: BoardEnvelope): void {
    this.head = env.seq;
    this.updatedMs = env.at_ms;
    const event = env.event;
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
        });
        this.threads.set(GENERAL_THREAD, {
          id: GENERAL_THREAD,
          slug: "general",
          title: null,
          created_by: HUMAN,
          participants: ALL,
          joinedAt: new Map(),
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
        });
        break;
      }
      case "thread_participants_added": {
        const thread = this.threads.get(event.thread);
        if (thread !== undefined) this.#addParticipants(thread, event.handles, env.seq);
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
      case "member_retired": {
        const member = this.members.get(event.handle);
        if (member !== undefined && member.retired === null) {
          member.retired = { at_ms: env.at_ms, by: event.by, reason: event.reason };
        }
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
      case "posted": {
        this.posts.push({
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
        });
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
    }
  }

  #addParticipants(thread: FoldThread, handles: readonly Handle[], seq: BoardSeq): void {
    if (thread.participants === ALL) return;
    for (const h of handles) {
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

  /** Active members whose owner chain contains `handle`, deepest first. */
  subtree(handle: Handle): Handle[] {
    const out: Handle[] = [];
    const visit = (owner: Handle): void => {
      for (const m of this.members.values()) {
        if (m.owner === owner && m.retired === null && !out.includes(m.handle)) {
          visit(m.handle);
          out.push(m.handle);
        }
      }
    };
    visit(handle);
    return out;
  }
}

/** What `env` must tell `handle`, if anything. */
export function deliverable(handle: Handle, env: BoardEnvelope, fold: BoardFold): Deliverable | null {
  const event = env.event;
  // A job's end is owed to its starter and to those that joined, unless they have been given it.
  if (event.type === "job_ended") {
    if (!event.owed.includes(handle) || fold.jobEndGiven(event.job, handle)) return null;
    return { kind: "notified", seq: env.seq, from: SYSTEM, thread: GENERAL_THREAD, job: event.job };
  }
  if (event.type !== "posted") return null;
  if (event.author === handle) return null;
  const direct = event.wake.includes(handle);
  const broadcast = handle !== HUMAN && event.wake.includes(ALL) && fold.wasParticipant(event.thread, handle, env.seq);
  return direct || broadcast ? { kind: "notified", seq: env.seq, from: event.author, thread: event.thread } : null;
}
