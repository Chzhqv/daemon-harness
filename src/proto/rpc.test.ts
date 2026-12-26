import { describe, expect, it } from "vitest";
import {
  DeltaNoteSchema,
  EventNoteSchema,
  SnapshotNoteSchema,
  ShuttingDownNoteSchema,
  code,
  methods,
  notify,
  type Params,
  type Result,
} from "./rpc.js";
import { EventSchema } from "./events.js";

const specMethods = [
  "initialize",
  "daemon.status",
  "daemon.shutdown",
  "thread.create",
  "thread.get",
  "thread.subscribe",
  "thread.unsubscribe",
  "thread.events",
  "board.create",
  "board.list",
  "board.search",
  "board.archive",
  "board.cost",
  "board.usage",
  "board.recap",
  "board.budget",
  "board.attention",
  "board.seen",
  "board.branches",
  "board.merge",
  "board.check",
  "board.recipe",
  "board.changes",
  "board.diff",
  "board.restore",
  "board.get",
  "board.post",
  "board.pin",
  "board.later",
  "board.laters",
  "board.later_cancel",
  "board.thread",
  "board.events",
  "board.subscribe",
  "board.unsubscribe",
  "member.add",
  "member.retire",
  "member.tool",
  "job.list",
  "job.read",
  "job.stop",
  "trace.events",
  "trace.subscribe",
];

const usage = { input: 10, output: 5, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 40 };
const idle = { state: "idle" };
const threadInfo = {
  id: 3,
  parent: null,
  cwd: "/work/daemon",
  project_root: "/work/daemon",
  title: null,
  model: "claude-haiku-5-5",
  effort: null,
  status: idle,
  head_seq: 7,
  archived: false,
  created_ms: 1_700_000_000_000,
  updated_ms: 1_700_000_005_000,
  usage,
  context: 1200,
  fresh: 0,
};
const snapshot = {
  head_seq: 7,
  status: idle,
  steer: [],
  follow_up: [],
  partial_text: "",
  partial_thinking: "",
  partial_code: "",
  running_cell: null,
  jobs: [],
  workflows: [],
  git: null,
};

describe("method table", () => {
  it("has every method name of the SPEC table", () => {
    for (const name of specMethods) {
      expect(methods).toHaveProperty([name]);
    }
    expect(Object.keys(methods).sort()).toEqual([...specMethods].sort());
  });
});

describe("error codes", () => {
  it("have the values of SPEC section 4", () => {
    expect(code).toEqual({
      PARSE: -32700,
      INVALID_REQUEST: -32600,
      METHOD_NOT_FOUND: -32601,
      INVALID_PARAMS: -32602,
      INTERNAL: -32603,
      THREAD_NOT_FOUND: -32001,
      BOARD_NOT_FOUND: -32002,
      HANDSHAKE: -32003,
      REFUSED: -32004,
      SHUTTING_DOWN: -32005,
      UNKNOWN_MODEL: -32007,
    });
  });

  it("notification names", () => {
    expect(notify).toEqual({
      THREAD_EVENT: "thread.event",
      THREAD_DELTA: "thread.delta",
      THREAD_SNAPSHOT: "thread.snapshot",
      SHUTTING_DOWN: "daemon.shutting_down",
      BOARD_EVENT: "board.event",
      TRACE_EVENT: "trace.event",
    });
  });
});

describe("params", () => {
  it("accept a missing params object where every field is optional", () => {
    expect(methods["daemon.status"].params.parse(undefined)).toEqual({});
    expect(methods["daemon.shutdown"].params.parse(undefined)).toEqual({ force: false });
  });

  it("reject a missing params object where a field is required", () => {
    expect(methods["thread.subscribe"].params.safeParse(undefined).success).toBe(false);
    expect(methods["thread.get"].params.safeParse(undefined).success).toBe(false);
  });

  it("require thread in thread.subscribe", () => {
    expect(methods["thread.subscribe"].params.safeParse({ after_seq: 4 }).success).toBe(false);
    expect(methods["thread.subscribe"].params.parse({ thread: 3 })).toMatchObject({ thread: 3, after_seq: 0 });
  });

  it("default after_seq to 0 in thread.subscribe and thread.events", () => {
    expect(methods["thread.subscribe"].params.parse({ thread: 3 }).after_seq).toBe(0);
    expect(methods["thread.events"].params.parse({ thread: 3 }).after_seq).toBe(0);
  });

  it("fail thread.events over a limit of 500 and accept 500", () => {
    expect(methods["thread.events"].params.safeParse({ thread: 3, limit: 501 }).success).toBe(false);
    expect(methods["thread.events"].params.safeParse({ thread: 3, limit: 500 }).success).toBe(true);
  });

  it("bound board.search: a text of 1 to 1,000 characters, at most 200 results, 20 by default", () => {
    const search = methods["board.search"].params;
    expect(search.parse({ text: "x" })).toEqual({ text: "x", limit: 20, all: false });
    expect(search.safeParse({ text: "x".repeat(1000), limit: 200 }).success).toBe(true);
    expect(search.safeParse({ text: "" }).success).toBe(false);
    expect(search.safeParse({ text: "x".repeat(1001) }).success).toBe(false);
    expect(search.safeParse({ text: "x", limit: 0 }).success).toBe(false);
    expect(search.safeParse({ text: "x", limit: 201 }).success).toBe(false);
    // SQLite would read the pattern up to the NUL only, and match every post that holds "foo".
    expect(search.safeParse({ text: "foo\u0000bar" }).success).toBe(false);
    expect(search.safeParse({ text: "\u0000" }).success).toBe(false);
  });

  it("default force to false in daemon.shutdown and accept a nullable reason", () => {
    const shutdown = methods["daemon.shutdown"].params;
    expect(shutdown.parse({}).force).toBe(false);
    expect(shutdown.parse({ force: true, reason: null })).toMatchObject({ force: true, reason: null });
    expect(shutdown.parse({ reason: "restart" }).reason).toBe("restart");
  });

  it("keep an unknown field", () => {
    const parsed = methods["thread.create"].params.parse({ cwd: "/work", effort: "high" });
    expect(parsed).toMatchObject({ cwd: "/work", effort: "high" });
  });

  it("type the params of a method", () => {
    const p: Params<"thread.events"> = { thread: 3, after_seq: 0, limit: 10 };
    expect(p.thread).toBe(3);
  });
});

