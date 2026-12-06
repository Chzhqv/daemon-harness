/**
 * Wire and storage types of the protocol (SPEC section 4), as Zod schemas.
 *
 * Every object is `z.looseObject`: an unknown field is accepted and kept, never rejected. A stored
 * event of a type this build does not know fails `EventSchema`, and `parseStored` still returns its raw
 * line so replay can pass it on.
 */
import { z } from "zod";
import type { Millis, RunId, Seq, ThreadId } from "./ids.js";

// ---------------------------------------------------------------- primitives

const ThreadIdSchema: z.ZodType<ThreadId> = z.number().int();
const SeqSchema: z.ZodType<Seq> = z.number().int().nonnegative();
const RunIdSchema: z.ZodType<RunId> = z.number().int().nonnegative();
const MillisSchema: z.ZodType<Millis> = z.number().int();
/** A count or a size on the wire (Rust u64). */
const CountSchema = z.number().int().nonnegative();

const EffortSchema = z.enum(["none", "low", "medium", "high", "xhigh", "max"]);

// ---------------------------------------------------------------- thread state

export const ThreadStatusSchema = z.discriminatedUnion("state", [
  z.looseObject({ state: z.literal("idle") }),
  z.looseObject({ state: z.literal("running"), run: RunIdSchema, since: MillisSchema.default(0) }),
  z.looseObject({ state: z.literal("slot"), run: RunIdSchema, since: MillisSchema.default(0) }),
  z.looseObject({ state: z.literal("compacting") }),
  z.looseObject({ state: z.literal("paused"), reason: z.string() }),
  z.looseObject({ state: z.literal("interrupted") }),
]);
export type ThreadStatus = z.infer<typeof ThreadStatusSchema>;

export const SenderSchema = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("user") }),
  z.looseObject({ kind: z.literal("thread"), id: ThreadIdSchema }),
  z.looseObject({ kind: z.literal("daemon") }),
]);
export type Sender = z.infer<typeof SenderSchema>;

export const DeliverySchema = z.enum(["auto", "steer", "follow_up"]);
export type Delivery = z.infer<typeof DeliverySchema>;

export const StopSchema = z.enum(["end_turn", "tool_use", "max_tokens", "context_overflow", "refusal", "pause_turn"]);
export type Stop = z.infer<typeof StopSchema>;

export const SettleReasonSchema = z.enum(["done", "aborted", "error", "interrupted"]);
export type SettleReason = z.infer<typeof SettleReasonSchema>;

export const UsageSchema = z.looseObject({
  input: CountSchema,
  output: CountSchema,
  cache_read: CountSchema,
  cache_write: CountSchema,
  reasoning: CountSchema,
  cost_usd_micros: CountSchema,
});
export type Usage = z.infer<typeof UsageSchema>;

// ---------------------------------------------------------------- content

export const ContentSchema = z.discriminatedUnion("type", [
  z.looseObject({ type: z.literal("text"), text: z.string() }),
  z.looseObject({ type: z.literal("thinking"), text: z.string() }),
  z.looseObject({ type: z.literal("tool_call"), id: z.string(), code: z.string() }),
]);
export type Content = z.infer<typeof ContentSchema>;

// ---------------------------------------------------------------- queued messages

/** A numbered image of a message (`[image n]` in its text). Its kind is not in SPEC section 4 yet. */
const ImageRefSchema = z.looseObject({ n: CountSchema, blob: z.number().int(), mime: z.string() });

export const QueuedItemSchema = z.looseObject({
  from: SenderSchema,
  delivery: DeliverySchema,
  text: z.string(),
  images: z.array(ImageRefSchema).default([]),
  msg_id: z.string().nullable().optional(),
});
export type QueuedItem = z.infer<typeof QueuedItemSchema>;

// ---------------------------------------------------------------- events

/** Message kind: `{type:"message"}` for a request or reply, others carry the child's report. Not yet in SPEC section 4. */
const MsgKindSchema = z.looseObject({ type: z.string() });

const UserMessageSchema = z.looseObject({
  type: z.literal("user_message"),
  from: SenderSchema,
  delivery: DeliverySchema,
  hops: z.number().int().min(0).max(255).default(0),
  kind: MsgKindSchema.optional(),
  msg_id: z.string().nullable().optional(),
  content: z.array(ContentSchema),
});

const RunStartedSchema = z.looseObject({
  type: z.literal("run_started"),
  run: RunIdSchema,
  cause: SenderSchema,
});

const AssistantMessageSchema = z.looseObject({
  type: z.literal("assistant_message"),
  run: RunIdSchema,
  model: z.string(),
  content: z.array(ContentSchema),
  usage: UsageSchema,
  stop: StopSchema,
});

const ToolResultSchema = z.looseObject({
  type: z.literal("tool_result"),
  call_id: z.string(),
  /** 0 for native tools, which have no cell. */
  cell: CountSchema,
  content: z.array(ContentSchema),
  is_error: z.boolean(),
  ms: CountSchema,
});

const RunSettledSchema = z.looseObject({
  type: z.literal("run_settled"),
  run: RunIdSchema,
  reason: SettleReasonSchema,
  error: z.string().nullable().optional(),
});

const StatusSchema = z.looseObject({
  type: z.literal("status"),
  status: ThreadStatusSchema,
});

