import { existsSync, fdatasyncSync as fdatasyncReal, readFileSync, writeSync as writeSyncReal } from "node:fs";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { scratchJobs, type ScratchJobs } from "../../test/helpers/jobs.js";
import type { ResolvedModel } from "../config.js";
import { TraceEventSchema } from "../proto/board.js";
import type { Delta, Envelope } from "../proto/events.js";
import { EventLog, type EventLogIo } from "../store/event-log.js";
import { INTERRUPTED_TEXT, SKIPPED_TEXT, SYSTEM_PROMPT } from "./context.js";
import { NATIVE_TOOLS, runLoop, type RunOptions, type RunResult, type ToolSet } from "./loop.js";

let root: string;
let fake: FakeModel;
let log: EventLog;
let abort: AbortController;
let deltas: Delta[];
let jobs: ScratchJobs;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(cond: () => boolean, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out waiting for a condition");
    await sleep(10);
  }
}

function openLog(io?: EventLogIo): EventLog {
  return EventLog.open(join(root, "log.jsonl"), 1, io ? { io } : {});
}

function appendUser(text: string): void {
  log.append({
    type: "user_message",
    from: { kind: "user" },
    delivery: "auto",
    hops: 0,
    content: [{ type: "text", text }],
  });
}

function model(): ResolvedModel {
  return { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
}

function options(): RunOptions {
  return {
    run: 1,
    log,
    model: model(),
    cwd: join(root, "work"),
    home: join(root, "home"),
    jobs: jobs.scope,
    signal: abort.signal,
    onDelta: (d) => deltas.push(d),
  };
}

function run(): Promise<RunResult> {
  return runLoop(options());
}

function events(): Envelope["event"][] {
  return log.envelopes().map((e) => e.event);
}

function ofType<T extends Envelope["event"]["type"]>(type: T): Extract<Envelope["event"], { type: T }>[] {
  return events().filter((e): e is Extract<Envelope["event"], { type: T }> => e.type === type);
}

function resultText(callId: string): { text: string; is_error: boolean; ms: number } {
  const r = ofType("tool_result").find((e) => e.call_id === callId);
  if (!r) throw new Error(`no tool_result for ${callId}`);
  const first = r.content[0];
  return { text: first?.type === "text" ? first.text : "", is_error: r.is_error, ms: r.ms };
}

function expectGapless(): void {
  const seqs = log.envelopes().map((e) => e.seq);
  expect(seqs).toEqual(seqs.map((_, i) => i + 1));
  expect(log.read(0).map((r) => r["seq"])).toEqual(seqs);
}

/** The messages of the nth request the fake model received. */
function sent(n: number): { role: string; content: string | null; tool_call_id?: string; tool_calls?: unknown }[] {
  return fake.requests[n]?.body.messages;
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "loop-"));
  await mkdir(join(root, "work"));
  await mkdir(join(root, "home"));
  fake = await startFakeModel();
  log = openLog();
  abort = new AbortController();
  deltas = [];
  jobs = scratchJobs(root);
});

afterEach(async () => {
  abort.abort();
  await jobs.engine.close("system", "the test is over");
  await fake.close();
  log.close();
  await rm(root, { recursive: true, force: true });
});

