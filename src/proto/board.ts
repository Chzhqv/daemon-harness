/**
 * Board protocol: the durable board log (`BoardEvent`) and each member's private trace log
 * (`TraceEvent`). Wire names are snake_case.
 *
 * As in `events.ts`, objects are loose: an unknown field is kept, never rejected.
 */
import { z } from "zod";
import { ContentSchema, SettleReasonSchema, StopSchema, UsageSchema } from "./events.js";

// ---------------------------------------------------------------- ids and handles

export type BoardId = number;
export type BoardSeq = number;
export type TraceSeq = number;
export type Handle = string;

export const HUMAN = "human";
export const SYSTEM = "system";
export const ALL = "all";
const RESERVED = new Set([HUMAN, SYSTEM, ALL]);

/** `#main`: the private human <-> lead room. */
export const MAIN_THREAD = 1;
/** `#general`: the shared room every member is in. */
export const GENERAL_THREAD = 2;

/**
 * Worker posts in a row that wake someone in one thread, with no post by the human, a lead or the
 * system in between, before the daemon's `[wake-guard]` notice wakes the lead. The lead's briefing
 * quotes it, so it is here, where both can take it.
 */
export const WAKE_GUARD_STREAK = 10;

const HANDLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** True for a handle a member may take: lowercase, starts with a letter, not reserved. */
export function isMemberHandle(handle: string): boolean {
  return HANDLE_RE.test(handle) && !RESERVED.has(handle);
}

/**
 * A topic thread's slug, and a handle in a thread's participants: lowercase, and it may start with a
 * digit (`[a-z0-9][a-z0-9_-]{0,31}`).
 */
const THREAD_SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

export function isThreadSlug(slug: string): boolean {
  return THREAD_SLUG_RE.test(slug);
}

export function formatBoardId(id: BoardId): string {
  return `b${id}`;
}

