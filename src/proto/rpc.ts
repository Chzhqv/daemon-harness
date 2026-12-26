/**
 * JSON-RPC method params and results, and notification params (SPEC section 4), as Zod schemas.
 *
 * Every object is `z.looseObject`: an unknown field is accepted and kept. An event or delta of a type
 * this build does not know is accepted too, so a client can receive what a newer daemon wrote.
 */
import { z } from "zod";
import { AttentionItemSchema, BoardLedgerSchema, RecapSchema, RecipeSchema, UsageReportSchema } from "./board.js";
import { SnapshotSchema, ThreadInfoSchema } from "./events.js";

export const PROTOCOL = 1;

// ---------------------------------------------------------------- error codes

/** JSON-RPC error codes. The reserved ones are the spec's; the rest are application codes. */
export const code = {
  PARSE: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL: -32603,
  THREAD_NOT_FOUND: -32001,
  BOARD_NOT_FOUND: -32002,
  /** A board operation the rules refuse (EPERM and EINVALID); the message says why. */
  REFUSED: -32004,
  HANDSHAKE: -32003,
  SHUTTING_DOWN: -32005,
  UNKNOWN_MODEL: -32007,
} as const;

// ---------------------------------------------------------------- notification names

export const notify = {
  THREAD_EVENT: "thread.event",
  THREAD_DELTA: "thread.delta",
  THREAD_SNAPSHOT: "thread.snapshot",
  SHUTTING_DOWN: "daemon.shutting_down",
  BOARD_EVENT: "board.event",
  TRACE_EVENT: "trace.event",
} as const;

// ---------------------------------------------------------------- primitives

const ThreadIdSchema = z.number().int();
const SeqSchema = z.number().int().nonnegative();
const CountSchema = z.number().int().nonnegative();
const MillisSchema = z.number().int();

/**
 * An event with only its type checked. The full `EventSchema` rejects a type this build does not
 * know, so the wire schema must not use it.
 */
const WireEventSchema = z.looseObject({ type: z.string() });

/** A stored envelope as sent on the wire: the event is only checked for its type. */
const WireEnvelopeSchema = z.looseObject({
  thread: ThreadIdSchema,
  seq: SeqSchema,
  at_ms: MillisSchema,
  event: WireEventSchema,
});

const ClientInfoSchema = z.looseObject({ name: z.string(), version: z.string() });

const DaemonInfoSchema = z.looseObject({
  version: z.string(),
  /** Empty from a daemon that predates the field. */
  build: z.string().default(""),
  pid: CountSchema,
  started_ms: MillisSchema,
});

// ---------------------------------------------------------------- board shapes

const BoardIdSchema = z.number().int().positive();
const HandleSchema = z.string().min(1);

export const BoardInfoSchema = z.looseObject({
  id: BoardIdSchema,
  cwd: z.string(),
  project_root: z.string(),
  title: z.string().nullable(),
  head_seq: SeqSchema,
  created_ms: MillisSchema,
  updated_ms: MillisSchema,
  working: CountSchema,
  due: CountSchema.default(0),
  archived: z.boolean().default(false),
  /** Absent (null) from a daemon that predates the field. */
  budget: z.looseObject({ limit_usd_micros: CountSchema, spent_usd_micros: CountSchema, held: z.boolean(), waiting: CountSchema.default(0) }).nullable().default(null),
  /** Absent (null) from a daemon that predates the field. */
  recipe: RecipeSchema.nullable().default(null),
});

export const MemberStateSchema = z.looseObject({ state: z.string() });

/** A job of a board as the human lists it: see `JobView` in `src/board/board.ts`. */
export const JobViewSchema = z.looseObject({
  id: z.number().int().positive(),
  owner: HandleSchema,
  command: z.string(),
  cwd: z.string(),
  state: z.enum(["running", "ended"]),
  pid: z.number().int(),
  started_ms: MillisSchema,
  log: z.string().nullable(),
  foreground: z.boolean(),
  joined: z.array(HandleSchema),
  /** How it ended; null while it runs. */
  end: z
    .looseObject({
      ended: z.string(),
      exit_code: z.number().int().nullable(),
      signal: z.string().nullable(),
      stopped_by: HandleSchema.nullable(),
      reason: z.string().nullable(),
      ms: z.number().int().nullable(),
    })
    .nullable(),
});
export type JobViewWire = z.infer<typeof JobViewSchema>;

