/**
 * One run of a thread (SPEC section 9). The event log is the only memory: each model call is built
 * from it. The loop holds no reference to any client or connection; the caller appends the run's
 * start and its settling.
 */
import type { ResolvedModel } from "../config.js";
import type { Delta, Envelope, Event, SettleReason, Usage } from "../proto/events.js";
import { buildMessages, COMPACT_REQUEST, INTERRUPTED_TEXT, SKIPPED_TEXT, SYSTEM_PROMPT } from "./context.js";
import {
  ProviderAborted,
  ProviderError,
  streamChat,
  type ChatMessage,
  type ToolCallRequest,
  type ToolSchema,
} from "./provider.js";
import { runTool, TOOL_SCHEMAS, type ToolOutcome } from "./tools/registry.js";
import type { JobScope } from "../jobs/jobs.js";
import type { ShellContext } from "./tools/shell.js";

/** What the loop needs of a log: a thread's EventLog, or a board member's trace. */
export interface RunLog {
  append(event: Extract<Event, { type: "assistant_message" | "tool_result" }>): unknown;
  /** The conversation so far, oldest first. */
  envelopes(): readonly Pick<Envelope, "event">[];
  /** Records that the run moved to its fallback model. Optional: a thread log has nowhere to put it. */
  modelSwitched?(event: ModelSwitch): void;
  /**
   * Records a compaction: from now on `envelopes()` returns the summary in place of everything before
   * it. Optional: a log without it is never compacted.
   */
  compact?(event: Compaction): void;
}

export interface Compaction {
  run: number;
  summary: string;
  model: string;
  usage: Usage;
  /** The estimated tokens of the history that was compacted. */
  tokens_before: number;
}

/** A model's window when its provider names no `context` cap. */
export const DEFAULT_CONTEXT_TOKENS = 128_000;
/** The history is compacted when its estimate passes this share of the window. */
export const COMPACT_AT = 0.7;

/** A rough token count: about four characters per token, which is enough to decide when to compact. */
export function estimateTokens(messages: readonly ChatMessage[]): number {
  return Math.ceil(JSON.stringify(messages).length / 4);
}

export interface ModelSwitch {
  run: number;
  from: string;
  to: string;
  error: string;
}

/** Pauses before each retry of a call that may pass (rate limit, 5xx, network, timeout, cut stream). */
export const RETRY_DELAYS_MS: readonly number[] = [1000, 4000];

/** The tools a run offers the model, and how a call is run. Default: the four native tools. */
export interface ToolSet {
  schemas: ToolSchema[];
  run(ctx: ShellContext, name: string, args: unknown): Promise<ToolOutcome>;
}

export const NATIVE_TOOLS: ToolSet = { schemas: TOOL_SCHEMAS, run: runTool };

export interface RunOptions {
  run: number;
  log: RunLog;
  tools?: ToolSet;
  systemPrompt?: string;
  model: ResolvedModel;
  cwd: string;
  home: string;
  /** The job engine and whose jobs the run's commands are. */
  jobs: JobScope;
  /** Extra environment for the run's shell commands. */
  env?: Readonly<Record<string, string>>;
  /** The whole environment `env` is added to, in place of the daemon's own (a board member's: without what it must not inherit). */
  baseEnv?: Readonly<Record<string, string>>;
  signal: AbortSignal;
  /** Text and thinking deltas, for subscribers; never awaited. */
  onDelta: (delta: Delta) => void;
  /**
   * Hands the model posts that arrived during the run, by recording them in the log; returns true
   * when something was delivered. Called after each round of tool calls and before the run would end.
   */
  inbox?: () => boolean;
  /** For tests: the pauses between retries. Default RETRY_DELAYS_MS. */
  retryDelaysMs?: readonly number[];
}

export interface RunResult {
  reason: SettleReason;
  error?: string;
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function appendResult(log: RunLog, callId: string, text: string, isError: boolean, ms: number): void {
  log.append({
    type: "tool_result",
    call_id: callId,
    cell: 0,
    content: [{ type: "text", text }],
    is_error: isError,
    ms,
  });
}

/** Runs the model and its tool calls until it answers, fails or is stopped. Never rejects. */
export async function runLoop(options: RunOptions): Promise<RunResult> {
  try {
    return await step(options);
  } catch (err) {
    if (err instanceof ProviderAborted) return { reason: "interrupted" };
    return { reason: "error", error: message(err) };
  }
}

/** Resolves after `ms`, or rejects with ProviderAborted when the run is stopped first. */
function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new ProviderAborted());
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new ProviderAborted());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