/** "b3" or "3" -> 3; anything else -> null. */
export function parseBoardId(text: string): BoardId | null {
  const m = /^b?(\d+)$/.exec(text.trim());
  if (m === null) return null;
  const n = Number(m[1]);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

// ---------------------------------------------------------------- shared shapes

const SeqSchema = z.number().int().nonnegative();
const HandleSchema = z.string().min(1);

export const PermissionSchema = z.enum(["client", "orchestrator", "worker"]);
export type Permission = z.infer<typeof PermissionSchema>;

/** `"all"` or a list of handles. */
export const ParticipantsSchema = z.union([z.literal("all"), z.array(HandleSchema)]);
export type Participants = z.infer<typeof ParticipantsSchema>;

export const PostKindSchema = z.enum(["chat", "finding", "decision", "artifact", "system"]);
export type PostKind = z.infer<typeof PostKindSchema>;

export const RetireReasonSchema = z.enum(["done", "killed", "idle"]);
export type RetireReason = z.infer<typeof RetireReasonSchema>;

// ---------------------------------------------------------------- board events

const CreatedSchema = z.looseObject({
  type: z.literal("created"),
  cwd: z.string(),
  project_root: z.string(),
  title: z.string().nullable().optional(),
});

const ThreadCreatedSchema = z.looseObject({
  type: z.literal("thread_created"),
  thread: z.number().int().positive(),
  slug: z.string(),
  title: z.string().nullable().optional(),
  created_by: HandleSchema,
  participants: ParticipantsSchema,
});

const ThreadParticipantsAddedSchema = z.looseObject({
  type: z.literal("thread_participants_added"),
  thread: z.number().int().positive(),
  handles: z.array(HandleSchema),
});

/**
 * A topic thread put away: by the automatic archive, once every worker in it is retired and nothing
 * in it waits on the human, or by the `thread` tool's `archive`. It leaves the threads members are
 * told of. Never `#main` or `#general`.
 */
const ThreadArchivedSchema = z.looseObject({
  type: z.literal("thread_archived"),
  thread: z.number().int().positive(),
});

/**
 * An archived thread opened again: by a post into it (written just before that post), or by the
 * `thread` tool's `archive` with `archived: false`.
 */
const ThreadReopenedSchema = z.looseObject({
  type: z.literal("thread_reopened"),
  thread: z.number().int().positive(),
});

/** A thread's title set by the `thread` tool's `rename`; null clears it. */
const ThreadRenamedSchema = z.looseObject({
  type: z.literal("thread_renamed"),
  thread: z.number().int().positive(),
  title: z.string().nullable(),
});

const MemberAddedSchema = z.looseObject({
  type: z.literal("member_added"),
  handle: HandleSchema,
  driver: z.string().nullable().optional(),
  permission: PermissionSchema,
  owner: HandleSchema.nullable().optional(),
  cwd: z.string(),
  options: z.record(z.string(), z.unknown()).default({}),
});

const MemberRetiredSchema = z.looseObject({
  type: z.literal("member_retired"),
  handle: HandleSchema,
  by: HandleSchema,
  reason: RetireReasonSchema,
});

const PostedSchema = z.looseObject({
  type: z.literal("posted"),
  thread: z.number().int().positive(),
  author: HandleSchema,
  kind: PostKindSchema,
  body: z.string(),
  /** Who this post wakes: explicit, never parsed from the body. */
  wake: z.array(HandleSchema).default([]),
  /** `@handle`s written in the body: rendered, never waking. */
  refs: z.array(HandleSchema).default([]),
  reply_to: SeqSchema.nullable().optional(),
  origin: z.enum(["explicit", "system"]),
  /** Pinned as it was posted: it is in the board's dossier until it is unpinned or superseded. Absent: not pinned. */
  pinned: z.boolean().optional(),
  /** The seq of an earlier post this one replaces: that post is unpinned, leaves the dossier and is marked superseded. */
  supersedes: SeqSchema.optional(),
});

/**
 * Post `target` pinned into the board's dossier, or unpinned from it, after it was posted. `by`
 * changed it: the lead, the human or a client. A pin by the human or a client makes the pin theirs.
 */
const PinChangedSchema = z.looseObject({
  type: z.literal("pin_changed"),
  target: SeqSchema,
  pinned: z.boolean(),
  by: HandleSchema,
});

/** The board is put away: hidden from lists, its runs stopped, no posts or wakes until restored. */
const ArchivedSchema = z.looseObject({ type: z.literal("archived"), by: HandleSchema });
const RestoredSchema = z.looseObject({ type: z.literal("restored"), by: HandleSchema });

/**
 * The human gave the board a budget (`usd_micros`, over the recorded cost of all its runs), or took
 * it away (null: none, whatever the config's default is). It ends an earlier `budget_reached`.
 */
const BudgetSetSchema = z.looseObject({
  type: z.literal("budget_set"),
  usd_micros: z.number().int().positive().nullable(),
  by: HandleSchema,
});

/** The recipes a board can work by. `candidates`: several workers try the same task, one command checks every branch, a branch that passes is merged. */
export const RECIPES = ["candidates"] as const;
export const RecipeSchema = z.enum(RECIPES);
export type Recipe = z.infer<typeof RecipeSchema>;

/** A check of the branches: how long its command may run in one worktree unless the caller says, and at most. */
export const BRANCH_CHECK_MS = 10 * 60_000;
export const BRANCH_CHECK_MOST_MS = 60 * 60_000;

/** The human gave the board a recipe, or took it away (null). With `candidates` its lead is offered `branches_check`. */
const RecipeSetSchema = z.looseObject({
  type: z.literal("recipe_set"),
  recipe: RecipeSchema.nullable(),
  by: HandleSchema,
});

/**
 * The human had the daemon merge a member's branch into the branch the main checkout has checked
 * out (`target`); `head` is that branch's commit after the merge. Git holds the merge itself: this
 * records who asked and when. Written with the post that says so.
 */
const BranchMergedSchema = z.looseObject({
  type: z.literal("branch_merged"),
  handle: HandleSchema,
  branch: z.string(),
  target: z.string(),
  head: z.string(),
  by: HandleSchema,
});

/** One branch in a check: how the command ended in the branch's worktree, and the commit it ran on. */
export const BranchCheckResultSchema = z.looseObject({
  handle: HandleSchema,
  branch: z.string(),
  /** The worktree's HEAD when the command started; null when it could not be read. */
  head: z.string().nullable(),
  /** Files changed or new in the worktree and not committed when the command started: the command saw them, a merge of the branch would not have them. */
  uncommitted: z.number().int().nonnegative(),
  /** `exited`, `timed_out`, `stopped` or what else the job engine says; `not_run` when the command could not be started. */
  ended: z.string(),
  exit_code: z.number().int().nullable(),
  ms: z.number().int().nonnegative(),
  /** The end of the command's output, cut. */
  tail: z.string(),
});
export type BranchCheckResult = z.infer<typeof BranchCheckResultSchema>;

/** A check of the branches began: one command, to run in the worktree of each of `handles`. Open until a `branches_checked` follows. */
const BranchesCheckStartedSchema = z.looseObject({
  type: z.literal("branches_check_started"),
  by: HandleSchema,
  command: z.string(),
  handles: z.array(HandleSchema),
});

/**
 * The check ended: a branch passed when its command exited 0. `interrupted`: the daemon went down
 * while it ran, so there are no results; written at the daemon's next start.
 */
const BranchesCheckedSchema = z.looseObject({
  type: z.literal("branches_checked"),
  by: HandleSchema,
  command: z.string(),
  results: z.array(BranchCheckResultSchema),
  interrupted: z.boolean().default(false),
});

/** The board's runs have cost its budget, and a member's run was held back for it: written once per budget, with the post that says so. */
const BudgetReachedSchema = z.looseObject({
  type: z.literal("budget_reached"),
  limit_usd_micros: z.number().int().positive(),
  spent_usd_micros: z.number().int().nonnegative(),
});

/**
 * The human has seen what waited for them on this board up to `through`: the posts until then that
 * woke them are no longer listed as waiting (`board.attention`). It tells no member anything, wakes
 * nobody, and is not a change of the board (`updated_ms` stays).
 */
const HumanSeenSchema = z.looseObject({
  type: z.literal("human_seen"),
  through: SeqSchema,
});

// ---------------------------------------------------------------- jobs

/**
 * A job is one command the daemon runs for a member: `j<n>`, numbered per board. Its facts are board
 * events, so a restart knows which jobs were running and who is owed their end.
 */
export type JobId = number;

export function formatJobId(id: JobId): string {
  return `j${id}`;
}

const JobIdSchema = z.number().int().positive();

/**
 * How a job ended. `exited`: it ended by itself, with `exit_code`. `signalled`: a signal that was
 * not the daemon's killed it. `stopped`: someone stopped it (`stopped_by`, `reason`). `timed_out`:
 * it ran past its time limit and the daemon stopped it. `lost`: the daemon was not running when it
 * ended, so how it ended is not known.
 */
export const JobEndSchema = z.enum(["exited", "signalled", "stopped", "timed_out", "lost"]);
export type JobEnd = z.infer<typeof JobEndSchema>;

/** Why a job someone was waiting for went to the background: the wait was cut, or the caller went away. */
export const JobMoveSchema = z.enum(["wait_cut", "caller_gone"]);
export type JobMove = z.infer<typeof JobMoveSchema>;

/** Written when the command's process exists and before it may start: the gate opens after the commit. */
const JobSpawnedSchema = z.looseObject({
  type: z.literal("job_spawned"),
  job: JobIdSchema,
  owner: HandleSchema,
  /** The command, cut at 1,000 characters. */
  command: z.string(),
  cwd: z.string(),
  /** The leader's pid and start time: together they name one process, whatever reuses the pid later. */
  pid: z.number().int().positive(),
  start: z.string(),
  /** The file its output goes to. */
  log: z.string(),
  /** False for a job nobody waits for from its start. */
  foreground: z.boolean(),
  /** The time limit the caller asked for; null: only the default one, which a move to the background lifts. */
  timeout_ms: z.number().int().positive().nullable(),
});

const JobMovedSchema = z.looseObject({
  type: z.literal("job_moved"),
  job: JobIdSchema,
  why: JobMoveSchema,
  /** How long it had run when it was moved. */
  after_ms: z.number().int().nonnegative(),
});

/** A member ran the same command in the same folder while the job was running, and waits for it too. */
const JobJoinedSchema = z.looseObject({
  type: z.literal("job_joined"),
  job: JobIdSchema,
  member: HandleSchema,
});

/** Who is stopping a job and why: written before its first signal, so its end can say so after a crash too. */
const JobStopSchema = z.looseObject({
  type: z.literal("job_stop"),
  job: JobIdSchema,
  by: HandleSchema,
  reason: z.string(),
  /** True when the reason is the job's own time limit. */
  timeout: z.boolean().default(false),
});

/** A job's end, readable by itself: no other event is needed to tell its owner what happened. */
const JobEndedSchema = z.looseObject({
  type: z.literal("job_ended"),
  job: JobIdSchema,
  owner: HandleSchema,
  command: z.string(),
  cwd: z.string(),
  ended: JobEndSchema,
  /** Null when it did not end by an exit, or the code is not known. */
  exit_code: z.number().int().nullable(),
  /** The signal that killed the command, when one did. */
  signal: z.string().nullable(),
  /** Who stopped it and why, when someone did. */
  stopped_by: HandleSchema.nullable(),
  reason: z.string().nullable(),
  /** How long it ran; null when that is not known (`lost`). */
  ms: z.number().int().nonnegative().nullable(),
  /** The last lines of its output: at most 20, about 4 KiB. */
  tail: z.string(),
  /** Its log file; null when a waiter was given the whole output and the file was removed. */
  log: z.string().nullable(),
  /** The members whose wait was answered with this result; empty when nobody has been given it. */
  delivered_to: z.array(HandleSchema).default([]),
  /**
   * The members this end is owed to: each is told of it by a message of its own, which wakes it.
   * For a job that ended in the background: the member that started it and each that joined,
   * less those in `delivered_to`. Empty for a job that never left the foreground (its starter's
   * own call was given the end, or was stopped with it). For a job a restart found: everyone it
   * concerned, since nobody was given anything.
   */
  owed: z.array(HandleSchema).default([]),
  /** The pids of processes it started that could not be stopped. */
  remained: z.array(z.number().int().positive()).default([]),
});

/**
 * A member was given a job's end after the job had ended, by asking for it (`job_wait`): it is not
 * told of that end again.
 */
const JobDeliveredSchema = z.looseObject({
  type: z.literal("job_delivered"),
  job: JobIdSchema,
  member: HandleSchema,
});

// ---------------------------------------------------------------- waits

/**
 * A member waits for others (`board_pass` with `await`): until the wait ends, a wake whose only
 * cause is posts by the members it waits for is held, and it is woken once, when all of them have
 * stopped or when `timeout_ms` has passed since this event. A later `wait_armed` of the same member
 * replaces this one; its retirement ends it.
 */
const WaitArmedSchema = z.looseObject({
  type: z.literal("wait_armed"),
  member: HandleSchema,
  members: z.array(HandleSchema).min(1),
  /** How long it may last, in ms from this event; null: until they have all stopped. */
  timeout_ms: z.number().int().positive().nullable().default(null),
});

/**
 * How a wait ended. `met`: every member it waited for had stopped. `timed_out`: its time limit passed
 * first. Both are a message to the member that waited, and start its run. `woken`: a human post, a
 * job's end or a post by a member it did not wait for woke it. `passed`: it passed without `await`.
 */
export const WaitEndSchema = z.enum(["met", "timed_out", "woken", "passed"]);
export type WaitEnd = z.infer<typeof WaitEndSchema>;

const WaitEndedSchema = z.looseObject({
  type: z.literal("wait_ended"),
  member: HandleSchema,
  why: WaitEndSchema,
  /** The members it waited for. */
  members: z.array(HandleSchema),
  /** For `timed_out`: those of them still at work. */
  working: z.array(HandleSchema).default([]),
});

// ---------------------------------------------------------------- later posts

/** A later post's number: counted from 1 per board. */
const LaterIdSchema = z.number().int().positive();

/**
 * A post the human made for later (`daemon post --in`, `--at`, `--every`): the daemon posts `body`
 * as `by` in `thread`, waking `wake`, at `due_ms`, and with `every_ms` again at every interval after
 * that (`due_ms + k * every_ms`). The thread and the wake list were settled when it was made.
 */
const LaterSetSchema = z.looseObject({
  type: z.literal("later_set"),
  later: LaterIdSchema,
  thread: z.number().int().positive(),
  body: z.string(),
  wake: z.array(HandleSchema).default([]),
  /** Its first slot, in ms since the epoch. */
  due_ms: z.number().int().nonnegative(),
  /** The interval of one that repeats; null: it is posted once. */
  every_ms: z.number().int().positive().nullable(),
  by: HandleSchema,
});

/**
 * A later post was made for the slot `slot_ms`: `post` is the seq of its `posted` event, written in
 * the same transaction, so a slot is posted and marked, or neither. A slot that passed while nothing
 * could fire (no daemon ran, the board was archived) has no event: the latest such slot has one.
 */
const LaterFiredSchema = z.looseObject({
  type: z.literal("later_fired"),
  later: LaterIdSchema,
  slot_ms: z.number().int().nonnegative(),
  post: SeqSchema,
});

/** A later post was cancelled: by the human, or by the system when it could not be posted. */
const LaterCancelledSchema = z.looseObject({
  type: z.literal("later_cancelled"),
  later: LaterIdSchema,
  by: HandleSchema,
});

export const BoardEventSchema = z.discriminatedUnion("type", [
  CreatedSchema,
  ThreadCreatedSchema,
  ThreadParticipantsAddedSchema,
  ThreadArchivedSchema,
  ThreadReopenedSchema,
  ThreadRenamedSchema,
  MemberAddedSchema,
  MemberRetiredSchema,
  PostedSchema,
  PinChangedSchema,
  ArchivedSchema,
  RestoredSchema,
  BudgetSetSchema,
  BudgetReachedSchema,
  RecipeSetSchema,
  BranchMergedSchema,
  BranchesCheckStartedSchema,
  BranchesCheckedSchema,
  HumanSeenSchema,
  JobSpawnedSchema,
  JobMovedSchema,
  JobJoinedSchema,
  JobStopSchema,
  JobEndedSchema,
  JobDeliveredSchema,
  WaitArmedSchema,
  WaitEndedSchema,
  LaterSetSchema,
  LaterFiredSchema,
  LaterCancelledSchema,
]);
export type BoardEvent = z.infer<typeof BoardEventSchema>;
export type WaitEndedEvent = z.infer<typeof WaitEndedSchema>;
export type PostedEvent = z.infer<typeof PostedSchema>;
export type PinChangedEvent = z.infer<typeof PinChangedSchema>;
export type MemberAddedEvent = z.infer<typeof MemberAddedSchema>;
export type JobSpawnedEvent = z.infer<typeof JobSpawnedSchema>;
export type JobEndedEvent = z.infer<typeof JobEndedSchema>;

export interface BoardEnvelope {
  board: BoardId;
  seq: BoardSeq;
  at_ms: number;
  event: BoardEvent;
}

// ---------------------------------------------------------------- trace events

export const WakeReasonSchema = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("notified"), seq: SeqSchema, from: HandleSchema }),
  /** The member's last run was interrupted (a daemon crash or stop) and is picked up again. */
  z.looseObject({ kind: z.literal("resumed"), seq: SeqSchema, from: HandleSchema }),
]);
export type WakeReason = z.infer<typeof WakeReasonSchema>;

