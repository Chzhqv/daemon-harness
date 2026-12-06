import { describe, expect, it } from "vitest";
import { formatThreadId, parseThreadId } from "./ids.js";
import {
  ContentSchema,
  EnvelopeSchema,
  EventSchema,
  NATIVE_CALL_PREFIX,
  ThreadInfoSchema,
  ThreadStatusSchema,
  addUsage,
  emptyUsage,
  isBusy,
  nativeParts,
  nativeToolCall,
  parseStored,
  usageContext,
  type Event,
  type ThreadStatus,
  type Usage,
} from "./events.js";

const usage: Usage = { input: 10, output: 5, cache_read: 3, cache_write: 2, reasoning: 1, cost_usd_micros: 40 };

describe("native tool calls", () => {
  it("round-trip through a tool_call content and an assistant message", () => {
    const args = { path: "a.txt" };
    const content = nativeToolCall("n1", "read", args);
    expect(content.type).toBe("tool_call");
    if (content.type !== "tool_call") throw new Error("not a tool call");
    expect(content.id).toBe("n1");
    expect(content.code.startsWith(NATIVE_CALL_PREFIX)).toBe(true);
    expect(nativeParts(content.code)).toEqual({ name: "read", args });
    expect(ContentSchema.parse(JSON.parse(JSON.stringify(content)))).toEqual(content);

    const event: Event = { type: "assistant_message", run: 1, model: "m", content: [content], usage: emptyUsage(), stop: "tool_use" };
    expect(EventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it("reads an old js cell's code as a plain cell, not an envelope", () => {
    const old = { type: "assistant_message", run: 1, model: "m", content: [{ type: "tool_call", id: "c1", code: "1+1" }], usage, stop: "tool_use" };
    const parsed = EventSchema.parse(old);
    expect(parsed).toEqual(old);
    expect(nativeParts("1+1")).toBeNull();
  });

  it("gives null when the prefix is missing, the JSON does not parse, or name or args is absent", () => {
    expect(nativeParts('{"name":"read","args":{}}')).toBeNull();
    expect(nativeParts(`${NATIVE_CALL_PREFIX}{not json`)).toBeNull();
    expect(nativeParts(`${NATIVE_CALL_PREFIX}{"args":{}}`)).toBeNull();
    expect(nativeParts(`${NATIVE_CALL_PREFIX}{"name":"read"}`)).toBeNull();
    expect(nativeParts(`${NATIVE_CALL_PREFIX}{"name":3,"args":{}}`)).toBeNull();
  });
});

describe("events and statuses", () => {
  it("round-trip a user message with a thread result kind and a msg_id", () => {
    const event: Event = {
      type: "user_message",
      from: { kind: "thread", id: 43 },
      delivery: "steer",
      hops: 1,
      kind: { type: "result", status: "done", run: 2, turns: 14, cost_usd_micros: 31000 },
      msg_id: "m1",
      content: [{ type: "text", text: "x" }],
    };
    expect(EventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
  });

  it("round-trip run, assistant, tool result, settle and status events", () => {
    const events: Event[] = [
      { type: "run_started", run: 1, cause: { kind: "user" } },
      { type: "assistant_message", run: 1, model: "m", content: [{ type: "thinking", text: "hm" }, { type: "text", text: "hi" }], usage, stop: "end_turn" },
      { type: "tool_result", call_id: "n1", cell: 0, content: [{ type: "text", text: "ok" }], is_error: false, ms: 12 },
      { type: "run_settled", run: 1, reason: "error", error: "boom" },
      { type: "run_settled", run: 1, reason: "done", error: null },
      { type: "status", status: { state: "running", run: 1, since: 99 } },
    ];
    for (const event of events) {
      expect(EventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
  });

  it("round-trip every thread status", () => {
    const statuses: ThreadStatus[] = [
      { state: "idle" },
      { state: "running", run: 3, since: 5 },
      { state: "slot", run: 3, since: 5 },
      { state: "compacting" },
      { state: "paused", reason: "loop guard" },
      { state: "interrupted" },
    ];
    for (const status of statuses) {
      expect(ThreadStatusSchema.parse(JSON.parse(JSON.stringify(status)))).toEqual(status);
    }
  });

  it("gives running and slot a default since of 0", () => {
    expect(ThreadStatusSchema.parse({ state: "running", run: 3 })).toEqual({ state: "running", run: 3, since: 0 });
    expect(ThreadStatusSchema.parse({ state: "slot", run: 4 })).toEqual({ state: "slot", run: 4, since: 0 });
  });

  it("parses a thread info with its defaults", () => {
    const info = ThreadInfoSchema.parse({
      id: 1,
      parent: null,
      cwd: "/w",
      project_root: "/w",
      title: null,
      model: "go/kimi-k3",
      status: { state: "idle" },
      head_seq: 0,
      archived: false,
      created_ms: 1,
      updated_ms: 1,
      usage,
    });
    expect(info.effort).toBeNull();
    expect(info.context).toBe(0);
    expect(info.fresh).toBe(0);
  });
});

describe("defaults", () => {
  it("parses a user message without kind or msg_id, with hops 0", () => {
    const old = { type: "user_message", from: { kind: "thread", id: 4 }, delivery: "auto", content: [{ type: "text", text: "hi" }] };
    const parsed = EventSchema.parse(old);
    expect(parsed.type).toBe("user_message");
    if (parsed.type !== "user_message") throw new Error("not a user message");
    expect(parsed.hops).toBe(0);
    expect(parsed.kind).toBeUndefined();
    expect(parsed.msg_id).toBeUndefined();
  });

  it("accepts a null msg_id and a null run_settled error", () => {
    expect(EventSchema.parse({ type: "user_message", from: { kind: "user" }, delivery: "steer", msg_id: null, content: [] })).toMatchObject({ msg_id: null });
    expect(EventSchema.parse({ type: "run_settled", run: 1, reason: "done" })).toEqual({ type: "run_settled", run: 1, reason: "done" });
  });
});

describe("loose objects", () => {
  it("keeps an unknown field on an event", () => {
    const parsed = EventSchema.parse({ type: "run_settled", run: 1, reason: "done", future: { a: 1 } });
    expect(parsed).toMatchObject({ future: { a: 1 } });
  });

  it("keeps an unknown field on an envelope and its nested event", () => {
    const parsed = EnvelopeSchema.parse({ thread: 1, seq: 2, at_ms: 3, extra: true, event: { type: "status", status: { state: "idle", x: 1 }, y: 2 } });
    expect(parsed).toMatchObject({ extra: true, event: { y: 2, status: { x: 1 } } });
  });
});

describe("parseStored", () => {
  const line = (event: unknown, seq = 7) => JSON.stringify({ thread: 3, seq, at_ms: 1000, event });

  it("parses a known event, with the raw object kept", () => {
    const text = line({ type: "status", status: { state: "idle" } });
    const stored = parseStored(text);
    expect(stored).not.toBeNull();
    expect(stored?.seq).toBe(7);
    expect(stored?.raw).toEqual(JSON.parse(text));
    expect(stored?.envelope).toEqual({ thread: 3, seq: 7, at_ms: 1000, event: { type: "status", status: { state: "idle" } } });
  });

  it("keeps an unknown field of a known event in raw", () => {
    const stored = parseStored(line({ type: "status", status: { state: "idle" }, from_the_future: 9 }));
    expect(stored?.raw).toMatchObject({ event: { from_the_future: 9 } });
    expect(stored?.envelope).not.toBeNull();
  });

  it("gives a null envelope, and keeps raw intact, for an event type this build does not know", () => {
    const text = line({ type: "future_event", payload: [1, 2] }, 8);
    const stored = parseStored(text);
    expect(stored).not.toBeNull();
    expect(stored?.envelope).toBeNull();
    expect(stored?.seq).toBe(8);
    expect(stored?.raw).toEqual(JSON.parse(text));
  });

  it("gives null for text that is not JSON", () => {
    expect(parseStored("not json")).toBeNull();
    expect(parseStored("")).toBeNull();
    expect(parseStored('{"seq": 3')).toBeNull();
  });

  it("gives null for JSON without a numeric seq", () => {
    expect(parseStored(JSON.stringify({ thread: 3, at_ms: 1, event: { type: "status", status: { state: "idle" } } }))).toBeNull();
    expect(parseStored(JSON.stringify({ seq: "7", thread: 3 }))).toBeNull();
    expect(parseStored("42")).toBeNull();
    expect(parseStored("null")).toBeNull();
  });
});

describe("usage helpers", () => {
  it("adds usages into a new object", () => {
    const a = { ...usage };
    const sum = addUsage(a, usage);
    expect(sum).toEqual({ input: 20, output: 10, cache_read: 6, cache_write: 4, reasoning: 2, cost_usd_micros: 80 });
    expect(a).toEqual(usage);
    expect(sum).not.toBe(a);
  });

  it("counts the context as input plus cache reads and writes", () => {
    expect(usageContext(usage)).toBe(15);
    expect(usageContext(emptyUsage())).toBe(0);
  });

  it("is busy only while running, slotted or compacting", () => {
    expect(isBusy({ state: "running", run: 1, since: 0 })).toBe(true);
    expect(isBusy({ state: "slot", run: 1, since: 0 })).toBe(true);
    expect(isBusy({ state: "compacting" })).toBe(true);
    expect(isBusy({ state: "idle" })).toBe(false);
    expect(isBusy({ state: "paused", reason: "x" })).toBe(false);
    expect(isBusy({ state: "interrupted" })).toBe(false);
  });
});

describe("thread ids", () => {
  it("formats a thread id as t-number", () => {
    expect(formatThreadId(3)).toBe("t3");
  });

  it("accepts t3 and 3", () => {
    expect(parseThreadId("t3")).toBe(3);
    expect(parseThreadId("3")).toBe(3);
    expect(parseThreadId("t0")).toBe(0);
  });

  it("refuses everything else", () => {
    for (const text of ["-3", "t-3", "t", "3x", "", "t3.5", "tt3", "T3", " 3", "3 "]) {
      expect(parseThreadId(text), JSON.stringify(text)).toBeNull();
    }
  });
});
