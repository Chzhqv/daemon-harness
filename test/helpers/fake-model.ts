import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

export interface FakeToolCall {
  id: string;
  name: string;
  /** JSON-encoded on the wire; a string is sent raw, so a test can send invalid JSON. */
  arguments: unknown;
}

export interface ScriptedTurn {
  text?: string;
  /** Streamed as delta.reasoning_content. */
  reasoning?: string;
  toolCalls?: FakeToolCall[];
  /** Default: tool_calls if toolCalls is non-empty, else stop. */
  finishReason?: "stop" | "tool_calls" | "length" | "content_filter";
  /** Default {prompt_tokens: 10, completion_tokens: 5}. */
  usage?: { prompt_tokens: number; completion_tokens: number; cached_tokens?: number; cache_write_tokens?: number; cost?: number };
  /** When set and not 200: reply with this HTTP status and a JSON error body, no stream. */
  status?: number;
  /** The response stops after its first chunk until this resolves. */
  hold?: Promise<void>;
}

export interface RecordedRequest {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
  headers: Record<string, string | string[] | undefined>;
}

export interface FakeModel {
  /** http://127.0.0.1:<port>/v1/chat/completions */
  readonly url: string;
  readonly requests: RecordedRequest[];
  enqueue(...turns: ScriptedTurn[]): void;
  /**
   * Queues turns for requests whose system message contains `tag` (e.g. "You are @lead"), so that
   * several agents calling at once each get their own script. Other requests use the main queue.
   */
  enqueueFor(tag: string, ...turns: ScriptedTurn[]): void;
  waitForRequests(n: number, timeoutMs?: number): Promise<void>;
  close(): Promise<void>;
}

const MODEL_NAME = "fake-model";
const CHUNK_DELAY_MS = 2;

function pieces(s: string): string[] {
  if (s.length === 0) return [];
  const size = Math.min(4, Math.max(1, Math.ceil(s.length / 2)));
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const parts: Buffer[] = [];
    req.on("data", (c: Buffer) => parts.push(c));
    req.on("end", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("error", () => resolve(Buffer.concat(parts).toString("utf8")));
    req.on("close", () => resolve(Buffer.concat(parts).toString("utf8")));
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  if (res.destroyed || res.writableEnded) return;
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

function encodeArguments(a: unknown): string {
  if (typeof a === "string") return a;
  return JSON.stringify(a) ?? "{}";
}

interface Chunk {
  choices: unknown[];
  usage?: unknown;
}

function buildChunks(turn: ScriptedTurn, includeUsage: boolean): { chunks: Chunk[] } {
  const calls = turn.toolCalls ?? [];
  const finish = turn.finishReason ?? (calls.length > 0 ? "tool_calls" : "stop");
  const usage = turn.usage ?? { prompt_tokens: 10, completion_tokens: 5 };
  const choice = (delta: Record<string, unknown>, finishReason: string | null): Chunk => ({
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });

  const chunks: Chunk[] = [choice({ role: "assistant", content: "" }, null)];
  for (const p of pieces(turn.reasoning ?? "")) chunks.push(choice({ reasoning_content: p }, null));
  for (const p of pieces(turn.text ?? "")) chunks.push(choice({ content: p }, null));
  calls.forEach((call, index) => {
    chunks.push(
      choice(
        {
          tool_calls: [
            { index, id: call.id, type: "function", function: { name: call.name, arguments: "" } },
          ],
        },
        null,
      ),
    );
    for (const p of pieces(encodeArguments(call.arguments))) {
      chunks.push(choice({ tool_calls: [{ index, function: { arguments: p } }] }, null));
    }
  });
  chunks.push(choice({}, finish));
  if (includeUsage) {
    chunks.push({
      choices: [],
      usage: {
        prompt_tokens: usage.prompt_tokens,
        completion_tokens: usage.completion_tokens,
        total_tokens: usage.prompt_tokens + usage.completion_tokens,
        prompt_tokens_details: {
          cached_tokens: usage.cached_tokens ?? 0,
          ...(usage.cache_write_tokens !== undefined ? { cache_write_tokens: usage.cache_write_tokens } : {}),
        },
        ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
      },
    });
  }
  return { chunks };
}

function writeFlushed(res: ServerResponse, data: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (res.destroyed || res.writableEnded) return resolve(false);
    try {
      res.write(data, (err) => resolve(!err));
    } catch {
      resolve(false);
    }
  });
}

function nonStreamBody(turn: ScriptedTurn): unknown {
  const calls = turn.toolCalls ?? [];
  const usage = turn.usage ?? { prompt_tokens: 10, completion_tokens: 5 };
  const message: Record<string, unknown> = { role: "assistant", content: turn.text ?? "" };
  if (turn.reasoning !== undefined) message["reasoning_content"] = turn.reasoning;
  if (calls.length > 0) {
    message["tool_calls"] = calls.map((c) => ({
      id: c.id,
      type: "function",
      function: { name: c.name, arguments: encodeArguments(c.arguments) },
    }));
  }
  return {
    id: "chatcmpl-fake",
    object: "chat.completion",
    created: 0,
    model: MODEL_NAME,
    choices: [
      {
        index: 0,
        message,
        finish_reason: turn.finishReason ?? (calls.length > 0 ? "tool_calls" : "stop"),
      },
    ],
    usage: {
      prompt_tokens: usage.prompt_tokens,
      completion_tokens: usage.completion_tokens,
      total_tokens: usage.prompt_tokens + usage.completion_tokens,
      prompt_tokens_details: {
        cached_tokens: usage.cached_tokens ?? 0,
        ...(usage.cache_write_tokens !== undefined ? { cache_write_tokens: usage.cache_write_tokens } : {}),
      },
      ...(usage.cost !== undefined ? { cost: usage.cost } : {}),
    },
  };
}