const TraceRunStartedSchema = z.looseObject({
  type: z.literal("run_started"),
  run: z.number().int().positive(),
  from_board_seq: SeqSchema,
  to_board_seq: SeqSchema,
  trigger: WakeReasonSchema,
});

/** Text the daemon put into the member's context: the wake prompt with the new posts. */
const TraceContextSchema = z.looseObject({
  type: z.literal("context"),
  kind: z.string(),
  text: z.string(),
});

const TraceAssistantSchema = z.looseObject({
  type: z.literal("assistant_message"),
  run: z.number().int().nonnegative(),
  model: z.string(),
  content: z.array(ContentSchema),
  usage: UsageSchema,
  stop: StopSchema,
});

const TraceToolResultSchema = z.looseObject({
  type: z.literal("tool_result"),
  call_id: z.string(),
  cell: z.number().int().nonnegative(),
  content: z.array(ContentSchema),
  is_error: z.boolean(),
  ms: z.number().int().nonnegative(),
});

/**
 * Posts that arrived while the member was working, handed to it between two model calls. They extend
 * the run: its settle moves the cursor to `to_board_seq`.
 */
const TraceInboxSchema = z.looseObject({
  type: z.literal("inbox"),
  run: z.number().int().positive(),
  from_board_seq: SeqSchema,
  to_board_seq: SeqSchema,
  text: z.string(),
});

