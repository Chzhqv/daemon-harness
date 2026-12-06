import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel } from "../helpers/fake-model.js";
import type { FakeModel } from "../helpers/fake-model.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = any;

function post(m: FakeModel, body: Json, signal?: AbortSignal): Promise<Response> {
  return fetch(m.url, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer k" },
    body: JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
}

const STREAM = { model: "x", messages: [], stream: true, stream_options: { include_usage: true } };

/** Reads SSE events one at a time; yields the raw data payload of each. */
async function* sse(res: Response): AsyncGenerator<string> {
  const reader = res.body!.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return;
    buf += dec.decode(value, { stream: true });
    let i: number;
    while ((i = buf.indexOf("\n\n")) >= 0) {
      const ev = buf.slice(0, i);
      buf = buf.slice(i + 2);
      expect(ev.startsWith("data: ")).toBe(true);
      yield ev.slice(6);
    }
  }
}

async function collect(res: Response): Promise<{ events: Json[]; done: boolean }> {
  const events: Json[] = [];
  let done = false;
  for await (const d of sse(res)) {
    if (d === "[DONE]") done = true;
    else events.push(JSON.parse(d));
  }
  return { events, done };
}

function deltas(events: Json[]): Json[] {
  return events.filter((e) => e.choices.length > 0).map((e) => e.choices[0].delta);
}

