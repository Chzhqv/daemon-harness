import { describe, expect, it } from "vitest";
import { nativeToolCall, type Envelope, type Event, type Usage } from "../proto/events.js";
import { deriveState } from "./derive.js";

function usage(input: number, output = 1, cacheRead = 0, cacheWrite = 0): Usage {
  return { input, output, cache_read: cacheRead, cache_write: cacheWrite, reasoning: 0, cost_usd_micros: 10 };
}

function log(...events: Event[]): Envelope[] {
  return events.map((event, i) => ({ thread: 1, seq: i + 1, at_ms: 1000 + i, event }));
}

const running = (run: number): Event => ({ type: "status", status: { state: "running", run, since: 5 } });
const idle: Event = { type: "status", status: { state: "idle" } };
const started = (run: number): Event => ({ type: "run_started", run, cause: { kind: "user" } });
const settled = (run: number, reason: "done" | "error" | "interrupted" | "aborted"): Event => ({
  type: "run_settled",
  run,
  reason,
});
const assistant = (run: number, u: Usage, callIds: string[] = []): Event => ({
  type: "assistant_message",
  run,
  model: "m",
  content: [{ type: "text", text: "hi" }, ...callIds.map((id) => nativeToolCall(id, "shell", {}))],
  usage: u,
  stop: callIds.length > 0 ? "tool_use" : "end_turn",
});
const result = (id: string): Event => ({
  type: "tool_result",
  call_id: id,
  cell: 0,
  content: [{ type: "text", text: "ok" }],
  is_error: false,
  ms: 1,
});

describe("deriveState", () => {
  it("has defaults for an empty log", () => {
    expect(deriveState([])).toEqual({
      status: { state: "idle" },
      nextRun: 1,
      openRun: null,
      lastSettled: null,
      usage: { input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 0 },
      context: 0,
      fresh: 0,
      updatedMs: null,
      unansweredCalls: [],
    });
  });

  it("takes the last status event", () => {
    expect(deriveState(log(running(1), idle)).status).toEqual({ state: "idle" });
    expect(deriveState(log(idle, running(1))).status).toMatchObject({ state: "running", run: 1 });
  });

  it("finds an open run and clears it when the run settles", () => {
    expect(deriveState(log(running(1), started(1))).openRun).toBe(1);
    const closed = deriveState(log(running(1), started(1), settled(1, "done")));
    expect(closed.openRun).toBeNull();
    expect(closed.lastSettled).toBe("done");
  });

  it("continues run numbers", () => {
    expect(deriveState(log(started(1), settled(1, "done"))).nextRun).toBe(2);
    expect(deriveState(log(started(1), settled(1, "done"), started(4), settled(4, "error"))).nextRun).toBe(5);
  });

  it("sums usage and takes context and fresh from the newest assistant message", () => {
    const d = deriveState(log(assistant(1, usage(100, 10, 20, 5)), assistant(1, usage(50, 7, 200, 0))));
    expect(d.usage).toEqual({ input: 150, output: 17, cache_read: 220, cache_write: 5, reasoning: 0, cost_usd_micros: 20 });
    expect(d.context).toBe(250);
    expect(d.fresh).toBe(50);
  });

  it("reports at_ms of the last event", () => {
    expect(deriveState(log(idle, idle, idle)).updatedMs).toBe(1002);
  });

  it("lists unanswered calls of the last assistant message in call order", () => {
    expect(deriveState(log(assistant(1, usage(1), ["a", "b", "c"]), result("b"))).unansweredCalls).toEqual(["a", "c"]);
    expect(deriveState(log(assistant(1, usage(1), ["a", "b"]), result("a"), result("b"))).unansweredCalls).toEqual([]);
  });

  it("ignores calls of an earlier assistant message", () => {
    const d = deriveState(log(assistant(1, usage(1), ["a"]), assistant(1, usage(1), ["b"])));
    expect(d.unansweredCalls).toEqual(["b"]);
    expect(deriveState(log(assistant(1, usage(1), ["a"]), assistant(1, usage(1)))).unansweredCalls).toEqual([]);
  });
});