/**
 * A worker passed with `retire` in run `run`, when the board's head was `board_seq`: it retires as
 * the run settles, unless something for it arrives after that seq (a post that wakes it, a job's end
 * it is owed), which drops the retire. A run that does not settle `done` or `error` with its cursor
 * moved leaves work for it, and drops it too.
 */
const TraceRetireArmedSchema = z.looseObject({
  type: z.literal("retire_armed"),
  run: z.number().int().positive(),
  board_seq: SeqSchema,
});

/** The run moved to its fallback model after `from` failed for good; the rest of the run uses `to`. */
const TraceModelSwitchedSchema = z.looseObject({
  type: z.literal("model_switched"),
  run: z.number().int().positive(),
  from: z.string(),
  to: z.string(),
  error: z.string(),
});

/** The model summarised its history; from here on the summary stands in for every event before this one. */
const TraceCompactedSchema = z.looseObject({
  type: z.literal("compacted"),
  run: z.number().int().positive(),
  summary: z.string(),
  model: z.string(),
  usage: UsageSchema,
  tokens_before: z.number().int().nonnegative(),
});

/** A whole number of bytes or posts. */
const Whole = z.number().int().nonnegative();

/**
 * What the board gave a run, by section: at its start (`at: "start"`), after the context rows of
 * that start, and with each inbox delivery (`at: "inbox"`), after its inbox rows. Each section is
 * named (`dossier`, `threads`, `roster`, `job j<n>`, `interrupted`, `wait`, `posts`, `files`) with its size in
 * bytes, in the order given; `bytes` is their sum, the size of the texts of those rows. `posts` says
 * how the posts since the cursor were given: with their body, as a one-line headline, counted in
 * the closing note, or left out because the member is not in their thread. Standing project context
 * (environment, instructions, skills, memory) is not part of the wake and is not listed.
 */