async function step(o: RunOptions): Promise<RunResult> {
  const { log, signal } = o;
  const tools = o.tools ?? NATIVE_TOOLS;
  const ctx: ShellContext = {
    cwd: o.cwd,
    home: o.home,
    signal,
    jobs: o.jobs,
    ...(o.env !== undefined ? { env: o.env } : {}),
    ...(o.baseEnv !== undefined ? { baseEnv: o.baseEnv } : {}),
  };
  const delays = o.retryDelaysMs ?? RETRY_DELAYS_MS;
  /** The model in use: the member's, until a failure moves the rest of the run to its fallback. */
  let model = o.model;

  const call = (messages: ChatMessage[]): ReturnType<typeof streamChat> =>
    streamChat({
      provider: model.provider,
      upstream: model.upstream,
      messages,
      tools: tools.schemas,
      signal,
      ...(model.effort !== undefined ? { effort: model.effort } : {}),
      ...(model.provider.maxOutput !== undefined ? { maxOutput: model.provider.maxOutput } : {}),
      onDelta: (delta) => {
        try {
          o.onDelta(delta);
        } catch {
          // a subscriber's failure is not the run's
        }
      },
    });

  for (;;) {
    if (signal.aborted) return { reason: "interrupted" };

    let messages = buildMessages(log.envelopes(), o.systemPrompt ?? SYSTEM_PROMPT);
    const window = model.provider.context ?? DEFAULT_CONTEXT_TOKENS;
    const tokens = estimateTokens(messages);
    if (log.compact !== undefined && tokens > window * COMPACT_AT) {
      if (await compact(log, messages, tokens)) messages = buildMessages(log.envelopes(), o.systemPrompt ?? SYSTEM_PROMPT);
    }

    let result;
    let attempt = 0;
    for (;;) {
      try {
        result = await call(messages);
        break;
      } catch (err) {
        if (err instanceof ProviderAborted) return { reason: "interrupted" };
        if (!(err instanceof ProviderError)) throw err;
        if (err.retryable && attempt < delays.length) {
          await pause(delays[attempt]!, signal);
          attempt += 1;
          continue;
        }
        const fallback = model.fallback;
        if (err.fallbackable && fallback !== undefined && model === o.model) {
          log.modelSwitched?.({ run: o.run, from: model.id, to: fallback.id, error: err.message });
          model = fallback;
          attempt = 0;
          continue;
        }
        return { reason: "error", error: err.message };
      }
    }

    log.append({
      type: "assistant_message",
      run: o.run,
      model: model.id,
      content: result.content,
      usage: result.usage,
      stop: result.stop,
    });
    if (result.toolCalls.length === 0) {
      // A message that came in while the model was answering continues the same run.
      if (!signal.aborted && o.inbox?.() === true) continue;
      return { reason: "done" };
    }

    if (await runCalls(ctx, log, tools, result.toolCalls)) return { reason: "interrupted" };
    if (!signal.aborted) o.inbox?.();
  }

  /**
   * Asks the model to summarise its history and records the summary. Returns false when no summary
   * came back (the run then goes on uncompacted and tries again at its next call). Throws
   * ProviderAborted when the run is stopped.
   */
  async function compact(target: RunLog, messages: ChatMessage[], tokens: number): Promise<boolean> {
    let reply;
    try {
      reply = await call([...messages, { role: "user", content: COMPACT_REQUEST }]);
    } catch (err) {
      if (err instanceof ProviderAborted) throw err;
      return false;
    }
    let summary = "";
    for (const part of reply.content) if (part.type === "text") summary += part.text;
    if (summary.trim() === "") return false;
    target.compact?.({ run: o.run, summary: summary.trim(), model: model.id, usage: reply.usage, tokens_before: tokens });
    return true;
  }
}

/** Runs the calls one at a time and answers each exactly once. Returns true when the run was aborted. */
async function runCalls(
  ctx: ShellContext,
  log: RunLog,
  tools: ToolSet,
  calls: readonly ToolCallRequest[],
): Promise<boolean> {
  let aborted = false;
  for (const call of calls) {
    if (aborted || ctx.signal.aborted) {
      aborted = true;
      appendResult(log, call.id, SKIPPED_TEXT, true, 0);
      continue;
    }
    if (call.argsError !== null) {
      appendResult(log, call.id, `EARGS: ${call.argsError}`, true, 0);
      continue;
    }
    // Its time is on the monotonic clock, in whole ms as the trace stores it: a change of the wall
    // clock during the call neither makes it wrong nor puts it below zero.
    const started = performance.now();
    const outcome = await tools.run(ctx, call.name, call.args);
    const ms = Math.round(performance.now() - started);
    if (ctx.signal.aborted) {
      aborted = true;
      appendResult(log, call.id, INTERRUPTED_TEXT, true, ms);
      continue;
    }
    appendResult(log, call.id, outcome.text, outcome.isError, ms);
  }
  return aborted;
}
