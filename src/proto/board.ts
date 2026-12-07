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

const HANDLE_RE = /^[a-z][a-z0-9_-]{0,31}$/;

/** True for a handle a member may take: lowercase, starts with a letter, not reserved. */
export function isMemberHandle(handle: string): boolean {
  return HANDLE_RE.test(handle) && !RESERVED.has(handle);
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
});

/** The board is put away: hidden from lists, its runs stopped, no posts or wakes until restored. */
const ArchivedSchema = z.looseObject({ type: z.literal("archived"), by: HandleSchema });
const RestoredSchema = z.looseObject({ type: z.literal("restored"), by: HandleSchema });

export const BoardEventSchema = z.discriminatedUnion("type", [
  CreatedSchema,
  ThreadCreatedSchema,
  ThreadParticipantsAddedSchema,
  MemberAddedSchema,
  MemberRetiredSchema,
  PostedSchema,
  ArchivedSchema,
  RestoredSchema,
]);
export type BoardEvent = z.infer<typeof BoardEventSchema>;
export type PostedEvent = z.infer<typeof PostedSchema>;
export type MemberAddedEvent = z.infer<typeof MemberAddedSchema>;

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

const TraceRunSettledSchema = z.looseObject({
  type: z.literal("run_settled"),
  run: z.number().int().positive(),
  reason: SettleReasonSchema,
  error: z.string().nullable().optional(),
  /** The board cursor this settle moved to; absent when it did not move (an interrupted run). */
  cursor: SeqSchema.nullable().optional(),
});

export const TraceEventSchema = z.discriminatedUnion("type", [
  TraceRunStartedSchema,
  TraceContextSchema,
  TraceModelSwitchedSchema,
  TraceCompactedSchema,
  TraceInboxSchema,
  TraceAssistantSchema,
  TraceToolResultSchema,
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
  /** Put away: hidden from lists by default; nobody posts or runs until it is restored. */
  archived: boolean;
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
  members: z.array(z.looseObject({ handle: HandleSchema, driver: z.string().nullable(), model: z.string().nullable(), ...LedgerTotalsShape })),
  total: z.looseObject({ ...LedgerTotalsShape, errors: Count, interrupted: Count, held: Count, running: Count, resumed: Count }),
});
export type BoardLedger = z.infer<typeof BoardLedgerSchema>;

/** `@handle` and `@all` in prose, deduplicated, in order of first use. Never a wake. */
export function parseMentions(body: string): Handle[] {
  const out: Handle[] = [];
  for (const m of body.matchAll(/(^|[^\w@])@([a-z][a-z0-9_-]{0,31})\b/g)) {
    const handle = m[2];
    if (handle !== undefined && !out.includes(handle)) out.push(handle);
  }
  return out;
}