const TraceWakeSectionsSchema = z.looseObject({
  type: z.literal("wake_sections"),
  run: z.number().int().positive(),
  at: z.enum(["start", "inbox"]),
  bytes: Whole,
  sections: z.array(z.looseObject({ name: z.string(), bytes: Whole })),
  posts: z.looseObject({ bodies: Whole, headlines: Whole, noted: Whole, other_threads: Whole }),
});
export type WakeSectionsEvent = z.infer<typeof TraceWakeSectionsSchema>;

/**
 * Claude Code compacted a Claude Code member's session during this run (its `system` frame of
 * subtype `compact_boundary`). The session no longer holds what it was told before, so its next run
 * that reaches the model is given `[you]` and every standing section again, as a new session is.
 * `trigger` and `tokens_before` are what the frame's `compact_metadata` said, when it said them.
 */
const TraceClaudeCompactedSchema = z.looseObject({
  type: z.literal("claude_compacted"),
  run: z.number().int().positive(),
  trigger: z.string().optional(),
  tokens_before: Whole.optional(),
});

const TraceRunSettledSchema = z.looseObject({
  type: z.literal("run_settled"),
  run: z.number().int().positive(),
  reason: SettleReasonSchema,
  error: z.string().nullable().optional(),
  /** The board cursor this settle moved to; absent when it did not move (an interrupted run). */
  cursor: SeqSchema.nullable().optional(),
  /** Stopped by a usage limit: the member is on hold, and only a wake after this seq runs it... */
  held_through: SeqSchema.optional(),
  /** ...or this time (ms), a little after the limit resets. Absent: no reset is known, or it is not to resume by itself. */
  held_until: Whole.optional(),
});

export const TraceEventSchema = z.discriminatedUnion("type", [
  TraceRunStartedSchema,
  TraceContextSchema,
  TraceModelSwitchedSchema,
  TraceCompactedSchema,
  TraceClaudeCompactedSchema,
  TraceInboxSchema,
  TraceWakeSectionsSchema,
  TraceAssistantSchema,
  TraceToolResultSchema,
  TraceRetireArmedSchema,
  TraceRunSettledSchema,
]);
export type TraceEvent = z.infer<typeof TraceEventSchema>;

