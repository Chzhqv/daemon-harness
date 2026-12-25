/**
 * Model provider: a streaming OpenAI-compatible Chat Completions client (SPEC section 9).
 *
 * No SDK. It uses the built-in fetch and a hand-written SSE parser.
 */
import type { ProviderConfig } from "../config.js";
import { emptyUsage, nativeToolCall } from "../proto/events.js";
import type { Content, Stop, Usage } from "../proto/events.js";

export interface ChatMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null;
  tool_calls?: { id: string; type: "function"; function: { name: string; arguments: string } }[];
  tool_call_id?: string;
}

export interface ToolSchema {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  provider: ProviderConfig;
  upstream: string;
  messages: ChatMessage[];
  tools: ToolSchema[];
  signal: AbortSignal;
  onDelta: (delta: { kind: "text" | "thinking"; index: number; delta: string }) => void;
  /** Reasoning effort; unset sends none (the model's default). */
  effort?: string;
  /** Output cap in tokens, sent as max_tokens. */
  maxOutput?: number;
  /** Default 300000: no bytes from the server for this long is an error. */
  idleTimeoutMs?: number;
}

export interface ToolCallRequest {
  id: string;
  name: string;
  args: unknown;
  argsError: string | null;
}

export interface ChatResult {
  content: Content[];
  toolCalls: ToolCallRequest[];
  usage: Usage;
  stop: Stop;
}

/**
 * Why a call failed, which decides what the loop does next:
 * - quota: out of credit or plan; retrying cannot help, a fallback can
 * - rate_limit, upstream, transport, timeout, cut: may pass; retry, then fall back
 * - fatal: the request itself is wrong (bad key, bad model, bad body); neither helps
 */
export type ProviderErrorKind = "quota" | "rate_limit" | "upstream" | "transport" | "timeout" | "cut" | "fatal";

export class ProviderError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly kind: ProviderErrorKind = "fatal",
  ) {
    super(message);
    this.name = "ProviderError";
  }

  /** Worth sending the same call again after a pause. */
  get retryable(): boolean {
    return this.kind !== "quota" && this.kind !== "fatal";
  }

  /** Worth moving the rest of the run to the fallback model. */
  get fallbackable(): boolean {
    return this.kind !== "fatal";
  }
}

/** The kind of an HTTP error reply. */
export function httpErrorKind(status: number, body: string): ProviderErrorKind {
  if (status === 402 || /quota|insufficient[ _]credits|credit balance|billing/i.test(body)) return "quota";
  if (status === 429) return "rate_limit";
  if (status === 408 || status >= 500) return "upstream";
  return "fatal";
}

/** OpenRouter takes `reasoning: {effort}` and reports cost when asked; others take `reasoning_effort`. */
function isOpenRouter(url: string): boolean {
  return /(^|\.|\/\/)openrouter\.ai\//.test(url);
}

/**
 * Whether the request carries `cache_control`, which asks the provider to cache the prompt up to its
 * last block and to read what an earlier request cached.
 *
 * An Anthropic model caches nothing unless the request asks, and OpenRouter takes the one top-level
 * field for it. Other models cache by themselves, and a server that does not know the field may
 * refuse the request, so nothing is sent elsewhere unless the provider's `prompt_cache` says so.
 */
export function wantsPromptCache(provider: ProviderConfig, upstream: string): boolean {
  if (provider.promptCache !== undefined) return provider.promptCache;
  return isOpenRouter(provider.url) && /^~?anthropic\//.test(upstream);
}

export class ProviderAborted extends Error {
  constructor(message = "request aborted") {
    super(message);
    this.name = "ProviderAborted";
  }
}

const DEFAULT_IDLE_TIMEOUT_MS = 300_000;
const MAX_BODY_IN_ERROR = 500;