describe("results", () => {
  it("initialize", () => {
    const result: Result<"initialize"> = methods.initialize.result.parse({
      protocol: 1,
      daemon: { version: "0.1.0", build: "0.1.0+abc1234", pid: 4321, started_ms: 1_700_000_000_000 },
    });
    expect(result.daemon.pid).toBe(4321);
  });

  it("daemon.status", () => {
    const result = methods["daemon.status"].result.parse({
      uptime_ms: 5000,
      started_ms: 1_700_000_000_000,
      build: "0.1.0",
      running: 1,
      threads_loaded: 2,
      connections: 1,
    });
    expect(result.threads_loaded).toBe(2);
    // A daemon that predates the field says nothing of it: off.
    expect(result.keep_awake).toBe("off");
    expect(methods["daemon.status"].result.parse({ ...result, keep_awake: "holding" }).keep_awake).toBe("holding");
  });

  it("thread.create, with a started or null disposition", () => {
    const schema = methods["thread.create"].result;
    expect(schema.parse({ thread: threadInfo, disposition: "started" }).disposition).toBe("started");
    expect(schema.parse({ thread: threadInfo, disposition: null }).disposition).toBeNull();
    expect(schema.safeParse({ thread: threadInfo, disposition: "queued" }).success).toBe(false);
  });

  it("thread.get", () => {
    const result: Result<"thread.get"> = methods["thread.get"].result.parse({ thread: threadInfo, snapshot });
    expect(result.thread.id).toBe(3);
    expect(result.snapshot.head_seq).toBe(7);
  });

  it("thread.subscribe and thread.unsubscribe", () => {
    expect(methods["thread.subscribe"].result.parse({ subscription: 9, head_seq: 7 })).toEqual({
      subscription: 9,
      head_seq: 7,
    });
    expect(methods["thread.unsubscribe"].result.parse({})).toEqual({});
  });
});

describe("notifications", () => {
  it("EventNoteSchema is flat and accepts an unknown event type", () => {
    const note = { subscription: 9, thread: 3, seq: 8, at_ms: 1_700_000_006_000, event: { type: "from_the_future", x: 1 } };
    const parsed = EventNoteSchema.parse(note);
    expect(parsed.event).toEqual({ type: "from_the_future", x: 1 });
    expect(EventNoteSchema.safeParse({ ...note, event: { seq: 1 } }).success).toBe(false);
  });

  it("EventNoteSchema passes an event that EventSchema rejects but that has a type", () => {
    const badShape = { type: "run_settled", run: "not-a-number" };
    expect(EventSchema.safeParse(badShape).success).toBe(false);
    const parsed = EventNoteSchema.parse({ subscription: 9, thread: 3, seq: 8, at_ms: 0, event: badShape });
    expect(parsed.event).toEqual(badShape);
  });

  it("DeltaNoteSchema nests the delta and accepts an unknown kind", () => {
    const note = DeltaNoteSchema.parse({
      subscription: 9,
      thread: 3,
      after_seq: 7,
      delta: { kind: "text", index: 0, delta: "Hel" },
    });
    expect(note.delta.kind).toBe("text");
    expect(DeltaNoteSchema.parse({ subscription: 9, thread: 3, after_seq: 7, delta: { kind: "hologram" } }).delta.kind).toBe(
      "hologram",
    );
  });

  it("SnapshotNoteSchema uses the snapshot schema", () => {
    const note = SnapshotNoteSchema.parse({ subscription: 9, thread: 3, snapshot });
    expect(note.snapshot.partial_text).toBe("");
    expect(SnapshotNoteSchema.safeParse({ subscription: 9, thread: 3, snapshot: { steer: "x" } }).success).toBe(false);
  });

  it("ShuttingDownNoteSchema requires a reason", () => {
    expect(ShuttingDownNoteSchema.parse({ reason: "stop" }).reason).toBe("stop");
    expect(ShuttingDownNoteSchema.safeParse({}).success).toBe(false);
  });
});