export const MemberInfoSchema = z.looseObject({
  handle: HandleSchema,
  permission: z.string(),
  owner: HandleSchema.nullable(),
  driver: z.string().nullable(),
  cwd: z.string(),
  options: z.record(z.string(), z.unknown()),
  joined_seq: SeqSchema,
  joined_ms: MillisSchema,
  board_cursor: SeqSchema,
  status: MemberStateSchema,
});

export const BoardThreadSchema = z.looseObject({
  id: z.number().int().positive(),
  slug: z.string(),
  title: z.string().nullable(),
  created_by: HandleSchema,
  participants: z.union([z.literal("all"), z.array(HandleSchema)]),
});

export const PostViewSchema = z.looseObject({
  seq: SeqSchema,
  thread: z.number().int().positive(),
  at_ms: MillisSchema,
  author: HandleSchema,
  kind: z.string(),
  body: z.string(),
  wake: z.array(HandleSchema),
  refs: z.array(HandleSchema),
  reply_to: SeqSchema.nullable(),
  origin: z.string(),
  /** In the board's dossier now. */
  pinned: z.boolean().default(false),
  /** The earlier post it replaces. */
  supersedes: SeqSchema.nullable().default(null),
  /** The later post that replaced it. */
  superseded_by: SeqSchema.nullable().default(null),
});

/** The longest text `board.search` takes, in UTF-16 units: SQLite refuses a pattern of more than 50,000 bytes, and a unit makes at most 16. */
export const SEARCH_TEXT_MAX = 1000;
/** The most posts one `board.search` returns. */
export const SEARCH_LIMIT_MAX = 200;

/** A post that `board.search` found: see `SearchResult` in `proto/board.ts`. */
export const SearchResultSchema = z.looseObject({
  board: BoardIdSchema,
  board_title: z.string().nullable(),
  seq: SeqSchema,
  thread: z.number().int().positive(),
  thread_slug: z.string(),
  author: HandleSchema,
  at_ms: MillisSchema,
  superseded_by: SeqSchema.nullable(),
  snippet: z.string(),
  body: z.string(),
});

/** A time a later post is due at: within what a date can hold, so it can always be printed. */
const LaterMillisSchema = z.number().int().nonnegative().max(8_640_000_000_000_000);

/** An open later post as `board.laters` lists it: see `LaterView` in `src/proto/board.ts`. */
export const LaterViewSchema = z.looseObject({
  board: BoardIdSchema,
  later: z.number().int().positive(),
  thread: z.number().int().positive(),
  slug: z.string(),
  body: z.string(),
  wake: z.array(HandleSchema),
  /** The slot it is due at next. */
  due_ms: MillisSchema,
  every_ms: z.number().int().positive().nullable(),
  by: HandleSchema,
});

const WireBoardEnvelopeSchema = z.looseObject({ board: BoardIdSchema, seq: SeqSchema, at_ms: MillisSchema, event: WireEventSchema });
const WireTraceEnvelopeSchema = z.looseObject({
  board: BoardIdSchema,
  handle: HandleSchema,
  seq: SeqSchema,
  at_ms: MillisSchema,
  event: WireEventSchema,
});