interface PendingCall {
  id: string;
  name: string;
  args: string;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function count(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
}

function mapFinish(reason: string, hasCalls: boolean): Stop {
  switch (reason) {
    case "stop":
      return hasCalls ? "tool_use" : "end_turn";
    case "tool_calls":
    case "function_call":
      return "tool_use";
    case "length":
      return "max_tokens";
    case "content_filter":
      return "refusal";
    default:
      return hasCalls ? "tool_use" : "end_turn";
  }
}

function parseUsage(raw: unknown): Usage {
  if (!isRecord(raw)) return emptyUsage();
  const usage = emptyUsage();
  const prompt = count(raw["prompt_tokens"]);
  const details = raw["prompt_tokens_details"];
  // `prompt_tokens` is the whole input; what was read from the cache and what was written to it are
  // parts of it (`cache_write_tokens` comes only from providers that price a cache write).
  const cached = isRecord(details) ? count(details["cached_tokens"]) : 0;
  const written = isRecord(details) ? count(details["cache_write_tokens"]) : 0;
  usage.input = Math.max(0, prompt - cached - written);
  usage.cache_read = cached;
  usage.cache_write = written;
  usage.output = count(raw["completion_tokens"]);
  const out = raw["completion_tokens_details"];
  if (isRecord(out)) usage.reasoning = count(out["reasoning_tokens"]);
  // OpenRouter reports what the call cost, in US dollars.
  const cost = raw["cost"];
  if (typeof cost === "number" && Number.isFinite(cost) && cost > 0) usage.cost_usd_micros = Math.round(cost * 1_000_000);
  return usage;
}

function parseArgs(raw: string): { args: unknown; argsError: string | null } {
  if (raw.trim() === "") return { args: {}, argsError: null };
  try {
    return { args: JSON.parse(raw) as unknown, argsError: null };
  } catch (e) {
    return { args: raw, argsError: `arguments are not valid JSON: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export async function streamChat(request: ChatRequest): Promise<ChatResult> {
  const { provider, signal } = request;
  if (signal.aborted) throw new ProviderAborted();

  const idleMs = request.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const apiKey = provider.apiKey;
  const scrub = (s: string): string => (apiKey ? s.split(apiKey).join("[redacted]") : s);

  const controller = new AbortController();
  let timedOut = false;
  let timer: NodeJS.Timeout | undefined;
  const armTimer = (): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, idleMs);
  };
  const onAbort = (): void => controller.abort();
  signal.addEventListener("abort", onAbort, { once: true });

  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const body: Record<string, unknown> = {
      model: request.upstream,
      messages: request.messages,
      stream: true,
      stream_options: { include_usage: true },
    };
    const openRouter = isOpenRouter(provider.url);
    if (openRouter) body["usage"] = { include: true };
    if (request.effort !== undefined) {
      if (openRouter) body["reasoning"] = { effort: request.effort };
      else body["reasoning_effort"] = request.effort;
    }
    if (request.maxOutput !== undefined) body["max_tokens"] = request.maxOutput;
    if (wantsPromptCache(provider, request.upstream)) body["cache_control"] = { type: "ephemeral" };
    if (request.tools.length > 0) {
      body["tools"] = request.tools.map((t) => ({
        type: "function",
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    }
    const headers: Record<string, string> = { "content-type": "application/json", accept: "text/event-stream" };
    if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;

    armTimer();
    const res = await fetch(provider.url, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    armTimer();

    if (!res.ok) {
      let text = "";
      try {
        text = await res.text();
      } catch {
        // the status is what matters
      }
      throw new ProviderError(
        scrub(`provider returned HTTP ${res.status}: ${text.slice(0, MAX_BODY_IN_ERROR)}`),
        res.status,
        httpErrorKind(res.status, text),
      );
    }
    if (!res.body) throw new ProviderError("provider response has no body", undefined, "cut");

    // ---- stream state
    let text = "";
    let thinking = "";
    const calls = new Map<number, PendingCall>();
    let finish = null as string | null;
    let usageRaw: unknown = undefined;
    let done = false as boolean;

    const emit = (kind: "text" | "thinking", delta: string): void => {
      try {
        request.onDelta({ kind, index: kind === "thinking" ? 0 : 1, delta });
      } catch {
        // a throwing consumer must not break the stream
      }
    };

    const handleData = (data: string, atEof: boolean): void => {
      if (data.trim() === "[DONE]") {
        done = true;
        return;
      }
      let obj: unknown;
      try {
        obj = JSON.parse(data);
      } catch (e) {
        if (atEof) return; // a cut final event: reported as "stream ended early"
        throw new ProviderError(
          scrub(`invalid JSON in stream chunk: ${e instanceof Error ? e.message : String(e)}`),
          undefined,
          "cut",
        );
      }
      if (!isRecord(obj)) return;
      const err = obj["error"];
      if (err !== undefined && err !== null) {
        const msg = isRecord(err) && typeof err["message"] === "string" ? err["message"] : JSON.stringify(err);
        const code = isRecord(err) && typeof err["code"] === "number" ? err["code"] : 502;
        throw new ProviderError(
          scrub(`provider error in stream: ${String(msg).slice(0, MAX_BODY_IN_ERROR)}`),
          undefined,
          httpErrorKind(code, String(msg)),
        );
      }
      if (obj["usage"] !== undefined && obj["usage"] !== null) usageRaw = obj["usage"];
      const choices = obj["choices"];
      const choice = Array.isArray(choices) ? (choices[0] as unknown) : undefined;
      if (!isRecord(choice)) return;
      const delta = choice["delta"];
      if (isRecord(delta)) {
        const reasoning = delta["reasoning_content"];
        if (typeof reasoning === "string" && reasoning !== "") {
          thinking += reasoning;
          emit("thinking", reasoning);
        }
        const content = delta["content"];
        if (typeof content === "string" && content !== "") {
          text += content;
          emit("text", content);
        }
        const fragments = delta["tool_calls"];
        if (Array.isArray(fragments)) {
          fragments.forEach((frag: unknown, pos) => {
            if (!isRecord(frag)) return;
            const index = typeof frag["index"] === "number" ? frag["index"] : pos;
            let call = calls.get(index);
            if (!call) {
              call = { id: "", name: "", args: "" };
              calls.set(index, call);
            }
            if (typeof frag["id"] === "string" && frag["id"] !== "" && call.id === "") call.id = frag["id"];
            const fn = frag["function"];
            if (isRecord(fn)) {
              if (typeof fn["name"] === "string" && fn["name"] !== "" && call.name === "") call.name = fn["name"];
              if (typeof fn["arguments"] === "string") call.args += fn["arguments"];
            }
          });
        }
      }
      const fr = choice["finish_reason"];
      if (typeof fr === "string" && fr !== "") finish = fr;
    };

    // ---- SSE parser
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let dataLines: string[] = [];

    const dispatch = (atEof: boolean): void => {
      if (dataLines.length === 0) return;
      const data = dataLines.join("\n");
      dataLines = [];
      handleData(data, atEof);
    };
    const handleLine = (line: string): void => {
      if (line === "") return dispatch(false);
      if (line.startsWith(":")) return;
      const colon = line.indexOf(":");
      const field = colon === -1 ? line : line.slice(0, colon);
      if (field !== "data") return;
      let value = colon === -1 ? "" : line.slice(colon + 1);
      if (value.startsWith(" ")) value = value.slice(1);
      dataLines.push(value);
    };
    /** Consumes complete lines of the buffer. A trailing CR waits for a possible LF unless `final`. */
    const drain = (final: boolean): void => {
      let start = 0;
      let i = 0;
      while (i < buffer.length && !done) {
        const ch = buffer.charCodeAt(i);
        if (ch === 10 || ch === 13) {
          if (ch === 13 && i === buffer.length - 1 && !final) break;
          const line = buffer.slice(start, i);
          if (ch === 13 && buffer.charCodeAt(i + 1) === 10) i++;
          i++;
          start = i;
          handleLine(line);
        } else {
          i++;
        }
      }
      buffer = buffer.slice(start);
    };

    reader = res.body.getReader();
    while (!done) {
      if (signal.aborted) throw new ProviderAborted();
      const { value, done: eof } = await reader.read();
      if (eof) break;
      armTimer();
      buffer += decoder.decode(value, { stream: true });
      drain(false);
    }
    if (!done) {
      buffer += decoder.decode();
      drain(true);
      if (!done && buffer !== "") {
        handleLine(buffer);
        buffer = "";
      }
      if (!done) dispatch(true);
    }

    if (finish === null) throw new ProviderError("stream ended early: no finish_reason received", undefined, "cut");

    const toolCalls: ToolCallRequest[] = [];
    const content: Content[] = [];
    if (thinking !== "") content.push({ type: "thinking", text: thinking });
    if (text !== "") content.push({ type: "text", text });
    for (const index of [...calls.keys()].sort((a, b) => a - b)) {
      const call = calls.get(index) as PendingCall;
      const id = call.id !== "" ? call.id : `call_${index}`;
      const { args, argsError } = parseArgs(call.args);
      toolCalls.push({ id, name: call.name, args, argsError });
      content.push(nativeToolCall(id, call.name, args));
    }
    return { content, toolCalls, usage: parseUsage(usageRaw), stop: mapFinish(finish, toolCalls.length > 0) };
  } catch (e) {
    if (signal.aborted) throw new ProviderAborted();
    if (e instanceof ProviderError || e instanceof ProviderAborted) throw e;
    if (timedOut) {
      throw new ProviderError(`provider went silent: no data for ${idleMs} ms`, undefined, "timeout");
    }
    const cause = e instanceof Error && isRecord(e.cause) ? e.cause : undefined;
    const code = cause && typeof cause["code"] === "string" ? ` (${cause["code"]})` : "";
    const msg = e instanceof Error ? e.message : String(e);
    throw new ProviderError(scrub(`network error: ${msg}${code}`), undefined, "transport");
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
    if (reader) reader.cancel().catch(() => undefined);
    controller.abort();
  }
}
