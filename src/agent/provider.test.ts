import { createServer } from "node:http";
import type { Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel } from "../../test/helpers/fake-model.js";
import type { FakeModel } from "../../test/helpers/fake-model.js";
import { nativeParts } from "../proto/events.js";
import { ProviderAborted, ProviderError, streamChat, wantsPromptCache } from "./provider.js";
import type { ChatRequest } from "./provider.js";

type Delta = { kind: "text" | "thinking"; index: number; delta: string };

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

let fake: FakeModel;
beforeEach(async () => {
  fake = await startFakeModel();
});
afterEach(async () => {
  await fake.close();
});

function req(url: string, extra: Partial<ChatRequest> = {}, deltas: Delta[] = []): ChatRequest {
  return {
    provider: { id: "p", url },
    upstream: "up-model",
    messages: [{ role: "user", content: "hi" }],
    tools: [],
    signal: new AbortController().signal,
    onDelta: (d) => deltas.push(d),
    ...extra,
  };
}

// ---------------------------------------------------------------- local raw SSE server

interface Raw {
  url: string;
  close(): Promise<void>;
}
async function rawServer(handler: (res: ServerResponse) => void | Promise<void>): Promise<Raw> {
  const server: Server = createServer((rq, res) => {
    rq.resume();
    rq.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      void Promise.resolve(handler(res)).catch(() => res.destroy());
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/x`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

const chunk = (delta: Record<string, unknown>, finish: string | null = null): string =>
  JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] });

async function withRaw<T>(handler: (res: ServerResponse) => void | Promise<void>, fn: (url: string) => Promise<T>): Promise<T> {
  const raw = await rawServer(handler);
  try {
    return await fn(raw.url);
  } finally {
    await raw.close();
  }
}

// ---------------------------------------------------------------- content

describe("streamChat with the fake model", () => {
  it("accumulates text and calls onDelta in order", async () => {
    fake.enqueue({ text: "Hello, wonderful world" });
    const deltas: Delta[] = [];
    const r = await streamChat(req(fake.url, {}, deltas));
    expect(r.content).toEqual([{ type: "text", text: "Hello, wonderful world" }]);
    expect(r.stop).toBe("end_turn");
    expect(r.toolCalls).toEqual([]);
    expect(deltas.length).toBeGreaterThan(1);
    expect(deltas.every((d) => d.kind === "text" && d.index === 1)).toBe(true);
    expect(deltas.map((d) => d.delta).join("")).toBe("Hello, wonderful world");
  });

  it("accumulates thinking with index 0", async () => {
    fake.enqueue({ reasoning: "let me think", text: "ok" });
    const deltas: Delta[] = [];
    const r = await streamChat(req(fake.url, {}, deltas));
    expect(r.content).toEqual([
      { type: "thinking", text: "let me think" },
      { type: "text", text: "ok" },
    ]);
    const thinking = deltas.filter((d) => d.kind === "thinking");
    expect(thinking.every((d) => d.index === 0)).toBe(true);
    expect(thinking.map((d) => d.delta).join("")).toBe("let me think");
    // thinking arrives before text
    expect(deltas.findIndex((d) => d.kind === "text")).toBeGreaterThan(deltas.findLastIndex((d) => d.kind === "thinking"));
  });

  it("orders content: thinking, text, then tool calls in index order", async () => {
    fake.enqueue({
      reasoning: "hmm",
      text: "calling",
      toolCalls: [
        { id: "c1", name: "read", arguments: { path: "a" } },
        { id: "c2", name: "write", arguments: { path: "b", content: "x" } },
      ],
    });
    const r = await streamChat(req(fake.url));
    expect(r.content.map((c) => c.type)).toEqual(["thinking", "text", "tool_call", "tool_call"]);
    expect(r.stop).toBe("tool_use");
    expect(r.toolCalls).toEqual([
      { id: "c1", name: "read", args: { path: "a" }, argsError: null },
      { id: "c2", name: "write", args: { path: "b", content: "x" }, argsError: null },
    ]);
    const second = r.content[3];
    expect(second?.type === "tool_call" ? nativeParts(second.code) : null).toEqual({
      name: "write",
      args: { path: "b", content: "x" },
    });
    expect(second?.type === "tool_call" && second.id).toBe("c2");
  });

  it("assembles one tool call from fragmented arguments", async () => {
    fake.enqueue({ toolCalls: [{ id: "c1", name: "edit", arguments: { path: "/tmp/some/long/path", oldString: "abc" } }] });
    const r = await streamChat(req(fake.url));
    expect(r.toolCalls).toEqual([
      { id: "c1", name: "edit", args: { path: "/tmp/some/long/path", oldString: "abc" }, argsError: null },
    ]);
  });

  it("gives argsError and the raw string for invalid JSON arguments, without throwing", async () => {
    fake.enqueue({ toolCalls: [{ id: "c1", name: "read", arguments: '{"path": "a' }] });
    const r = await streamChat(req(fake.url));
    expect(r.toolCalls).toHaveLength(1);
    expect(r.toolCalls[0]?.args).toBe('{"path": "a');
    expect(r.toolCalls[0]?.argsError).toEqual(expect.any(String));
    expect(r.toolCalls[0]?.argsError).not.toBe("");
    expect(r.stop).toBe("tool_use");
  });

  it("treats empty arguments as {}", async () => {
    fake.enqueue({ toolCalls: [{ id: "c1", name: "ls", arguments: "" }] });
    const r = await streamChat(req(fake.url));
    expect(r.toolCalls).toEqual([{ id: "c1", name: "ls", args: {}, argsError: null }]);
  });

  it.each([
    ["stop", "end_turn"],
    ["tool_calls", "tool_use"],
    ["length", "max_tokens"],
    ["content_filter", "refusal"],
  ] as const)("maps finish_reason %s to %s", async (finishReason, stop) => {
    fake.enqueue({ text: "x", finishReason });
    const r = await streamChat(req(fake.url));
    expect(r.stop).toBe(stop);
  });

  it("returns tool_use when tool calls arrive with finish_reason stop", async () => {
    fake.enqueue({ toolCalls: [{ id: "c1", name: "ls", arguments: {} }], finishReason: "stop" });
    const r = await streamChat(req(fake.url));
    expect(r.stop).toBe("tool_use");
    expect(r.toolCalls).toHaveLength(1);
  });

  it("does not break the stream when onDelta throws", async () => {
    fake.enqueue({ text: "steady" });
    const r = await streamChat(
      req(fake.url, {
        onDelta: () => {
          throw new Error("boom");
        },
      }),
    );
    expect(r.content).toEqual([{ type: "text", text: "steady" }]);
  });

  // ---------------------------------------------------------------- usage

  it("computes usage without cached tokens", async () => {
    fake.enqueue({ text: "x", usage: { prompt_tokens: 100, completion_tokens: 20 } });
    const r = await streamChat(req(fake.url));
    expect(r.usage).toEqual({ input: 100, output: 20, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 0 });
  });

  it("subtracts cached tokens from input", async () => {
    fake.enqueue({ text: "x", usage: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 60 } });
    const r = await streamChat(req(fake.url));
    expect(r.usage.input).toBe(40);
    expect(r.usage.cache_read).toBe(60);
    expect(r.usage.output).toBe(20);
  });

  it("never lets input go below 0", async () => {
    fake.enqueue({ text: "x", usage: { prompt_tokens: 10, completion_tokens: 1, cached_tokens: 30 } });
    const r = await streamChat(req(fake.url));
    expect(r.usage.input).toBe(0);
    expect(r.usage.cache_read).toBe(30);
  });

  it("counts the tokens written to the cache apart from the input", async () => {
    fake.enqueue({ text: "x", usage: { prompt_tokens: 100, completion_tokens: 20, cached_tokens: 50, cache_write_tokens: 30 } });
    fake.enqueue({ text: "x", usage: { prompt_tokens: 10, completion_tokens: 1, cached_tokens: 8, cache_write_tokens: 30 } });
    const r = await streamChat(req(fake.url));
    expect(r.usage).toEqual({ input: 20, output: 20, cache_read: 50, cache_write: 30, reasoning: 0, cost_usd_micros: 0 });
    const over = await streamChat(req(fake.url));
    expect(over.usage).toMatchObject({ input: 0, cache_read: 8, cache_write: 30 });
  });

  it("gives empty usage when the server sends none", async () => {
    await withRaw(
      (res) => {
        res.write(`data: ${chunk({ content: "hi" })}\n\n`);
        res.write(`data: ${chunk({}, "stop")}\n\n`);
        res.end("data: [DONE]\n\n");
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.usage).toEqual({ input: 0, output: 0, cache_read: 0, cache_write: 0, reasoning: 0, cost_usd_micros: 0 });
      },
    );
  });

  it("reads reasoning_tokens", async () => {
    await withRaw(
      (res) => {
        res.write(`data: ${chunk({ content: "hi" }, "stop")}\n\n`);
        res.write(
          `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 4 } } })}\n\n`,
        );
        res.end("data: [DONE]\n\n");
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.usage).toMatchObject({ input: 5, output: 9, reasoning: 4 });
      },
    );
  });

  // ---------------------------------------------------------------- request shape

  it("sends the documented body and the Authorization header", async () => {
    fake.enqueue({ text: "x" });
    await streamChat(
      req(fake.url, {
        provider: { id: "p", url: fake.url, apiKey: "sk-secret-123" },
        messages: [
          { role: "system", content: "sys" },
          { role: "user", content: "hi" },
        ],
        tools: [{ name: "read", description: "Read a file", parameters: { type: "object", properties: {} } }],
      }),
    );
    const recorded = fake.requests[0];
    expect(recorded?.body).toEqual({
      model: "up-model",
      messages: [
        { role: "system", content: "sys" },
        { role: "user", content: "hi" },
      ],
      tools: [
        {
          type: "function",
          function: { name: "read", description: "Read a file", parameters: { type: "object", properties: {} } },
        },
      ],
      stream: true,
      stream_options: { include_usage: true },
    });
    expect(recorded?.headers["authorization"]).toBe("Bearer sk-secret-123");
  });

  it("sends no Authorization header without an api key, and no tools key for an empty list", async () => {
    fake.enqueue({ text: "x" });
    await streamChat(req(fake.url));
    const recorded = fake.requests[0];
    expect(recorded?.headers["authorization"]).toBeUndefined();
    expect(recorded?.body).not.toHaveProperty("tools");
  });

  it("asks for the prompt to be cached only where the provider is set to, and sends nothing of it otherwise", async () => {
    fake.enqueue({ text: "x" }, { text: "x" }, { text: "x" });
    await streamChat(req(fake.url, { provider: { id: "p", url: fake.url, promptCache: true } }));
    await streamChat(req(fake.url, { provider: { id: "p", url: fake.url, promptCache: false }, upstream: "anthropic/claude-haiku-5.5" }));
    await streamChat(req(fake.url, { upstream: "anthropic/claude-haiku-5.5" }));
    expect(fake.requests[0]?.body.cache_control).toEqual({ type: "ephemeral" });
    expect(fake.requests[1]?.body).not.toHaveProperty("cache_control");
    expect(fake.requests[2]?.body).not.toHaveProperty("cache_control");
  });

  it("by itself asks only for an Anthropic model through OpenRouter", () => {
    const openRouter = { id: "openrouter", url: "https://openrouter.ai/api/v1/chat/completions" };
    const other = { id: "gw", url: "https://gw.example/v1/chat/completions" };
    expect(wantsPromptCache(openRouter, "anthropic/claude-haiku-5.5")).toBe(true);
    expect(wantsPromptCache(openRouter, "~anthropic/claude-sonnet-latest")).toBe(true);
    expect(wantsPromptCache(openRouter, "openai/gpt-5.6")).toBe(false);
    expect(wantsPromptCache(openRouter, "google/anthropic/x")).toBe(false);
    expect(wantsPromptCache(other, "anthropic/claude-haiku-5.5")).toBe(false);
    expect(wantsPromptCache({ ...openRouter, promptCache: false }, "anthropic/claude-haiku-5.5")).toBe(false);
    expect(wantsPromptCache({ ...other, promptCache: true }, "any-model")).toBe(true);
  });

  // ---------------------------------------------------------------- errors

  it("throws ProviderError with status and a truncated body on HTTP 500", async () => {
    const big = await rawStatus(500, "E".repeat(2000));
    try {
      const err = await streamChat(req(big.url)).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      const pe = err as ProviderError;
      expect(pe.status).toBe(500);
      expect(pe.message).toContain("500");
      expect(pe.message).toContain("E".repeat(500));
      expect(pe.message).not.toContain("E".repeat(501));
    } finally {
      await big.close();
    }
  });

  it("reports the fake model's scripted HTTP error", async () => {
    fake.enqueue({ status: 503 });
    const err = await streamChat(req(fake.url)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(503);
    expect((err as ProviderError).message).toContain("scripted error 503");
  });

  it("never includes the api key in errors", async () => {
    const key = "sk-very-secret-key";
    // HTTP error whose body echoes the key
    const echo = await rawStatus(401, `bad key ${key}`);
    try {
      const err = await streamChat(req(echo.url, { provider: { id: "p", url: echo.url, apiKey: key } })).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ProviderError);
      expect((err as Error).message).not.toContain(key);
    } finally {
      await echo.close();
    }
    // network error
    const closed = await closedPortUrl();
    const err2 = await streamChat(req(closed, { provider: { id: "p", url: closed, apiKey: key } })).catch((e: unknown) => e);
    expect(err2).toBeInstanceOf(ProviderError);
    expect((err2 as Error).message).not.toContain(key);
    // bad chunk echoing the key
    await withRaw(
      (res) => {
        res.end(`data: not json ${key}\n\n`);
      },
      async (url) => {
        const err3 = await streamChat(req(url, { provider: { id: "p", url, apiKey: key } })).catch((e: unknown) => e);
        expect(err3).toBeInstanceOf(ProviderError);
        expect((err3 as Error).message).not.toContain(key);
      },
    );
  });

  it("throws ProviderError on connection refused", async () => {
    const url = await closedPortUrl();
    const err = await streamChat(req(url)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).not.toBeInstanceOf(TypeError);
  });

  // ---------------------------------------------------------------- cancellation and timeout

  it("aborts mid-stream with ProviderAborted, and the server still serves another request", async () => {
    const hold = deferred();
    fake.enqueue({ text: "partial text", hold: hold.promise }, { text: "second" });
    const ctl = new AbortController();
    const p = streamChat(req(fake.url, { signal: ctl.signal }));
    const settled = p.catch((e: unknown) => e);
    await fake.waitForRequests(1); // the server holds the reply: the call is open, which is all the abort needs
    ctl.abort();
    expect(await settled).toBeInstanceOf(ProviderAborted);
    hold.resolve();
    const r = await streamChat(req(fake.url));
    expect(r.content).toEqual([{ type: "text", text: "second" }]);
  });

  it("makes no request when the signal is already aborted", async () => {
    fake.enqueue({ text: "never" });
    const ctl = new AbortController();
    ctl.abort();
    await expect(streamChat(req(fake.url, { signal: ctl.signal }))).rejects.toBeInstanceOf(ProviderAborted);
    await sleep(50);
    expect(fake.requests).toHaveLength(0);
  });

  it("errors when the provider goes silent", async () => {
    const hold = deferred();
    fake.enqueue({ text: "partial", hold: hold.promise });
    const started = Date.now();
    const err = await streamChat(req(fake.url, { idleTimeoutMs: 150 })).catch((e: unknown) => e);
    hold.resolve();
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as Error).message).toMatch(/silent/);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it("does not trip the idle timeout on a slow but steady stream", async () => {
    await withRaw(
      async (res) => {
        for (let i = 0; i < 8; i++) {
          res.write(`data: ${chunk({ content: `${i}` })}\n\n`);
          await sleep(40);
        }
        res.write(`data: ${chunk({}, "stop")}\n\n`);
        res.end("data: [DONE]\n\n");
      },
      async (url) => {
        const r = await streamChat(req(url, { idleTimeoutMs: 150 }));
        expect(r.content).toEqual([{ type: "text", text: "01234567" }]);
      },
    );
  });
});

// ---------------------------------------------------------------- SSE edge cases

describe("SSE parsing", () => {
  it("errors when the stream is cut before finish_reason", async () => {
    await withRaw(
      (res) => {
        res.end(`data: ${chunk({ content: "partial" })}\n\n`);
      },
      async (url) => {
        const err = await streamChat(req(url)).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProviderError);
        expect((err as Error).message).toMatch(/stream ended early/);
      },
    );
  });

  it("errors when [DONE] arrives with no finish_reason", async () => {
    await withRaw(
      (res) => {
        res.end(`data: ${chunk({ content: "partial" })}\n\ndata: [DONE]\n\n`);
      },
      async (url) => {
        const err = await streamChat(req(url)).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProviderError);
        expect((err as Error).message).toMatch(/stream ended early/);
      },
    );
  });

  it("accepts a finish_reason without [DONE]", async () => {
    await withRaw(
      (res) => {
        res.end(`data: ${chunk({ content: "ok" }, "stop")}\n\n`);
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.content).toEqual([{ type: "text", text: "ok" }]);
      },
    );
  });

  it("errors on a chunk of invalid JSON", async () => {
    await withRaw(
      (res) => {
        res.end(`data: {"choices": [\n\ndata: [DONE]\n\n`);
      },
      async (url) => {
        const err = await streamChat(req(url)).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ProviderError);
        expect((err as Error).message).toMatch(/invalid JSON/);
      },
    );
  });

  it("handles CRLF line endings, comment lines and other fields", async () => {
    await withRaw(
      (res) => {
        res.write(`: keep-alive\r\n\r\n`);
        res.write(`event: message\r\nid: 1\r\ndata: ${chunk({ content: "a" })}\r\n\r\n`);
        res.write(`:comment\r\ndata:${chunk({ content: "b" })}\r\n\r\n`);
        res.write(`data: ${chunk({}, "stop")}\r\n\r\n`);
        res.end(`data: [DONE]\r\n\r\n`);
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.content).toEqual([{ type: "text", text: "ab" }]);
      },
    );
  });

  it("joins several data lines of one event with a newline", async () => {
    await withRaw(
      (res) => {
        // A JSON document split across lines: whitespace between tokens is legal.
        res.write(`data: {"choices":[{"delta":\ndata: {"content":"multi"},\ndata: "finish_reason":"stop"}]}\n\n`);
        res.end("data: [DONE]\n\n");
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.content).toEqual([{ type: "text", text: "multi" }]);
        expect(r.stop).toBe("end_turn");
      },
    );
  });

  it("handles events split across network reads, including a CRLF split in two", async () => {
    const full = `data: ${chunk({ content: "split" })}\r\n\r\ndata: ${chunk({}, "stop")}\r\n\r\ndata: [DONE]\r\n\r\n`;
    await withRaw(
      async (res) => {
        for (const ch of full) {
          res.write(ch);
          await sleep(1);
        }
        res.end();
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.content).toEqual([{ type: "text", text: "split" }]);
      },
    );
  });

  it("handles a multi-byte UTF-8 character split across reads", async () => {
    const bytes = Buffer.from(`data: ${chunk({ content: "日本語 é 😀" })}\n\ndata: ${chunk({}, "stop")}\n\ndata: [DONE]\n\n`, "utf8");
    await withRaw(
      async (res) => {
        // Split inside every multi-byte sequence by writing three bytes at a time with a pause.
        for (let i = 0; i < bytes.length; i += 3) {
          res.write(bytes.subarray(i, i + 3));
          await sleep(2);
        }
        res.end();
      },
      async (url) => {
        const deltas: Delta[] = [];
        const r = await streamChat(req(url, {}, deltas));
        expect(r.content).toEqual([{ type: "text", text: "日本語 é 😀" }]);
        expect(deltas.map((d) => d.delta).join("")).toBe("日本語 é 😀");
      },
    );
  });

  it("allows a repeated or omitted id and name in later tool-call fragments", async () => {
    await withRaw(
      (res) => {
        const tc = (o: Record<string, unknown>): string => `data: ${chunk({ tool_calls: [o] })}\n\n`;
        res.write(tc({ index: 0, id: "c1", type: "function", function: { name: "read", arguments: "" } }));
        res.write(tc({ index: 0, id: "c1", function: { name: "read", arguments: '{"pa' } }));
        res.write(tc({ index: 0, function: { arguments: 'th":"x"}' } }));
        res.write(`data: ${chunk({}, "tool_calls")}\n\n`);
        res.end("data: [DONE]\n\n");
      },
      async (url) => {
        const r = await streamChat(req(url));
        expect(r.toolCalls).toEqual([{ id: "c1", name: "read", args: { path: "x" }, argsError: null }]);
      },
    );
  });
});

// ---------------------------------------------------------------- helpers needing a server

async function rawStatus(status: number, body: string): Promise<Raw> {
  const server = createServer((rq, res) => {
    rq.resume();
    rq.on("end", () => {
      res.writeHead(status, { "content-type": "text/plain" });
      res.end(body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}/x`,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

async function closedPortUrl(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return `http://127.0.0.1:${port}/x`;
}