async function streamTurn(
  res: ServerResponse,
  turn: ScriptedTurn,
  includeUsage: boolean,
  id: string,
): Promise<void> {
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
    connection: "keep-alive",
  });
  const { chunks } = buildChunks(turn, includeUsage);
  let closed = false;
  const closedPromise = new Promise<void>((resolve) => {
    res.on("close", () => {
      closed = true;
      resolve();
    });
  });

  for (let i = 0; i < chunks.length; i++) {
    const c = chunks[i] as Chunk;
    const payload = { id, object: "chat.completion.chunk", created: 0, model: MODEL_NAME, ...c };
    if (!(await writeFlushed(res, `data: ${JSON.stringify(payload)}\n\n`))) return;
    if (i === 0 && turn.hold) {
      await Promise.race([turn.hold.catch(() => undefined), closedPromise]);
      if (closed) return;
    }
    await Promise.race([sleep(CHUNK_DELAY_MS), closedPromise]);
    if (closed) return;
  }
  if (await writeFlushed(res, "data: [DONE]\n\n")) res.end();
}

export async function startFakeModel(): Promise<FakeModel> {
  const queue: ScriptedTurn[] = [];
  const routed = new Map<string, ScriptedTurn[]>();
  const requests: RecordedRequest[] = [];
  let waiters: Array<{ n: number; resolve: () => void }> = [];
  let counter = 0;

  const notify = (): void => {
    const ready = waiters.filter((w) => requests.length >= w.n);
    waiters = waiters.filter((w) => requests.length < w.n);
    for (const w of ready) w.resolve();
  };

  const server: Server = createServer((req, res) => {
    res.on("error", () => undefined);
    req.on("error", () => undefined);
    const path = (req.url ?? "").split("?")[0];
    if (req.method !== "POST" || path !== "/v1/chat/completions") {
      req.resume();
      sendJson(res, 404, { error: { message: `not found: ${req.method} ${path}` } });
      return;
    }
    void (async () => {
      const raw = await readBody(req);
      let body: unknown;
      try {
        body = JSON.parse(raw);
      } catch {
        sendJson(res, 400, { error: { message: "fake model: request body is not valid JSON" } });
        return;
      }
      requests.push({ body, headers: { ...req.headers } });
      notify();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const system = (body as any)?.messages?.[0];
      const systemText = system?.role === "system" && typeof system.content === "string" ? system.content : "";
      let own: ScriptedTurn[] = queue;
      for (const [tag, turns] of routed) {
        if (systemText.includes(tag)) {
          own = turns;
          break;
        }
      }
      const turn = own.shift();
      if (!turn) {
        sendJson(res, 500, {
          error: {
            message: `fake model: script exhausted (request #${requests.length} has no queued turn)`,
            type: "script_exhausted",
          },
        });
        return;
      }
      if (turn.status !== undefined && turn.status !== 200) {
        sendJson(res, turn.status, {
          error: { message: `fake model: scripted error ${turn.status}`, type: "scripted_error" },
        });
        return;
      }
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const b = body as any;
      if (b?.stream !== true) {
        sendJson(res, 200, nonStreamBody(turn));
        return;
      }
      const includeUsage = b?.stream_options?.include_usage === true;
      await streamTurn(res, turn, includeUsage, `chatcmpl-fake-${++counter}`);
    })().catch(() => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    });
  });
  server.on("clientError", (_err, socket) => {
    socket.destroy();
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const port = (server.address() as AddressInfo).port;

  return {
    url: `http://127.0.0.1:${port}/v1/chat/completions`,
    requests,
    enqueue(...turns: ScriptedTurn[]): void {
      queue.push(...turns);
    },
    enqueueFor(tag: string, ...turns: ScriptedTurn[]): void {
      const own = routed.get(tag) ?? [];
      own.push(...turns);
      routed.set(tag, own);
    },
    waitForRequests(n: number, timeoutMs = 10000): Promise<void> {
      if (requests.length >= n) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const waiter = {
          n,
          resolve: () => {
            clearTimeout(timer);
            resolve();
          },
        };
        const timer = setTimeout(() => {
          waiters = waiters.filter((w) => w !== waiter);
          reject(
            new Error(
              `fake model: timed out after ${timeoutMs}ms waiting for ${n} request(s); got ${requests.length}`,
            ),
          );
        }, timeoutMs);
        waiters.push(waiter);
      });
    },
    close(): Promise<void> {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