export interface TraceEnvelope {
  board: BoardId;
  handle: Handle;
  seq: TraceSeq;
  at_ms: number;
  event: TraceEvent;
}

// ---------------------------------------------------------------- views

export type MemberState =
  | { state: "waiting" }
  | { state: "working"; run: number; since: number }
  | { state: "retired"; at_ms: number; by: Handle; reason: RetireReason };

export interface MemberInfo {
  handle: Handle;
  permission: Permission;
  owner: Handle | null;
  driver: string | null;
  cwd: string;
  options: Record<string, unknown>;
  joined_seq: BoardSeq;
  joined_ms: number;
  board_cursor: BoardSeq;
  status: MemberState;
}

export interface ThreadInfo {
  id: number;
  slug: string;
  title: string | null;
  created_by: Handle;
  participants: Participants;
  /** Put away once its workers are retired and nothing waits on the human, or by the `thread` tool; a post opens it again. */
  archived: boolean;
}

export interface PostView {
  seq: BoardSeq;
  thread: number;
  at_ms: number;
  author: Handle;
  kind: PostKind;
  body: string;
  wake: Handle[];
  refs: Handle[];
  reply_to: BoardSeq | null;
  origin: "explicit" | "system";
  /** In the board's dossier now: pinned, and not superseded. */
  pinned: boolean;
  /** The earlier post this one replaces. */
  supersedes: BoardSeq | null;
  /** The later post that replaced this one; a superseded post is never pinned. */
  superseded_by: BoardSeq | null;
}

/** An open later post, as `board.laters` lists it. */
export interface LaterView {
  board: BoardId;
  later: number;
  thread: number;
  /** The thread's slug. */
  slug: string;
  body: string;
  wake: Handle[];
  /** The slot it is due at next, in ms since the epoch. */
  due_ms: number;
  /** The interval of one that repeats; null: it is posted once. */
  every_ms: number | null;
  by: Handle;
}

export interface BoardInfo {
  id: BoardId;
  cwd: string;
  project_root: string;
  title: string | null;
  head_seq: BoardSeq;
  created_ms: number;
  updated_ms: number;
  /** Members currently in a run. */
  working: number;
  /**
   * Members in no run that have not stopped, as a wait counts it: something for them is after their
   * cursor, such as a wake by agent posts that the delay still holds back (up to 8 s), so a run of
   * theirs is still to come.
   */
  due: number;
  /** Put away: hidden from lists by default; nobody posts or runs until it is restored. */
  archived: boolean;
  /** The board's budget and what its runs have cost, in micro-dollars; null: it has none. `held`: it is spent, so no run starts; `waiting`: the members with work that waits for that. */
  budget: { limit_usd_micros: number; spent_usd_micros: number; held: boolean; waiting: number } | null;
  /** The recipe the board works by; null: none. */
  recipe: Recipe | null;
}

/** A post that `board.search` found. */
export interface SearchResult {
  board: BoardId;
  board_title: string | null;
  seq: BoardSeq;
  thread: number;
  thread_slug: string;
  author: Handle;
  at_ms: number;
  /** The later post that replaced this one. */
  superseded_by: BoardSeq | null;
  /** The body as one line around the first match, cut to about 160 characters. */
  snippet: string;
  body: string;
}

// ---------------------------------------------------------------- ledger

const Count = z.number().int().nonnegative();

/**
 * The failed calls by kind (they add up to `failed_calls`), and what the shell was used for. Absent in
 * a ledger written before these were counted.
 */
const ShellCountsShape = {
  /** A shell command that ran and exited non-zero. */
  failed_exit: Count.default(0),
  /** A shell command that could not run, was killed or timed out. */
  failed_killed: Count.default(0),
  /** A board, file or other tool that was refused or called wrongly. */
  failed_refused: Count.default(0),
  /** Shell commands. */
  shell_calls: Count.default(0),
  /** Shell commands that only read or search: cat, sed, head, tail, rg, grep, find, ls. */
  shell_reads: Count.default(0),
  /** Shell commands that start with `cd <dir> &&`. */
  shell_cd: Count.default(0),
  /** Shell commands that ran longer than 60 s. */
  shell_long: Count.default(0),
  /** Shell commands identical to an earlier one on the same board. */
  shell_repeats: Count.default(0),
};

const LedgerTotalsShape = {
  runs: Count,
  /** Model calls. */
  calls: Count,
  /** Tool calls that were answered, and how many of those answers were errors. */
  tool_calls: Count,
  failed_calls: Count,
  ...ShellCountsShape,
  /** Input tokens that were neither read from nor written to the cache. */
  input: Count,
  cache_read: Count,
  cache_write: Count,
  output: Count,
  cost_usd_micros: Count,
  /** Time spent in runs; a run still going counts up to now. */
  duration_ms: Count,
};
export const LedgerTotalsSchema = z.looseObject(LedgerTotalsShape);
export type LedgerTotals = z.infer<typeof LedgerTotalsSchema>;