function boardMethods() {
  return {
    "board.create": {
      params: z.looseObject({
        cwd: z.string(),
        title: z.string().optional(),
        /** The lead's model; omitted: the default model. */
        model: z.string().optional(),
        /** Add a lead (`@lead`, orchestrator). Default true. */
        lead: z.boolean().default(true),
        /** The lead's driver: "daemon" (default) or "claude". */
        driver: z.enum(["daemon", "claude"]).optional(),
        /** A first message from the human in #main, waking the lead. */
        text: z.string().optional(),
        /** The recipe the board works by, set before the first message. */
        recipe: RecipeSchema.optional(),
      }),
      result: z.looseObject({
        board: BoardInfoSchema,
        /** What the board runs on: the lead, and a worker the lead starts without naming a model. */
        defaults: z
          .looseObject({
            lead: z.looseObject({ model: z.string(), effort: z.string().nullable() }).nullable(),
            worker: z.looseObject({ model: z.string(), effort: z.string().nullable() }).nullable(),
          })
          .optional(),
      }),
    },
    /** Puts a board away: its runs stop and nothing runs or is posted until it is restored. */
    "board.archive": {
      params: z.looseObject({ board: BoardIdSchema }),
      result: z.looseObject({ board: BoardInfoSchema }),
    },
    "board.restore": {
      params: z.looseObject({ board: BoardIdSchema }),
      result: z.looseObject({ board: BoardInfoSchema }),
    },
    /** The board's ledger: tokens, cost and time of every run, per member and in all. */
    "board.cost": {
      params: z.looseObject({ board: BoardIdSchema }),
      result: z.looseObject({ ledger: BoardLedgerSchema }),
    },
    /** Usage over every board: tokens, cost and how much the prompt cache gave, by driver, model, board and day. */
    "board.usage": {
      params: z.looseObject({
        /** Count only model replies recorded at or after this time. Omitted: all of them. */
        since_ms: MillisSchema.nonnegative().optional(),
      }),
      result: z.looseObject({ usage: UsageReportSchema }),
    },
    /** What waits for the human, over every board that is not archived, oldest first: posts that woke them and have no answer, and members on hold. */
    "board.attention": {
      params: z.looseObject({}).prefault({}),
      result: z.looseObject({ items: z.array(AttentionItemSchema) }),
    },
    /**
     * Records that the human has seen the posts that waited for them on a board up to `through`
     * (default: the last one that waits now), which takes them out of `board.attention`. A member
     * on hold stays listed until its hold ends. `through` in the reply: how far they have seen now.
     */
    "board.seen": {
      params: z.looseObject({ board: BoardIdSchema, through: SeqSchema.positive().optional() }),
      result: z.looseObject({ board: BoardIdSchema, through: SeqSchema }),
    },
    /**
     * What happened from `since_ms` on, on every board or on `board` alone: the posts, runs, model
     * calls, cost, jobs, members and threads of each board with an event in that window, and its
     * state now. Read from the logs; no model is called.
     */
    "board.recap": {
      params: z.looseObject({ since_ms: MillisSchema, board: BoardIdSchema.optional() }),
      result: RecapSchema,
    },
    /** The worktrees and branches of the board's members, retired ones included, that are still there. */
    "board.branches": {
      params: z.looseObject({ board: BoardIdSchema }),
      result: z.looseObject({
        branches: z.array(
          z.looseObject({
            handle: HandleSchema,
            retired: z.boolean(),
            repo: z.string(),
            branch: z.string(),
            target: z.string(),
            path: z.string().nullable(),
            ahead: CountSchema,
            uncommitted: CountSchema,
            bytes: CountSchema.nullable(),
            merge: z.string().nullable(),
            /** What that merge would do; null with nothing to merge. Absent from a daemon older than the field, which the CLI may still talk to. */
            merge_check: z
              .discriminatedUnion("state", [
                z.looseObject({ state: z.literal("clean") }),
                z.looseObject({ state: z.literal("conflicts"), files: z.array(z.string()), files_more: CountSchema }),
                z.looseObject({ state: z.literal("unknown"), reason: z.string() }),
              ])
              .nullable()
              .optional(),
            /**
             * What the board's last check said of this branch; null: it was not in it, or none ran.
             * `stale`: the branch has moved or its uncommitted files have changed since. Absent
             * from a daemon older than the field.
             */
            check: z
              .looseObject({
                command: z.string(),
                at_ms: MillisSchema,
                passed: z.boolean(),
                ended: z.string(),
                exit_code: z.number().int().nullable(),
                ms: CountSchema,
                tail: z.string(),
                uncommitted: CountSchema,
                stale: z.boolean(),
              })
              .nullable()
              .optional(),
          }),
        ),
        /** The command of a check that is running now; null: none. Absent from a daemon older than the field. */
        checking: z.string().nullable().optional(),
      }),
    },
    /**
     * Merges a member's branch into the branch the main checkout has checked out, as `git merge`
     * does, for the human. A merge that conflicts or that git refuses is undone and is an error
     * with git's words; nothing is left half merged.
     */
    "board.merge": {
      params: z.looseObject({ board: BoardIdSchema, handle: HandleSchema }),
      result: z.looseObject({ board: BoardIdSchema, handle: HandleSchema, branch: z.string(), target: z.string(), head: z.string() }),
    },
    /**
     * Starts a check of the branches: `command` in the worktree of every member that has one. It
     * answers at once with the members it covers; the end is a post of the daemon in #main, and
     * `board.branches` then says how each branch did.
     */
    "board.check": {
      params: z.looseObject({ board: BoardIdSchema, command: z.string().min(1), timeout_ms: z.number().int().positive().optional() }),
      result: z.looseObject({ board: BoardIdSchema, command: z.string(), handles: z.array(HandleSchema) }),
    },
    /** Sets the board's recipe, or takes it away (null). Setting one pins its steps into the board's dossier. */
    "board.recipe": {
      params: z.looseObject({ board: BoardIdSchema, recipe: RecipeSchema.nullable() }),
      result: z.looseObject({ board: BoardInfoSchema }),
    },
    /** What one member's branch and worktree hold that the main checkout does not: commits and files, cut lists with the count of the rest. */
    "board.changes": {
      params: z.looseObject({ board: BoardIdSchema, handle: HandleSchema }),
      result: z.looseObject({
        handle: HandleSchema,
        branch: z.string(),
        /** What the worktree has checked out when that is not `branch`; the commits and files are then the worktree's. */
        elsewhere: z.string().nullable(),
        target: z.string(),
        commits: z.array(z.looseObject({ sha: z.string(), subject: z.string(), at_ms: MillisSchema })),
        commits_more: CountSchema,
        files: z.array(
          z.looseObject({
            path: z.string(),
            /** The path it had before; only for "renamed". */
            from: z.string().optional(),
            state: z.enum(["added", "changed", "deleted", "renamed"]),
            added: CountSchema.nullable(),
            removed: CountSchema.nullable(),
            committed: z.boolean(),
            uncommitted: z.boolean(),
          }),
        ),
        files_more: CountSchema,
      }),
    },
    /** The diff of one file that `board.changes` finds, `path` as it is there: see `FileDiff` in `src/board/changes.ts`. */
    "board.diff": {
      params: z.looseObject({ board: BoardIdSchema, handle: HandleSchema, path: z.string() }),
      result: z.looseObject({
        handle: HandleSchema,
        branch: z.string(),
        elsewhere: z.string().nullable(),
        target: z.string(),
        path: z.string(),
        /** The path it had before; only for "renamed". */
        from: z.string().optional(),
        state: z.enum(["added", "changed", "deleted", "renamed"]),
        /** `hunks` is then empty. */
        binary: z.boolean(),
        hunks: z.array(z.looseObject({ header: z.string(), lines: z.array(z.looseObject({ kind: z.enum(["context", "added", "removed", "note"]), text: z.string() })) })),
        /** The diff was longer than the limit and stops early; with no hunks, the file is too large to show any of it. */
        cut: z.boolean(),
      }),
    },
    /** Sets the board's budget in micro-dollars, or takes it away (null). A board held at its budget goes on when it is raised. */
    "board.budget": {
      params: z.looseObject({ board: BoardIdSchema, usd_micros: z.number().int().positive().nullable() }),
      result: z.looseObject({ board: BoardInfoSchema }),
    },
    "board.list": {
      params: z.looseObject({}).prefault({}),
      result: z.looseObject({ boards: z.array(BoardInfoSchema) }),
    },
    /**
     * The posts whose body contains `text`, letter case ignored, newest first: the first `limit`,
     * and how many match in all (`total`). Over one board (`board`, archived or not), or over every
     * board that is not archived (`all`: those too). It reads only.
     */
    "board.search": {
      params: z.looseObject({
        // SQLite reads a pattern up to its first NUL, so a text with one would match as its start alone.
        text: z.string().min(1).max(SEARCH_TEXT_MAX).regex(/^[^\0]*$/, "the text holds a NUL character"),
        board: BoardIdSchema.optional(),
        author: HandleSchema.optional(),
        /** Only posts from this time on. */
        since_ms: MillisSchema.optional(),
        limit: z.number().int().positive().max(SEARCH_LIMIT_MAX).default(20),
        all: z.boolean().default(false),
      }),
      result: z.looseObject({ results: z.array(SearchResultSchema), total: CountSchema }),
    },
    /**
     * A board with its threads, members and newest `posts` posts. `dossier: true` adds the posts
     * pinned now, oldest first, whole: also those older than the posts asked for.
     */
    "board.get": {
      params: z.looseObject({ board: BoardIdSchema, posts: CountSchema.max(500).default(50), dossier: z.boolean().optional() }),
      result: z.looseObject({
        board: BoardInfoSchema,
        threads: z.array(BoardThreadSchema),
        members: z.array(MemberInfoSchema),
        posts: z.array(PostViewSchema),
        /** Only when asked for. */
        dossier: z.array(PostViewSchema).optional(),
      }),
    },
    "board.post": {
      params: z.looseObject({
        board: BoardIdSchema,
        /** Slug ("main"), "t3" or an id. Default "main". */
        thread: z.union([z.string(), z.number().int().positive()]).default("main"),
        body: z.string(),
        /** Who it wakes. Omitted in #main: the lead. Omitted elsewhere: nobody. */
        wake: z.array(z.string()).optional(),
        reply_to: SeqSchema.optional(),
        /** Pin it into the board's dossier, which every member is given. */
        pinned: z.boolean().optional(),
        /** The seq of an earlier post this one replaces: it is unpinned and marked superseded. */
        supersedes: SeqSchema.optional(),
      }),
      result: z.looseObject({
        seq: SeqSchema,
        thread: z.number().int().positive(),
        woke: z.array(HandleSchema),
        added: z.array(HandleSchema),
      }),
    },
    /** Pins post `seq` into the board's dossier, or unpins it (`pinned: false`), as the human. */
    "board.pin": {
      params: z.looseObject({ board: BoardIdSchema, seq: SeqSchema, pinned: z.boolean().default(true) }),
      /** `seq`: the `pin_changed` event's own seq; `target`: the post's. */
      result: z.looseObject({ seq: SeqSchema, target: SeqSchema, pinned: z.boolean() }),
    },
    /**
     * A post for later, as the human: the daemon posts `body` at `due_ms`, and with `every_ms`
     * again at every interval after that. Thread and wake are those of `board.post`, settled now.
     */
    "board.later": {
      params: z.looseObject({
        board: BoardIdSchema,
        /** Slug ("main"), "t3" or an id. Default "main". */
        thread: z.union([z.string(), z.number().int().positive()]).default("main"),
        body: z.string(),
        /** Who it wakes. Omitted in #main: the lead. Omitted elsewhere: nobody. */
        wake: z.array(z.string()).optional(),
        /** When it is posted first, in ms since the epoch; a time that has passed posts it at once. */
        due_ms: LaterMillisSchema,
        /** Then again every so many ms, a minute at least; omitted or null: once. */
        every_ms: z.number().int().positive().nullable().optional(),
      }),
      result: z.looseObject({ later: z.number().int().positive(), due_ms: MillisSchema }),
    },
    /** The open later posts of one board, or of every board that is not archived, soonest first. */
    "board.laters": {
      params: z.looseObject({ board: BoardIdSchema.optional() }).prefault({}),
      result: z.looseObject({ laters: z.array(LaterViewSchema) }),
    },
    /** Cancels an open later post, as the human. */
    "board.later_cancel": {
      params: z.looseObject({ board: BoardIdSchema, later: z.number().int().positive() }),
      result: z.looseObject({}),
    },
    /**
     * The `thread` tool as the human: `new` (slug, participants, title), `rename` (thread, title; no
     * title clears it) or `archive` (thread; `archived: false` unarchives). The board's own
     * refusals and messages; `text` is the tool's reply.
     */
    "board.thread": {
      params: z.looseObject({
        board: BoardIdSchema,
        action: z.string(),
        slug: z.string().optional(),
        /** Handles, or "all" / ["all"] for everyone. */
        participants: z.union([z.string(), z.array(z.string())]).optional(),
        /** Slug ("pair"), "t3" or an id. */
        thread: z.union([z.string(), z.number().int().positive()]).optional(),
        title: z.string().nullable().optional(),
        archived: z.boolean().optional(),
      }),
      result: z.looseObject({ text: z.string(), thread: BoardThreadSchema }),
    },
    "board.events": {
      params: z.looseObject({ board: BoardIdSchema, after_seq: SeqSchema.default(0), limit: CountSchema.max(500).optional() }),
      result: z.looseObject({ events: z.array(WireBoardEnvelopeSchema), head_seq: SeqSchema }),
    },
    "board.subscribe": {
      params: z.looseObject({ board: BoardIdSchema, after_seq: SeqSchema.default(0) }),
      result: z.looseObject({ subscription: CountSchema, head_seq: SeqSchema }),
    },
    "board.unsubscribe": {
      params: z.looseObject({ subscription: CountSchema }),
      result: z.looseObject({}),
    },
    "member.add": {
      params: z.looseObject({
        board: BoardIdSchema,
        handle: z.string(),
        permission: z.enum(["orchestrator", "worker"]).default("worker"),
        model: z.string().optional(),
        owner: z.string().optional(),
        workspace: z.enum(["shared", "worktree"]).optional(),
        repo: z.string().optional(),
        /** "daemon" (default) or "claude": Claude Code runs the member. */
        driver: z.enum(["daemon", "claude"]).optional(),
        /** May use this computer's screen, mouse and keyboard; needs driver "claude" and `[desktop]` on. */
        desktop: z.boolean().optional(),
      }),
      result: z.looseObject({ member: MemberInfoSchema }),
    },
    "member.retire": {
      params: z.looseObject({ board: BoardIdSchema, handle: z.string() }),
      result: z.looseObject({ retired: z.array(HandleSchema) }),
    },
    /** A board's jobs, oldest first: the running ones, and with `all` the ended ones too. */
    "job.list": {
      params: z.looseObject({ board: BoardIdSchema, all: z.boolean().default(false) }),
      result: z.looseObject({ jobs: z.array(JobViewSchema) }),
    },
    /** The tail of a job's log: its last `bytes` (default 64 KiB, at most 4 MiB), and of those its last `lines`. A log that is gone reads empty. */
    "job.read": {
      params: z.looseObject({
        board: BoardIdSchema,
        job: z.number().int().positive(),
        lines: z.number().int().positive().optional(),
        bytes: z.number().int().positive().max(4 * 1024 * 1024).optional(),
      }),
      result: z.looseObject({ job: z.number().int().positive(), text: z.string(), cut: z.boolean(), log: z.string().nullable() }),
    },
    /**
     * Stops a job as the human, its whole tree. One whose process is gone has its end written; one
     * that had ended is reported as it ended (`already`), and nothing is written.
     */
    "job.stop": {
      params: z.looseObject({ board: BoardIdSchema, job: z.number().int().positive(), reason: z.string().optional() }),
      result: z.looseObject({ job: JobViewSchema, already: z.boolean(), output: z.string().nullable() }),
    },
    /** One board tool, as the member whose token is used: only over HTTP/WS with a member token. */
    "member.tool": {
      params: z.looseObject({ name: z.string(), args: z.unknown().optional() }),
      result: z.looseObject({ text: z.string(), is_error: z.boolean() }),
    },
    "trace.events": {
      params: z.looseObject({
        board: BoardIdSchema,
        handle: z.string(),
        after_seq: SeqSchema.default(0),
        limit: CountSchema.max(500).optional(),
      }),
      result: z.looseObject({ events: z.array(WireTraceEnvelopeSchema), head_seq: SeqSchema }),
    },
    "trace.subscribe": {
      params: z.looseObject({ board: BoardIdSchema, handle: z.string(), after_seq: SeqSchema.default(0) }),
      result: z.looseObject({ subscription: CountSchema, head_seq: SeqSchema }),
    },
  } as const;
}

