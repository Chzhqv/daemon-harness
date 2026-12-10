/**
 * The `js` tool ("code mode"): the model writes one short script that calls its other tools with
 * `await tools.<name>({...})` and plain JavaScript in between: loops, filters, string handling. Ten
 * reads and a summary then cost one model call instead of ten.
 *
 * Each call runs in a fresh QuickJS runtime (quickjs-emscripten, compiled to WebAssembly). The script
 * has no Node, no `require`, no `fetch`, no file or network access of its own: only the tools it is
 * handed, which are the member's own tools, `console.log` and `sleep`. Memory, stack and time are
 * limited, and stopping the run stops the script and every tool call it started.
 *
 * A message reaches the model only when the script ends, so an awaited `sleep` does not outlast one:
 * once a message is waiting for the member, the sleep ends with an error that says so. A tool call
 * the script waits for, such as a command, is not cut.
 */
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { ToolSchema } from "../provider.js";
import type { ToolOutcome } from "./registry.js";
import type { ShellContext } from "./shell.js";

/** What an awaited `sleep` throws once a message is waiting for the member. */
export const SLEEP_WOKEN = "a message is waiting for you: end this script to read it";

/** Whether a message is waiting for the member whose script runs, and a way to hear when one may have come. */
export interface JsUnread {
  waiting(): boolean;
  /** Calls `listener` each time something may have arrived; returns what stops it. */
  onChange(listener: () => void): () => void;
}

export const JS_DEFAULT_TIMEOUT_MS = 60_000;
export const JS_MAX_TIMEOUT_MS = 600_000;
const MEMORY_LIMIT_BYTES = 64 * 1024 * 1024;
const STACK_LIMIT_BYTES = 1024 * 1024;
/** The whole result is cut to this many characters, like the other tools' output. */
const RESULT_MAX_CHARS = 40_000;

export interface JsCall {
  name: string;
  ok: boolean;
  ms: number;
}

export interface JsOptions {
  code: string;
  /** The names of the tools the script may call. */
  tools: readonly string[];
  /** Runs one tool call. Never rejects. */
  call: (name: string, args: unknown, signal: AbortSignal) => Promise<ToolOutcome>;
  signal: AbortSignal;
  timeoutMs?: number;
  /** The member's messages, for `sleep`: without them a sleep runs to its end. */
  unread?: JsUnread;
  /**
   * The folder the worker loads quickjs-emscripten from, whose node_modules hold it: the daemon's
   * pinned copy. Unset: from this module's own place, where it is installed.
   */
  quickjs?: string;
}