/**
 * How much a model was given to read at one call: its input, cache-read and cache-write tokens
 * together. It is how full the member's context was. A call that compacts the history counts, and
 * the call after it is small again. Only a row that is one model call says it: a Claude Code row
 * without a message id holds the tokens of several calls together, and is left out. Absent in a
 * ledger from a daemon that does not count them yet (a new CLI beside a daemon not yet restarted).
 */
const PromptSizeShape = {
  /** At the last call that says it; 0 when none does. For a member: of its last run that says one. */
  prompt_last: Count.default(0),
  /** At the largest call. */
  prompt_max: Count.default(0),
};

/** One run of one member, as the ledger shows it. */
export const LedgerRunSchema = z.looseObject({
  handle: HandleSchema,
  run: z.number().int().positive(),
  driver: z.string().nullable(),
  /** The model of the run's last call; null before its first. */
  model: z.string().nullable(),
  started_ms: Count,
  /** Null while the run is going. */
  duration_ms: Count.nullable(),
  calls: Count,
  tool_calls: Count,
  failed_calls: Count,
  ...ShellCountsShape,
  input: Count,
  cache_read: Count,
  cache_write: Count,
  output: Count,
  cost_usd_micros: Count,
  /**
   * The run used tokens and nobody said what they cost, so its `cost_usd_micros` of 0 is not its
   * cost: a Claude Code run that was stopped before Claude Code's result, the only place it says
   * what a turn cost. Absent in a ledger from a daemon that does not say it yet.
   */
  cost_unreported: z.boolean().default(false),
  ...PromptSizeShape,
  /** `held`: stopped at a usage limit, waiting for a new wake. `running`: not settled. */
  outcome: z.enum(["done", "aborted", "error", "interrupted", "held", "running"]),
  /** It redid posts of a run that was interrupted. */
  resumed: z.boolean(),
  model_switches: Count,
  compactions: Count,
  error: z.string().nullable(),
});
export type LedgerRun = z.infer<typeof LedgerRunSchema>;

export const BoardLedgerSchema = z.looseObject({
  board: z.number().int().positive(),
  /** Every run, in the order they started. */
  runs: z.array(LedgerRunSchema),
  /** Each member that has run, with the sum of its runs. */
  members: z.array(z.looseObject({ handle: HandleSchema, driver: z.string().nullable(), model: z.string().nullable(), ...LedgerTotalsShape, ...PromptSizeShape })),
  /** `cost_unreported`: how many runs have tokens and no cost (see the run's field); the total's cost leaves theirs out. */
  total: z.looseObject({ ...LedgerTotalsShape, errors: Count, interrupted: Count, held: Count, running: Count, resumed: Count, cost_unreported: Count.default(0) }),
});
export type BoardLedger = z.infer<typeof BoardLedgerSchema>;

// ---------------------------------------------------------------- usage over every board

const UsageTotalsShape = {
  /** Runs with a model reply in this row's part of the report. */
  runs: Count,
  /** Model calls. */
  calls: Count,
  /** Input tokens that were neither read from nor written to the cache. */
  input: Count,
  cache_read: Count,
  cache_write: Count,
  output: Count,
  cost_usd_micros: Count,
};
export const UsageTotalsSchema = z.looseObject(UsageTotalsShape);
export type UsageTotals = z.infer<typeof UsageTotalsSchema>;

/**
 * Some model calls: how many, their whole input (plain, read from the cache and written to it), the
 * part read from the cache and the part written to it. After a pause longer than the cache's
 * lifetime the read part is small and the written part is the whole conversation. `cache_write` is
 * absent from a daemon that does not say it yet.
 */
const UsageIdleSchema = z.looseObject({ calls: Count, input_side: Count, cache_read: Count, cache_write: Count.default(0) });

/** Where the tokens and the money went over every board, read from the members' traces. */
export const UsageReportSchema = z.looseObject({
  /** Only model replies recorded at or after this time are counted; null: all of them. */
  since_ms: Count.nullable(),
  /** Boards with a model reply in the report. */
  boards: Count,
  total: UsageTotalsSchema,
  /** Costliest first, like `by_model` and `by_board`. */
  by_driver: z.array(z.looseObject({ driver: z.string(), ...UsageTotalsShape })),
  by_model: z.array(z.looseObject({ model: z.string(), ...UsageTotalsShape })),
  by_board: z.array(z.looseObject({ board: z.number().int().positive(), title: z.string().nullable(), ...UsageTotalsShape })),
  /** The daemon's local days (`YYYY-MM-DD`), oldest first. */
  by_day: z.array(z.looseObject({ day: z.string(), ...UsageTotalsShape })),
  /**
   * By what started the run: a post of the human (a client of the board, their own session,
   * included), of another member or of the daemon (a job's end, a health note, a restart), or the
   * daemon picking up a run that was interrupted. Costliest first.
   */
  by_cause: z.array(z.looseObject({ cause: z.enum(["human", "member", "system", "resumed"]), ...UsageTotalsShape })),
  /**
   * The model calls by the time from the same member's request before to this one (a request is
   * timed at the trace row before its reply's). A provider keeps a cached
   * prompt for 5 minutes or for an hour after its last use, so these are the calls that either
   * lifetime covers, and the ones no cache covers.
   */
  idle: z.looseObject({
    /** A member's first call: there is nothing of its own to read. */
    first: UsageIdleSchema,
    within_5m: UsageIdleSchema,
    within_1h: UsageIdleSchema,
    over_1h: UsageIdleSchema,
  }),
});
export type UsageReport = z.infer<typeof UsageReportSchema>;