/** `board.event`: one stored board envelope, flat. */
export const BoardEventNoteSchema = z.looseObject({
  subscription: CountSchema,
  board: BoardIdSchema,
  seq: SeqSchema,
  at_ms: MillisSchema,
  event: WireEventSchema,
});
export type BoardEventNote = z.infer<typeof BoardEventNoteSchema>;

/** `trace.event`: one stored trace envelope, flat. */
export const TraceEventNoteSchema = z.looseObject({
  subscription: CountSchema,
  board: BoardIdSchema,
  handle: HandleSchema,
  seq: SeqSchema,
  at_ms: MillisSchema,
  event: WireEventSchema,
});
export type TraceEventNote = z.infer<typeof TraceEventNoteSchema>;

// ---------------------------------------------------------------- methods

/** Params of a method called with no params at all: an empty object, or none. */
const NoParamsSchema = z.looseObject({}).prefault({});

export const methods = {
  initialize: {
    params: z.looseObject({ protocol: z.number().int(), client: ClientInfoSchema }),
    result: z.looseObject({ protocol: z.number().int(), daemon: DaemonInfoSchema }),
  },
  "daemon.status": {
    params: NoParamsSchema,
    result: z.looseObject({
      uptime_ms: z.number().int(),
      /** Absent (0) from a daemon that predates the field. */
      started_ms: MillisSchema.default(0),
      /** Absent (empty) from a daemon that predates the field. */
      build: z.string().default(""),
      running: CountSchema,
      threads_loaded: CountSchema,
      /** Absent (0) from a daemon without boards. */
      boards_loaded: CountSchema.default(0),
      members_working: CountSchema.default(0),
      /** Members ready to run that wait for a slot (`[limits] max_runs`). Absent (0) from a daemon that predates the field. */
      members_queued: CountSchema.default(0),
      connections: CountSchema,
      /**
       * `[power] keep_awake`: "off", "idle" (on, and no work is under way), "holding" (the sleep
       * inhibitor is held) or "unavailable" (on, but the inhibitor could not be taken). A string, so
       * that a state added later does not fail an older client. Absent (off) from a daemon that
       * predates the field.
       */
      keep_awake: z.string().default("off"),
    }),
  },
  "daemon.shutdown": {
    params: z
      .looseObject({
        force: z.boolean().default(false),
        reason: z.string().nullable().optional(),
      })
      .prefault({}),
    result: z.looseObject({}),
  },
  "thread.create": {
    params: z.looseObject({
      cwd: z.string(),
      model: z.string().optional(),
      text: z.string().optional(),
    }),
    result: z.looseObject({
      thread: ThreadInfoSchema,
      disposition: z.literal("started").nullable(),
    }),
  },
  "thread.get": {
    params: z.looseObject({ thread: ThreadIdSchema }),
    result: z.looseObject({ thread: ThreadInfoSchema, snapshot: SnapshotSchema }),
  },
  "thread.subscribe": {
    params: z.looseObject({ thread: ThreadIdSchema, after_seq: SeqSchema.default(0) }),
    result: z.looseObject({ subscription: CountSchema, head_seq: SeqSchema }),
  },
  "thread.unsubscribe": {
    params: z.looseObject({ subscription: CountSchema }),
    result: z.looseObject({}),
  },
  "thread.events": {
    params: z.looseObject({
      thread: ThreadIdSchema,
      after_seq: SeqSchema.default(0),
      before_seq: SeqSchema.optional(),
      limit: CountSchema.max(500).optional(),
    }),
    result: z.looseObject({ events: z.array(WireEnvelopeSchema), head_seq: SeqSchema }),
  },
  ...boardMethods(),
} as const;