describe("runLoop", () => {
  it("finishes a text-only turn", async () => {
    appendUser("hi");
    fake.enqueue({ text: "hello there" });
    expect(await run()).toEqual({ reason: "done" });

    const [a] = ofType("assistant_message");
    expect(a?.run).toBe(1);
    expect(a?.model).toBe("fake/fake-model");
    expect(a?.stop).toBe("end_turn");
    expect(a?.content).toEqual([{ type: "text", text: "hello there" }]);
    expect(ofType("tool_result")).toEqual([]);
    expect(events().map((e) => e.type)).toEqual(["user_message", "assistant_message"]);

    expect(fake.requests).toHaveLength(1);
    const body = fake.requests[0]?.body;
    expect(body.model).toBe("fake-model");
    expect(body.tools.map((t: { function: { name: string } }) => t.function.name)).toEqual([
      "read",
      "write",
      "edit",
      "shell",
    ]);
    expect(sent(0)).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "hi" },
    ]);
    expectGapless();
  });

  it("runs a tool, then the model sees the result in its second request", async () => {
    appendUser("run it");
    fake.enqueue(
      { text: "running", toolCalls: [{ id: "c1", name: "shell", arguments: { command: "echo hello" } }] },
      { text: "all done" },
    );
    expect(await run()).toEqual({ reason: "done" });

    const text = resultText("c1").text;
    expect(text).toMatch(new RegExp(`^exit 0, \\d+\\.\\ds, cwd ${join(root, "work")}\nhello\n$`));
    expect(resultText("c1").is_error).toBe(false);
    // The command was a job of the engine, and the run's call was given its result.
    expect(jobs.events.map((e) => e.type)).toEqual(["job_spawned", "job_ended"]);
    expect(jobs.events[1]).toMatchObject({ exit_code: 0, delivered_to: ["tester"] });
    const r = ofType("tool_result")[0];
    expect(r?.cell).toBe(0);
    expect(ofType("assistant_message").map((a) => a.stop)).toEqual(["tool_use", "end_turn"]);

    const second = sent(1);
    expect(second.map((m) => m.role)).toEqual(["system", "user", "assistant", "tool"]);
    expect(second[2]?.tool_calls).toEqual([
      { id: "c1", type: "function", function: { name: "shell", arguments: '{"command":"echo hello"}' } },
    ]);
    expect(second[3]).toEqual({ role: "tool", tool_call_id: "c1", content: text });
    expectGapless();
  });

  it("runs two calls of one turn in order and appends results in call order", async () => {
    appendUser("two");
    fake.enqueue(
      {
        toolCalls: [
          { id: "slow", name: "shell", arguments: { command: "sleep 0.2; echo first" } },
          { id: "fast", name: "shell", arguments: { command: "echo second" } },
        ],
      },
      { text: "ok" },
    );
    expect(await run()).toEqual({ reason: "done" });
    expect(ofType("tool_result").map((r) => r.call_id)).toEqual(["slow", "fast"]);
    expect(resultText("slow").text).toContain("first");
    expect(resultText("fast").text).toContain("second");
    expect(
      sent(1)
        .filter((m) => m.role === "tool")
        .map((m) => m.tool_call_id),
    ).toEqual(["slow", "fast"]);
    expectGapless();
  });

  it("writes then reads a real file through the loop", async () => {
    appendUser("make a file");
    fake.enqueue(
      { toolCalls: [{ id: "w", name: "write", arguments: { path: "sub/f.txt", content: "line1\nline2\n" } }] },
      { toolCalls: [{ id: "r", name: "read", arguments: { path: "sub/f.txt" } }] },
      { text: "saw it" },
    );
    expect(await run()).toEqual({ reason: "done" });
    expect(await readFile(join(root, "work", "sub", "f.txt"), "utf8")).toBe("line1\nline2\n");
    expect(resultText("w")).toMatchObject({ text: "wrote 12 bytes", is_error: false });
    expect(resultText("r")).toMatchObject({ text: "line1\nline2\n", is_error: false });
    const last = sent(2);
    expect(last.at(-1)).toEqual({ role: "tool", tool_call_id: "r", content: "line1\nline2\n" });
    expectGapless();
  });

  it("reports invalid JSON arguments to the model and goes on", async () => {
    appendUser("bad args");
    const raw = '{"command": "echo';
    fake.enqueue({ toolCalls: [{ id: "b", name: "shell", arguments: raw }] }, { text: "sorry" });
    expect(await run()).toEqual({ reason: "done" });
    const r = resultText("b");
    expect(r.is_error).toBe(true);
    expect(r.text).toContain("not valid JSON");
    // replayed as it came, and the model saw the error
    expect(sent(1)[2]?.tool_calls).toEqual([{ id: "b", type: "function", function: { name: "shell", arguments: raw } }]);
    expect(sent(1)[3]?.content).toContain("not valid JSON");
    expect(ofType("assistant_message")).toHaveLength(2);
    expectGapless();
  });

  it("reports an unknown tool to the model and goes on", async () => {
    appendUser("x");
    fake.enqueue({ toolCalls: [{ id: "u", name: "teleport", arguments: {} }] }, { text: "ok" });
    expect(await run()).toEqual({ reason: "done" });
    const r = resultText("u");
    expect(r.is_error).toBe(true);
    expect(r.text).toContain("unknown tool");
    expect(sent(1)[3]?.content).toContain("teleport");
    expectGapless();
  });

  it("reports a failing tool to the model and goes on", async () => {
    appendUser("edit");
    fake.enqueue(
      { toolCalls: [{ id: "w", name: "write", arguments: { path: "a.txt", content: "abc" } }] },
      { toolCalls: [{ id: "e", name: "edit", arguments: { path: "a.txt", oldString: "zzz", newString: "y" } }] },
      { text: "I see" },
    );
    expect(await run()).toEqual({ reason: "done" });
    const r = resultText("e");
    expect(r.is_error).toBe(true);
    expect(r.text).toMatch(/^ENOMATCH: /);
    expect(sent(2).at(-1)?.content).toMatch(/^ENOMATCH: /);
    expect(await readFile(join(root, "work", "a.txt"), "utf8")).toBe("abc");
    expectGapless();
  });

  it("settles with reason error on an HTTP 500 and appends nothing", async () => {
    appendUser("x");
    fake.enqueue({ status: 500 });
    const result = await run();
    expect(result.reason).toBe("error");
    expect(result.error).toContain("500");
    expect(events().map((e) => e.type)).toEqual(["user_message"]);
    expectGapless();
  });

  it("settles with reason error on a second-call failure after tools ran", async () => {
    appendUser("x");
    fake.enqueue({ toolCalls: [{ id: "a", name: "shell", arguments: { command: "true" } }] }, { status: 500 });
    const result = await run();
    expect(result.reason).toBe("error");
    expect(ofType("tool_result")).toHaveLength(1);
    expectGapless();
  });

  it("is interrupted by an abort during a model call and appends no assistant_message", async () => {
    appendUser("x");
    const hold = new Promise<void>(() => undefined);
    fake.enqueue({ text: "never finished", hold });
    const running = run();
    await fake.waitForRequests(1); // the model call is under way: that is all the abort needs
    abort.abort();
    expect(await running).toEqual({ reason: "interrupted" });
    expect(events().map((e) => e.type)).toEqual(["user_message"]);
    expectGapless();
  });

  it("returns interrupted at once when already aborted", async () => {
    appendUser("x");
    abort.abort();
    expect(await run()).toEqual({ reason: "interrupted" });
    expect(fake.requests).toHaveLength(0);
  });

  it("aborts a running shell: first call interrupted, later call skipped and not run, process gone", async () => {
    appendUser("long");
    const pidFile = join(root, "pid");
    const marker = join(root, "second-ran");
    fake.enqueue({
      toolCalls: [
        { id: "one", name: "shell", arguments: { command: `echo $$ > ${pidFile} && exec sleep 300` } },
        { id: "two", name: "shell", arguments: { command: `touch ${marker}` } },
      ],
    });
    const running = run();
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== ""); // the command runs
    const pid = Number((await readFile(pidFile, "utf8")).trim());
    expect(pid).toBeGreaterThan(1);
    abort.abort();
    expect(await running).toEqual({ reason: "interrupted" });

    expect(resultText("one")).toMatchObject({ text: INTERRUPTED_TEXT, is_error: true });
    expect(resultText("two")).toEqual({ text: SKIPPED_TEXT, is_error: true, ms: 0 });
    expect(ofType("tool_result").map((r) => r.call_id)).toEqual(["one", "two"]);
    expect(existsSync(marker)).toBe(false);
    // The run settles when its command's tree is gone: there is nothing to wait for here.
    expect(existsSync(`/proc/${pid}`)).toBe(false);
    expect(jobs.events.find((e) => e.type === "job_stop")).toMatchObject({ by: "tester", reason: "its run was stopped" });
    expect(jobs.events.find((e) => e.type === "job_ended")).toMatchObject({ ended: "stopped", delivered_to: [] });
    expect(ofType("assistant_message")).toHaveLength(1);
    expectGapless();
  });

  it("records usage on the assistant message", async () => {
    appendUser("x");
    fake.enqueue({ text: "hi", usage: { prompt_tokens: 120, completion_tokens: 7, cached_tokens: 20 } });
    await run();
    const a = ofType("assistant_message")[0];
    expect(a?.usage).toMatchObject({ input: 100, cache_read: 20, output: 7 });
  });

  it("gives text and thinking deltas to onDelta", async () => {
    appendUser("x");
    fake.enqueue({ reasoning: "pondering", text: "the answer" });
    await run();
    expect(deltas.filter((d) => d.kind === "text").map((d) => d.kind === "text" && d.delta).join("")).toBe(
      "the answer",
    );
    expect(deltas.filter((d) => d.kind === "thinking").map((d) => d.kind === "thinking" && d.delta).join("")).toBe(
      "pondering",
    );
    // thinking is kept in the log but not sent back
    expect(ofType("assistant_message")[0]?.content[0]).toEqual({ type: "thinking", text: "pondering" });
  });

  it("does not let a throwing onDelta break the run", async () => {
    appendUser("x");
    fake.enqueue({ text: "fine" });
    const result = await runLoop({
      ...options(),
      onDelta: () => {
        throw new Error("subscriber bug");
      },
    });
    expect(result).toEqual({ reason: "done" });
  });

  it("returns reason error, without rejecting, when log.append throws", async () => {
    log.close();
    let writes = 0;
    log = openLog({
      writeSync: (fd, data, offset, length) => {
        writes += 1;
        if (writes >= 2) throw new Error("ENOSPC: no space left on device");
        return writeSyncReal(fd, data, offset, length);
      },
      fdatasyncSync: (fd) => fdatasyncReal(fd),
    });
    appendUser("x"); // write 1
    fake.enqueue({ text: "cannot be saved" });
    const result = await run();
    expect(result.reason).toBe("error");
    expect(result.error).toContain("ENOSPC");
    expect(events().map((e) => e.type)).toEqual(["user_message"]);
    expectGapless();
  });

  it("stays gapless through a long mixed run", async () => {
    appendUser("many");
    fake.enqueue(
      { toolCalls: [{ id: "a", name: "write", arguments: { path: "f", content: "1" } }, { id: "b", name: "nope", arguments: {} }] },
      { toolCalls: [{ id: "c", name: "read", arguments: { path: "f" } }] },
      { text: "end" },
    );
    expect(await run()).toEqual({ reason: "done" });
    expect(events().map((e) => e.type)).toEqual([
      "user_message",
      "assistant_message",
      "tool_result",
      "tool_result",
      "assistant_message",
      "tool_result",
      "assistant_message",
    ]);
    expectGapless();
  });

  it("T-G3h. a tool call's time is on the monotonic clock: with the wall clock moved an hour back during the call, its tool_result records the time the call took, at zero or above, and is a valid trace event", async () => {
    appendUser("call it");
    fake.enqueue({ toolCalls: [{ id: "t", name: "shell", arguments: { command: "true" } }] }, { text: "done" });
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    // The call: it has begun, the wall clock jumps an hour back, and it takes 50 ms more on the
    // monotonic clock.
    const tools: ToolSet = {
      schemas: NATIVE_TOOLS.schemas,
      run: async () => {
        const end = performance.now() + 50;
        moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
        while (performance.now() < end) await sleep(5);
        return { text: "the tool's own text", isError: false };
      },
    };
    try {
      expect(await runLoop({ ...options(), tools })).toEqual({ reason: "done" });
    } finally {
      moved?.mockRestore();
    }
    expect(moved).toBeDefined();
    const [r] = ofType("tool_result");
    expect(r).toMatchObject({ call_id: "t", content: [{ type: "text", text: "the tool's own text" }], is_error: false });
    // Each is told, should either fail: the time it took (so at zero or above), and that a board's
    // trace keeps it (a member's trace skips an event its schema refuses, and the call is then given
    // to the model as interrupted).
    expect.soft(r!.ms).toBeGreaterThanOrEqual(50);
    expect.soft(TraceEventSchema.safeParse(r).success).toBe(true);
  });
});