// ---------------------------------------------------------------- what waits for the human

/** One thing that waits for the human on a board. */
export const AttentionItemSchema = z.looseObject({
  board: z.number().int().positive(),
  title: z.string().nullable(),
  /** `post`: a post that woke the human and has no answer of theirs after it in its thread. `hold`: a member on hold at a usage limit. */
  kind: z.enum(["post", "hold"]),
  /** Who wrote the post, or who is on hold. */
  from: HandleSchema,
  /** The post's thread, by slug; null for a hold. */
  thread: z.string().nullable(),
  /** The post's seq: seeing the board through it (`board.seen`) takes the post out. For a hold, the board seq its held run had read; a hold cannot be marked seen. */
  seq: SeqSchema,
  /** When the post was written, or the hold began. */
  at_ms: Count,
  /** The post's body, or what the provider said of the limit. */
  text: z.string(),
  /** For a hold: when the member goes on by itself (ms); null: only a post that wakes it does, or it is a post. */
  resumes_ms: Count.nullable(),
  /** The post's author has been retired since it wrote: an answer cannot wake it. False for a hold. */
  from_retired: z.boolean().default(false),
});
export type AttentionItem = z.infer<typeof AttentionItemSchema>;
// ---------------------------------------------------------------- recap

/** A post as a recap quotes it. */
const RecapPostSchema = z.looseObject({
  seq: Count,
  thread: z.number().int().positive(),
  /** The thread's slug. */
  slug: z.string(),
  author: HandleSchema,
  at_ms: Count,
  /** The body as one line, cut to 200 characters. */
  text: z.string(),
});

/**
 * A board's state now, the first that holds: `archived`; `working`, a member is in a run; `waits
 * for you`, a post that woke the human is newer than the last post of the human or a client in its
 * thread (the daemon's `[budget]` post no longer counts once a budget has been set since); `on
 * hold`, a member is held at a usage limit, or the board's spent budget holds a member's run back;
 * `working` again, a run is still to come or a job still runs; `finished`, runs happened and none
 * is to come; `idle`, the board never had a run.
 */
export const RecapStateSchema = z.enum(["working", "waits for you", "on hold", "finished", "idle", "archived"]);
export type RecapState = z.infer<typeof RecapStateSchema>;

/** What happened on one board in a window of time, each fact counted at its own time (`boardRecap` in `src/board/recap.ts`). */
export const BoardRecapSchema = z.looseObject({
  board: z.number().int().positive(),
  title: z.string().nullable(),
  state: RecapStateSchema,
  /** The time of its last board event or trace row. */
  last_ms: Count,
  /** Posts by the human and clients, by leads and workers, and by the daemon. */
  posts: z.looseObject({ you: Count, members: Count, system: Count }),
  /** Runs that started in the window, and the runs that ended in it, by how. */
  runs: z.looseObject({ started: Count, done: Count, error: Count, interrupted: Count, held: Count }),
  /** Model calls made in the window. */
  calls: Count,
  /** Their input side: input, cache-read and cache-write tokens. */
  tokens_in: Count,
  tokens_out: Count,
  cost_usd_micros: Count,
  /** Jobs that ended: all, those that exited non-zero, and those stopped at their time limit. */
  jobs: z.looseObject({ ended: Count, failed: Count, timed_out: Count }),
  /** Leads and workers added and retired. */
  members: z.looseObject({ added: Count, retired: Count }),
  /** Threads created. */
  threads: Count,
  /** The last post of a lead or a worker. */
  last_post: RecapPostSchema.nullable(),
  /** The daemon's `[health]` and `[budget]` posts, oldest first. */
  alerts: z.array(RecapPostSchema),
});
export type BoardRecap = z.infer<typeof BoardRecapSchema>;

/** The boards that had an event from `since_ms` on, the last active first, and their sums. */
export const RecapSchema = z.looseObject({
  since_ms: z.number().int(),
  now_ms: Count,
  boards: z.array(BoardRecapSchema),
  /** Over these boards: runs started, model calls and cost. */
  total: z.looseObject({ runs: Count, calls: Count, cost_usd_micros: Count }),
});
export type Recap = z.infer<typeof RecapSchema>;

/** `@handle` and `@all` in prose, deduplicated, in order of first use. Never a wake. */
export function parseMentions(body: string): Handle[] {
  const out: Handle[] = [];
  for (const m of body.matchAll(/(^|[^\w@])@([a-z][a-z0-9_-]{0,31})\b/g)) {
    const handle = m[2];
    if (handle !== undefined && !out.includes(handle)) out.push(handle);
  }
  return out;
}
