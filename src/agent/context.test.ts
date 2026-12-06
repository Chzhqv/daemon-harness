import { describe, expect, it } from "vitest";
import { emptyUsage, nativeToolCall, type Content, type Envelope, type Event } from "../proto/events.js";
import { buildMessages, INTERRUPTED_TEXT, SKIPPED_TEXT, SYSTEM_PROMPT } from "./context.js";

let seq = 0;
function env(event: Event): Envelope {
  seq += 1;
  return { thread: 1, seq, at_ms: 1000 + seq, event };
}
const user = (text: string): Envelope =>
  env({
    type: "user_message",
    from: { kind: "user" },
    delivery: "auto",
    hops: 0,
    content: [{ type: "text", text }],
  });
const assistant = (content: Content[]): Envelope =>
  env({ type: "assistant_message", run: 1, model: "p/m", content, usage: emptyUsage(), stop: "end_turn" });
const text = (t: string): Content => ({ type: "text", text: t });
const call = (id: string, name = "shell", args: unknown = { command: `echo ${id}` }): Content =>
  nativeToolCall(id, name, args);
const result = (id: string, t: string, isError = false): Envelope =>
  env({ type: "tool_result", call_id: id, cell: 0, content: [text(t)], is_error: isError, ms: 3 });
const runStarted = (): Envelope => env({ type: "run_started", run: 1, cause: { kind: "user" } });
const idle = (): Envelope => env({ type: "status", status: { state: "idle" } });

describe("buildMessages", () => {
  it("maps a plain conversation in order", () => {
    const events = [
      user("hi"),
      runStarted(),
      assistant([text("running"), call("a")]),
      result("a", "ok c1"),
      assistant([text("done")]),
      idle(),
    ];
    expect(buildMessages(events)).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "hi" },
      {
        role: "assistant",
        content: "running",
        tool_calls: [{ id: "a", type: "function", function: { name: "shell", arguments: '{"command":"echo a"}' } }],
      },
      { role: "tool", tool_call_id: "a", content: "ok c1" },
      { role: "assistant", content: "done" },
    ]);
  });

  it("starts with the system message, the same bytes every time", () => {
    const a = buildMessages([]);
    const b = buildMessages([user("x"), assistant([text("y")])]);
    expect(a).toEqual([{ role: "system", content: SYSTEM_PROMPT }]);
    expect(b[0]).toEqual(a[0]);
    expect(JSON.stringify(b[0])).toBe(JSON.stringify(a[0]));
    for (const tool of ["read", "write", "edit", "shell"]) expect(SYSTEM_PROMPT).toContain(tool);
  });

  it("joins text parts and gives null content to a message of calls only", () => {
    const events = [
      env({
        type: "user_message",
        from: { kind: "user" },
        delivery: "auto",
        hops: 0,
        content: [text("a"), text("b")],
      }),
      assistant([call("c1", "read", { path: "x" })]),
      env({ type: "tool_result", call_id: "c1", cell: 0, content: [text("l1\n"), text("l2")], is_error: false, ms: 0 }),
    ];
    const msgs = buildMessages(events);
    expect(msgs[1]).toEqual({ role: "user", content: "ab" });
    expect(msgs[2]).toEqual({
      role: "assistant",
      content: null,
      tool_calls: [{ id: "c1", type: "function", function: { name: "read", arguments: '{"path":"x"}' } }],
    });
    expect(msgs[3]).toEqual({ role: "tool", tool_call_id: "c1", content: "l1\nl2" });
  });

  it("replays invalid JSON arguments as they came", () => {
    const raw = '{"command": "ls';
    const msgs = buildMessages([user("go"), assistant([call("bad", "shell", raw)]), result("bad", "EARGS: bad", true)]);
    expect(msgs[2]?.tool_calls?.[0]?.function).toEqual({ name: "shell", arguments: raw });
  });

  it("does not send thinking back", () => {
    const msgs = buildMessages([user("q"), assistant([{ type: "thinking", text: "hmm" }, text("answer")])]);
    expect(msgs[2]).toEqual({ role: "assistant", content: "answer" });
    expect(JSON.stringify(msgs)).not.toContain("hmm");
  });

  it("skips run_started, run_settled, status and unknown events", () => {
    const unknown = { thread: 1, seq: 99, at_ms: 1, event: { type: "from_the_future", x: 1 } } as unknown as Envelope;
    const msgs = buildMessages([
      runStarted(),
      idle(),
      unknown,
      user("hello"),
      env({ type: "run_settled", run: 1, reason: "done" }),
    ]);
    expect(msgs).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "hello" },
    ]);
  });

  it("skips a tool call that is not native and a result nobody asked for", () => {
    const js: Content = { type: "tool_call", id: "j", code: "print(1)" };
    const msgs = buildMessages([user("x"), assistant([text("t"), js]), result("j", "1"), result("zzz", "stray")]);
    expect(msgs).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "x" },
      { role: "assistant", content: "t" },
    ]);
  });

  it("answers unanswered calls in the middle, in call order, before the next message", () => {
    const events = [
      user("one"),
      assistant([call("a"), call("b"), call("c")]),
      result("b", "rb"),
      user("two"),
      assistant([call("d")]),
      result("d", "rd"),
    ];
    const tools = buildMessages(events)
      .map((m, i) => ({ m, i }))
      .filter(({ m }) => m.role === "tool")
      .map(({ m }) => [m.tool_call_id, m.content]);
    expect(tools).toEqual([
      ["b", "rb"],
      ["a", INTERRUPTED_TEXT],
      ["c", INTERRUPTED_TEXT],
      ["d", "rd"],
    ]);
    const roles = buildMessages(events).map((m) => m.role);
    expect(roles).toEqual(["system", "user", "assistant", "tool", "tool", "tool", "user", "assistant", "tool"]);
  });

  it("answers unanswered calls at the end", () => {
    const msgs = buildMessages([user("go"), assistant([call("a"), call("b")]), result("a", "ra")]);
    expect(msgs.slice(3)).toEqual([
      { role: "tool", tool_call_id: "a", content: "ra" },
      { role: "tool", tool_call_id: "b", content: INTERRUPTED_TEXT },
    ]);
    const only = buildMessages([user("go"), assistant([call("x")])]);
    expect(only.at(-1)).toEqual({ role: "tool", tool_call_id: "x", content: INTERRUPTED_TEXT });
  });

  it("keeps a recorded skip as it was written", () => {
    const msgs = buildMessages([user("go"), assistant([call("a")]), result("a", SKIPPED_TEXT, true)]);
    expect(msgs.at(-1)).toEqual({ role: "tool", tool_call_id: "a", content: SKIPPED_TEXT });
  });

  it("is a pure function of the log", () => {
    const events = [user("go"), assistant([text("x"), call("a")])];
    expect(buildMessages(events)).toEqual(buildMessages(events));
  });
});