export type MethodName = keyof typeof methods;
export type Params<M extends MethodName> = z.infer<(typeof methods)[M]["params"]>;
export type Result<M extends MethodName> = z.infer<(typeof methods)[M]["result"]>;

// ---------------------------------------------------------------- notifications

/** `thread.event`: one stored envelope, flat. */
export const EventNoteSchema = z.looseObject({
  subscription: CountSchema,
  thread: ThreadIdSchema,
  seq: SeqSchema,
  at_ms: MillisSchema,
  event: WireEventSchema,
});
export type EventNote = z.infer<typeof EventNoteSchema>;

/** `thread.delta`: an ephemeral streaming update, nested under `delta`. */
export const DeltaNoteSchema = z.looseObject({
  subscription: CountSchema,
  thread: ThreadIdSchema,
  after_seq: SeqSchema,
  delta: z.looseObject({ kind: z.string() }),
});
export type DeltaNote = z.infer<typeof DeltaNoteSchema>;

/** `thread.snapshot`: the thread's state as of now. */
export const SnapshotNoteSchema = z.looseObject({
  subscription: CountSchema,
  thread: ThreadIdSchema,
  snapshot: SnapshotSchema,
});
export type SnapshotNote = z.infer<typeof SnapshotNoteSchema>;

/** `daemon.shutting_down`: the daemon is stopping; `reason` says why. */
export const ShuttingDownNoteSchema = z.looseObject({ reason: z.string() });
export type ShuttingDownNote = z.infer<typeof ShuttingDownNoteSchema>;