export const EventSchema = z.discriminatedUnion("type", [
  UserMessageSchema,
  RunStartedSchema,
  AssistantMessageSchema,
  ToolResultSchema,
  RunSettledSchema,
  StatusSchema,
]);
export type Event = z.infer<typeof EventSchema>;

export const EnvelopeSchema = z.looseObject({
  thread: ThreadIdSchema,
  seq: SeqSchema,
  at_ms: MillisSchema,
  event: EventSchema,
});
export type Envelope = z.infer<typeof EnvelopeSchema>;

// ---------------------------------------------------------------- deltas

/** Ephemeral streaming update, never stored. */
export const DeltaSchema = z.discriminatedUnion("kind", [
  z.looseObject({ kind: z.literal("text"), index: CountSchema, delta: z.string() }),
  z.looseObject({ kind: z.literal("thinking"), index: CountSchema, delta: z.string() }),
  z.looseObject({ kind: z.literal("retrying"), attempt: CountSchema, delay_ms: CountSchema }),
]);
export type Delta = z.infer<typeof DeltaSchema>;

// ---------------------------------------------------------------- snapshot and thread info

const DiffStatSchema = z.looseObject({ files: CountSchema, add: CountSchema, del: CountSchema });

export const GitInfoSchema = z.looseObject({
  branch: z.string().nullable(),
  diff: DiffStatSchema,
});
export type GitInfo = z.infer<typeof GitInfoSchema>;

export const SnapshotSchema = z.looseObject({
  head_seq: SeqSchema.default(0),
  status: ThreadStatusSchema.nullable(),
  steer: z.array(QueuedItemSchema),
  follow_up: z.array(QueuedItemSchema),
  partial_text: z.string(),
  partial_thinking: z.string(),
  partial_code: z.string(),
  /** The running cell's id and the tail of its output. */
  running_cell: z.tuple([CountSchema, z.string()]).nullable(),
  /** Background commands and running workflows. Their shapes are not in SPEC section 4 yet. */
  jobs: z.array(z.looseObject({})).default([]),
  workflows: z.array(z.looseObject({})).default([]),
  git: GitInfoSchema.nullable().default(null),
});
export type Snapshot = z.infer<typeof SnapshotSchema>;

export const ThreadInfoSchema = z.looseObject({
  id: ThreadIdSchema,
  parent: ThreadIdSchema.nullable(),
  cwd: z.string(),
  project_root: z.string(),
  title: z.string().nullable(),
  model: z.string(),
  effort: EffortSchema.nullable().default(null),
  status: ThreadStatusSchema,
  head_seq: SeqSchema,
  archived: z.boolean(),
  created_ms: MillisSchema,
  updated_ms: MillisSchema,
  usage: UsageSchema,
  context: CountSchema.default(0),
  fresh: CountSchema.default(0),
});
export type ThreadInfo = z.infer<typeof ThreadInfoSchema>;

// ---------------------------------------------------------------- helpers

/** Prefix of a native tool call's `code`; the rest is `{"name":..,"args":..}`. */
export const NATIVE_CALL_PREFIX = "$daemon-native ";

/** A native tool call's content, in the one `tool_call` shape old transcripts use. */
export function nativeToolCall(id: string, name: string, args: unknown): Content {
  return { type: "tool_call", id, code: `${NATIVE_CALL_PREFIX}${JSON.stringify({ name, args })}` };
}

/** The name and arguments of a native tool call's `code`, or null for a `js` cell or malformed text. */
export function nativeParts(code: string): { name: string; args: unknown } | null {
  if (!code.startsWith(NATIVE_CALL_PREFIX)) return null;
  let value: unknown;
  try {
    value = JSON.parse(code.slice(NATIVE_CALL_PREFIX.length));
  } catch {
    return null;
  }
  if (typeof value !== "object" || value === null) return null;
  const { name, args } = value as { name?: unknown; args?: unknown };
  if (typeof name !== "string" || args === undefined) return null;
  return { name, args };
}

export function emptyUsage(): Usage {
  return { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 0 };
}

/** The sum of two usages, as a new object. */
export function addUsage(a: Usage, b: Usage): Usage {
  return {
    input: a.input + b.input,
    output: a.output + b.output,
    cache_read: a.cache_read + b.cache_read,
    cache_write: a.cache_write + b.cache_write,
    reasoning: a.reasoning + b.reasoning,
    cost_usd_micros: a.cost_usd_micros + b.cost_usd_micros,
  };
}

/** Tokens the model saw as input on one call. */
export function usageContext(u: Usage): number {
  return u.input + u.cache_read + u.cache_write;
}

/** True while a run, a build-slot wait or a compaction is going. */
export function isBusy(status: ThreadStatus): boolean {
  return status.state === "running" || status.state === "slot" || status.state === "compacting";
}

/** One line of a thread's stored log, read back. `raw` is the parsed object, kept whole. */
export interface StoredLine {
  seq: number;
  raw: Record<string, unknown>;
  /** The validated envelope, or null when this build does not know its event type or shape. */
  envelope: Envelope | null;
}

/**
 * Parses one stored log line. Returns null for text that is not a JSON object or has no numeric `seq`.
 * Never throws.
 */
export function parseStored(line: string): StoredLine | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
  const raw = parsed as Record<string, unknown>;
  const seq = raw["seq"];
  if (typeof seq !== "number") return null;
  const envelope = EnvelopeSchema.safeParse(raw);
  return { seq, raw, envelope: envelope.success ? envelope.data : null };
}