/**
 * Runs in a worker thread, so a script that loops forever blocks only its own thread, never the
 * daemon. Tool calls go to the main thread as messages and come back as results. Plain JavaScript,
 * evaluated as a string; `from` is where it loads quickjs-emscripten from: the daemon's pinned copy,
 * or this project.
 */
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { createRequire } = require("node:module");
const { getQuickJS } = createRequire(workerData.from)("quickjs-emscripten");
const { code, tools, deadline, memory, stack } = workerData;
// The deadline is on the monotonic clock every thread of the process reads alike (process.hrtime).
// It is moved once onto this thread's own performance.now(), which no change of the wall clock moves.
const localDeadline = deadline - (Number(process.hrtime.bigint()) / 1e6 - performance.now());
const waiting = new Map();
let nextId = 1;
parentPort.on("message", (m) => {
  const done = waiting.get(m.id);
  if (done) { waiting.delete(m.id); done(m); }
});
const show = (v) => {
  if (typeof v === "string") return v;
  try { const s = JSON.stringify(v, null, 2); return s === undefined ? String(v) : s; } catch { return String(v); }
};
const errorText = (d) => {
  if (d && typeof d === "object" && "message" in d) {
    if (d.message === "interrupted") return "TIMEOUT";
    const line = typeof d.lineNumber === "number" ? " (line " + d.lineNumber + ")" : "";
    return (typeof d.name === "string" ? d.name : "Error") + ": " + String(d.message) + line;
  }
  return show(d);
};
(async () => {
  const logs = [];
  try {
    const qjs = await getQuickJS();
    const rt = qjs.newRuntime();
    rt.setMemoryLimit(memory);
    rt.setMaxStackSize(stack);
    rt.setInterruptHandler(() => performance.now() > localDeadline);
    const vm = rt.newContext();
    const set = (target, name, handle) => { vm.setProp(target, name, handle); handle.dispose(); };
    const con = vm.newObject();
    set(con, "log", vm.newFunction("log", (...a) => { logs.push(a.map((h) => show(vm.dump(h))).join(" ")); }));
    set(vm.global, "console", con);
    const toolsObj = vm.newObject();
    for (const name of tools) {
      set(toolsObj, name, vm.newFunction(name, (argsHandle) => {
        const args = argsHandle === undefined ? {} : vm.dump(argsHandle);
        const deferred = vm.newPromise();
        const id = nextId++;
        waiting.set(id, (m) => {
          if (!deferred.alive) return;
          if (m.isError) { const e = vm.newError(m.text); deferred.reject(e); e.dispose(); }
          else { const s = vm.newString(m.text); deferred.resolve(s); s.dispose(); }
          rt.executePendingJobs();
        });
        parentPort.postMessage({ type: "call", id, name, args: args === undefined ? {} : args });
        return deferred.handle;
      }));
    }
    set(vm.global, "tools", toolsObj);
    // An awaited pause, timed by the main thread, which ends it early once a message is waiting.
    set(vm.global, "sleep", vm.newFunction("sleep", (msHandle) => {
      const ms = msHandle === undefined ? 0 : Number(vm.dump(msHandle));
      const deferred = vm.newPromise();
      const id = nextId++;
      waiting.set(id, (m) => {
        if (!deferred.alive) return;
        if (m.isError) { const e = vm.newError(m.text); deferred.reject(e); e.dispose(); }
        else deferred.resolve(vm.undefined);
        rt.executePendingJobs();
      });
      parentPort.postMessage({ type: "sleep", id, ms });
      return deferred.handle;
    }));
    const evaluated = vm.evalCode("(async () => {" + code + "\n})()", "script.js");
    if (evaluated.error) {
      const error = errorText(vm.dump(evaluated.error));
      evaluated.error.dispose();
      parentPort.postMessage({ type: "done", ok: false, error, logs });
      return;
    }
    const settled = vm.resolvePromise(evaluated.value);
    evaluated.value.dispose();
    rt.executePendingJobs();
    const r = await settled;
    if (r.error) {
      const error = errorText(vm.dump(r.error));
      r.error.dispose();
      parentPort.postMessage({ type: "done", ok: false, error, logs });
    } else {
      const value = vm.dump(r.value);
      r.value.dispose();
      parentPort.postMessage({ type: "done", ok: true, value, logs });
    }
  } catch (err) {
    parentPort.postMessage({ type: "done", ok: false, error: "ENGINE: " + (err && err.message ? err.message : String(err)), logs });
  }
})();
`;

type WorkerMessage =
  | { type: "call"; id: number; name: string; args: unknown }
  | { type: "sleep"; id: number; ms: number }
  | { type: "done"; ok: boolean; value?: unknown; error?: string; logs: string[] };

function show(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    return JSON.stringify(value, null, 2) ?? String(value);
  } catch {
    return String(value);
  }
}

function render(o: { ok: boolean; value?: unknown; error?: string; logs: string[]; calls: JsCall[] }): string {
  const parts: string[] = [];
  parts.push(o.ok ? `return: ${o.value === undefined ? "(nothing)" : show(o.value)}` : `error: ${o.error}`);
  if (o.logs.length > 0) parts.push(`console:\n${o.logs.join("\n")}`);
  if (o.calls.length > 0) {
    parts.push(`tool calls (${o.calls.length}): ${o.calls.map((c) => `${c.name} ${c.ok ? "ok" : "error"} ${c.ms}ms`).join("; ")}`);
  }
  const text = parts.join("\n\n");
  return text.length <= RESULT_MAX_CHARS ? text : `${text.slice(0, RESULT_MAX_CHARS)}\n[... cut: ${text.length - RESULT_MAX_CHARS} more characters]`;
}

/** Runs one script in a worker thread. Never rejects: a throw, a timeout or a stop is an error result. */
export function runJs(o: JsOptions): Promise<ToolOutcome> {
  const timeoutMs = Math.min(Math.max(1, o.timeoutMs ?? JS_DEFAULT_TIMEOUT_MS), JS_MAX_TIMEOUT_MS);
  const logs: string[] = [];
  const calls: JsCall[] = [];
  if (o.signal.aborted) return Promise.resolve({ text: render({ ok: false, error: "the run was stopped", logs, calls }), isError: true });
  const timeLimit = `the script ran past its ${timeoutMs / 1000} s time limit`;

  return new Promise((resolve) => {
    // Stops the tool calls the script started, whatever ends it.
    const stop = new AbortController();
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: {
        // A folder is named by a path that ends in a separator.
        from: o.quickjs !== undefined ? join(o.quickjs, sep) : fileURLToPath(import.meta.url),
        code: o.code,
        tools: [...o.tools],
        // On the monotonic clock both threads read alike (process.hrtime, in ms), so the worker's
        // interrupt keeps this deadline to the moment, and the backstop below keeps its margin.
        deadline: Number(process.hrtime.bigint()) / 1e6 + timeoutMs,
        memory: MEMORY_LIMIT_BYTES,
        stack: STACK_LIMIT_BYTES,
      },
    });
    let finished = false;
    /** What ends each sleep in progress early, by its id. */
    const sleeps = new Map<number, () => void>();
    const finish = (ok: boolean, value: unknown, error: string | undefined, workerLogs: string[] = []): void => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      for (const end of sleeps.values()) end();
      sleeps.clear();
      o.signal.removeEventListener("abort", onRunAbort);
      stop.abort();
      void worker.terminate();
      logs.push(...workerLogs);
      const out = ok ? render({ ok, value, logs, calls }) : render({ ok, ...(error !== undefined ? { error } : {}), logs, calls });
      resolve({ text: out, isError: !ok });
    };
    // A little after the worker's own deadline: the worker's interrupt usually answers first.
    const timer = setTimeout(() => finish(false, undefined, timeLimit), timeoutMs + 250);
    const onRunAbort = (): void => finish(false, undefined, "the run was stopped");
    o.signal.addEventListener("abort", onRunAbort, { once: true });

    worker.on("message", (m: WorkerMessage) => {
      if (m.type === "done") {
        const error = m.error === "TIMEOUT" ? timeLimit : m.error;
        finish(m.ok, m.value, error, m.logs);
        return;
      }
      if (m.type === "sleep") {
        sleep(m.id, m.ms);
        return;
      }
      // Its time is on the monotonic clock, in whole ms.
      const started = performance.now();
      void o.call(m.name, m.args, stop.signal).then((out) => {
        calls.push({ name: m.name, ok: !out.isError, ms: Math.round(performance.now() - started) });
        if (!finished) worker.postMessage({ type: "result", id: m.id, text: out.text, isError: out.isError });
      });
    });
    /** One `sleep` of the script: its timer, or at once the error that a message is waiting. A sleep past the time limit ends with the script. */
    const sleep = (id: number, ms: number): void => {
      let answered = false;
      const answer = (isError: boolean, text: string): void => {
        if (answered) return;
        answered = true;
        sleeps.get(id)?.();
        sleeps.delete(id);
        if (!finished) worker.postMessage({ type: "result", id, text, isError });
      };
      if (o.unread?.waiting() === true) {
        answer(true, SLEEP_WOKEN);
        return;
      }
      const t = setTimeout(() => answer(false, ""), Number.isFinite(ms) && ms > 0 ? Math.min(ms, 2 ** 31 - 1) : 0);
      const stopHearing = o.unread?.onChange(() => {
        if (o.unread?.waiting() === true) answer(true, SLEEP_WOKEN);
      });
      sleeps.set(id, () => {
        clearTimeout(t);
        stopHearing?.();
      });
    };
    worker.on("error", (err: unknown) => finish(false, undefined, `the script engine failed: ${err instanceof Error ? err.message : String(err)}`));
    worker.on("exit", () => finish(false, undefined, "the script engine exited without an answer"));
  });
}

/** `tools.name({...})` for each schema, for the tool description. */
function signature(s: ToolSchema): string {
  const props = (s.parameters["properties"] ?? {}) as Record<string, unknown>;
  const required = new Set((s.parameters["required"] ?? []) as string[]);
  const args = Object.keys(props).map((k) => (required.has(k) ? k : `${k}?`));
  return `tools.${s.name}({${args.join(", ")}})`;
}

export function jsSchema(inner: readonly ToolSchema[]): ToolSchema {
  return {
    name: "js",
    description: [
      "Run a short JavaScript script (async; use await) that calls your other tools and processes their results, to do several steps in one call: read many files, filter output, loop over items, then return a summary.",
      "Each tool returns its text result as a string, or throws an Error with the error text (use try/catch). `return` a value to get it back; console.log works too.",
      'The strings are exactly what the tool would show you: tools.shell returns "exit 0, 0.1s, cwd <folder>\\n<output>", so drop the first line before splitting the output into lines.',
      "A failed call throws, and for tools.shell that is every exit but 0: `grep` that finds nothing exits 1. Catch it, or end such a command with `|| true`.",
      "The script has no require, fetch, process or file access of its own: only these tools.",
      "`await sleep(ms)` pauses it. Once a message is waiting for you (a post that wakes you, or a job's end), a sleep throws instead: end the script, and the message comes next.",
      ...inner.map((s) => `- ${signature(s)}`),
      'Example: const ls = await tools.shell({command: "ls src"}); const files = ls.split("\\n").slice(1).filter(f => f.endsWith(".ts")); const out = []; for (const f of files) out.push(f + ": " + (await tools.read({path: "src/" + f, limit: 1}))); return out;',
    ].join("\n"),
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "The body of an async function: statements, with await and return." },
        timeout: { type: "integer", description: `A time limit in ms: the script is stopped when it has run this long. Default ${JS_DEFAULT_TIMEOUT_MS}, at most ${JS_MAX_TIMEOUT_MS}.` },
      },
      required: ["code"],
      additionalProperties: false,
    },
  };
}

/** Parses the js tool's arguments (`code`, and `timeout` in ms); null when they are not usable. */
export function jsArgs(args: unknown): { code: string; timeoutMs?: number } | null {
  if (typeof args !== "object" || args === null) return null;
  const a = args as Record<string, unknown>;
  if (typeof a["code"] !== "string") return null;
  const out: { code: string; timeoutMs?: number } = { code: a["code"] };
  if (typeof a["timeout"] === "number" && Number.isFinite(a["timeout"])) out.timeoutMs = a["timeout"];
  return out;
}

/** Inner calls get a context whose signal stops with the script: a command the script still waits for is stopped with it. */
export function innerContext(ctx: ShellContext, signal: AbortSignal): ShellContext {
  return { ...ctx, signal, stoppedWhy: "the script that ran it was stopped" };
}