describe("fake model", () => {
  let m: FakeModel;
  beforeEach(async () => {
    m = await startFakeModel();
  });
  afterEach(async () => {
    await m.close();
  });

  it("binds to 127.0.0.1", () => {
    expect(m.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1\/chat\/completions$/);
  });

  it("serves turns in order with SSE framing", async () => {
    m.enqueue({ text: "first" }, { text: "second" });
    const r1 = await post(m, STREAM);
    expect(r1.status).toBe(200);
    expect(r1.headers.get("content-type")).toContain("text/event-stream");
    const a = await collect(r1);
    const b = await collect(await post(m, STREAM));
    expect(a.done).toBe(true);
    const text = (e: Json[]): string => deltas(e).map((d) => d.content ?? "").join("");
    expect(text(a.events)).toBe("first");
    expect(text(b.events)).toBe("second");
    expect(a.events[0].object).toBe("chat.completion.chunk");
    expect(deltas(a.events)[0].role).toBe("assistant");
    const last = a.events.filter((e) => e.choices.length > 0).at(-1);
    expect(last.choices[0].finish_reason).toBe("stop");
    expect(last.choices[0].delta).toEqual({});
  });

  it("splits text and reasoning over several chunks", async () => {
    m.enqueue({ reasoning: "thinking hard", text: "hello world" });
    const { events } = await collect(await post(m, STREAM));
    const d = deltas(events);
    const reasoning = d.filter((x) => x.reasoning_content !== undefined);
    const content = d.filter((x) => typeof x.content === "string" && x.content !== "");
    expect(reasoning.length).toBeGreaterThan(1);
    expect(content.length).toBeGreaterThan(1);
    expect(reasoning.map((x) => x.reasoning_content).join("")).toBe("thinking hard");
    expect(content.map((x) => x.content).join("")).toBe("hello world");
  });

  it("fragments tool calls that re-assemble to the original JSON", async () => {
    const args = { path: "/tmp/some/file.txt", n: 42 };
    m.enqueue({ toolCalls: [{ id: "call_1", name: "read_file", arguments: args }] });
    const { events } = await collect(await post(m, STREAM));
    const frags = deltas(events).flatMap((d) => d.tool_calls ?? []);
    expect(frags.length).toBeGreaterThan(2);
    expect(frags[0]).toEqual({
      index: 0,
      id: "call_1",
      type: "function",
      function: { name: "read_file", arguments: "" },
    });
    for (const f of frags.slice(1)) expect(Object.keys(f).sort()).toEqual(["function", "index"]);
    expect(JSON.parse(frags.map((f) => f.function.arguments).join(""))).toEqual(args);
    const finish = events.filter((e) => e.choices.length > 0).at(-1).choices[0].finish_reason;
    expect(finish).toBe("tool_calls");
  });

  it("uses index 0 and 1 for two tool calls", async () => {
    m.enqueue({
      toolCalls: [
        { id: "a", name: "one", arguments: { x: 1 } },
        { id: "b", name: "two", arguments: { y: "two" } },
      ],
    });
    const { events } = await collect(await post(m, STREAM));
    const frags = deltas(events).flatMap((d) => d.tool_calls ?? []);
    const byIndex = new Map<number, string>();
    for (const f of frags) byIndex.set(f.index, (byIndex.get(f.index) ?? "") + f.function.arguments);
    expect([...byIndex.keys()].sort()).toEqual([0, 1]);
    expect(JSON.parse(byIndex.get(0)!)).toEqual({ x: 1 });
    expect(JSON.parse(byIndex.get(1)!)).toEqual({ y: "two" });
    expect(frags.filter((f) => f.id !== undefined).map((f) => [f.index, f.id, f.function.name])).toEqual([
      [0, "a", "one"],
      [1, "b", "two"],
    ]);
  });

  it("sends a string argument raw, even invalid JSON", async () => {
    m.enqueue({ toolCalls: [{ id: "c", name: "t", arguments: '{"broken": ' }] });
    const { events } = await collect(await post(m, STREAM));
    const joined = deltas(events)
      .flatMap((d) => d.tool_calls ?? [])
      .map((f) => f.function.arguments)
      .join("");
    expect(joined).toBe('{"broken": ');
    expect(() => JSON.parse(joined)).toThrow();
  });

  it("sends a usage chunk only when include_usage is true", async () => {
    m.enqueue(
      { text: "a", usage: { prompt_tokens: 100, completion_tokens: 7, cached_tokens: 40 } },
      { text: "b" },
      { text: "c" },
    );
    const withUsage = await collect(await post(m, STREAM));
    const last = withUsage.events.at(-1);
    expect(last.choices).toEqual([]);
    expect(last.usage.prompt_tokens).toBe(100);
    expect(last.usage.completion_tokens).toBe(7);
    expect(last.usage.prompt_tokens_details).toEqual({ cached_tokens: 40 });

    const dflt = await collect(await post(m, STREAM));
    expect(dflt.events.at(-1).usage.prompt_tokens).toBe(10);
    expect(dflt.events.at(-1).usage.completion_tokens).toBe(5);

    const without = await collect(await post(m, { model: "x", messages: [], stream: true }));
    expect(without.events.some((e) => e.usage !== undefined)).toBe(false);
  });

  it("honours an explicit finishReason", async () => {
    m.enqueue({ text: "cut", finishReason: "length" });
    const { events } = await collect(await post(m, STREAM));
    expect(events.filter((e) => e.choices.length > 0).at(-1).choices[0].finish_reason).toBe("length");
  });

  it("fails loudly with 500 when the script is exhausted", async () => {
    const res = await post(m, STREAM);
    expect(res.status).toBe(500);
    const body = (await res.json()) as Json;
    expect(body.error.message).toMatch(/script exhausted/);
    expect(m.requests).toHaveLength(1);
  });

  it("replies with a custom status and a JSON error body", async () => {
    m.enqueue({ status: 429 }, { text: "after" });
    const res = await post(m, STREAM);
    expect(res.status).toBe(429);
    expect(res.headers.get("content-type")).toContain("application/json");
    expect(((await res.json()) as Json).error).toBeDefined();
    const next = await collect(await post(m, STREAM));
    expect(deltas(next.events).map((d) => d.content ?? "").join("")).toBe("after");
  });

  it("hold delays the stream after the first chunk", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    m.enqueue({ text: "held text", hold });
    const res = await post(m, STREAM);
    const it = sse(res);
    const first = JSON.parse((await it.next()).value as string);
    expect(first.choices[0].delta.role).toBe("assistant");

    const raced = await Promise.race([
      it.next().then(() => "chunk"),
      new Promise<string>((r) => setTimeout(() => r("quiet"), 150)),
    ]);
    // The pending it.next() above is still outstanding; it resolves after release.
    expect(raced).toBe("quiet");
    release();
    const rest: string[] = [];
    for (let n = await it.next(); !n.done; n = await it.next()) rest.push(n.value);
    expect(rest.at(-1)).toBe("[DONE]");
  });

  it("records requests with bodies and headers", async () => {
    m.enqueue({ text: "x" }, { text: "y" });
    await collect(await post(m, { ...STREAM, messages: [{ role: "user", content: "one" }] }));
    await collect(await post(m, { ...STREAM, messages: [{ role: "user", content: "two" }] }));
    expect(m.requests).toHaveLength(2);
    expect(m.requests[0]!.body.messages[0].content).toBe("one");
    expect(m.requests[1]!.body.messages[0].content).toBe("two");
    expect(m.requests[0]!.body.stream_options).toEqual({ include_usage: true });
    expect(m.requests[0]!.headers["authorization"]).toBe("Bearer k");
  });

  it("waitForRequests resolves and times out clearly", async () => {
    m.enqueue({ text: "x" });
    const waiting = m.waitForRequests(1);
    await collect(await post(m, STREAM));
    await waiting;
    await m.waitForRequests(1);
    await expect(m.waitForRequests(5, 50)).rejects.toThrow(/timed out.*5 request.*got 1/);
  });

  it("survives a client abort mid-stream, including a late hold release", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => {
      release = r;
    });
    m.enqueue({ text: "abandoned", hold }, { text: "next" });
    const ac = new AbortController();
    const res = await post(m, STREAM, ac.signal);
    const it = sse(res);
    await it.next();
    ac.abort();
    await it.return(undefined).catch(() => undefined);
    release();
    await new Promise((r) => setTimeout(r, 50));

    const { events, done } = await collect(await post(m, STREAM));
    expect(done).toBe(true);
    expect(deltas(events).map((d) => d.content ?? "").join("")).toBe("next");
  });

  it("returns 404 for other paths and methods", async () => {
    const base = m.url.replace("/v1/chat/completions", "");
    expect((await fetch(`${base}/v1/other`, { method: "POST", body: "{}" })).status).toBe(404);
    expect((await fetch(m.url)).status).toBe(404);
    expect(m.requests).toHaveLength(0);
  });

  it("close() finishes with a stream still open", async () => {
    const hold = new Promise<void>(() => undefined); // never resolves
    m.enqueue({ text: "stuck", hold });
    const res = await post(m, STREAM);
    const it = sse(res);
    await it.next();
    await m.close();
    await it.return(undefined).catch(() => undefined);
  });
});
