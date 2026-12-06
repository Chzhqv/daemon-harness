import { existsSync, fdatasyncSync, readFileSync, writeSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { eventsFile, statePaths, type StatePaths } from "../paths.js";
import { EventLog, type EventLogIo } from "../store/event-log.js";
import { createThreadDir, type ThreadMeta } from "../store/thread-dir.js";
import { deriveState } from "./derive.js";
import { recoverThread } from "./recovery.js";
import { ThreadRuntime, type DeltaEvent } from "./thread.js";

let root: string;
let paths: StatePaths;
let fake: FakeModel;
let meta: ThreadMeta;
let log: EventLog;
let messages: string[];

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

function model(): ResolvedModel {
  return { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
}

function runtime(io?: EventLogIo): ThreadRuntime {
  log = EventLog.open(eventsFile(paths, meta.id), meta.id, io ? { io } : {});
  return new ThreadRuntime({ meta, log, paths, logMessage: (m) => messages.push(m) });
}

function types(): string[] {
  return log.envelopes().map((e) => e.event.type);
}

function statuses(): string[] {
  return log.envelopes().flatMap((e) => (e.event.type === "status" ? [e.event.status.state] : []));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "thread-test-"));
  paths = statePaths(join(root, "home"));
  const work = join(root, "work");
  await mkdir(work, { recursive: true });
  meta = createThreadDir(paths, { cwd: work, project_root: work, model: "fake/fake-model", created_ms: 1234 });
  fake = await startFakeModel();
  messages = [];
});

afterEach(async () => {
  try {
    log.close();
  } catch {
    // ignore
  }
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("ThreadRuntime", () => {
  it("runs through the fake model to done, with no delta listener", async () => {
    const rt = runtime();
    fake.enqueue({ text: "hello there", usage: { prompt_tokens: 40, completion_tokens: 9, cached_tokens: 10 } });
    expect(rt.status).toEqual({ state: "idle" });
    rt.start("hi", model());
    await until(() => rt.status.state === "idle");

    expect(types()).toEqual(["status", "user_message", "run_started", "assistant_message", "run_settled", "status"]);
    const settled = log.envelopes().find((e) => e.event.type === "run_settled")?.event;
    expect(settled).toEqual({ type: "run_settled", run: 1, reason: "done" });
    expect(rt.busy).toBe(false);
    expect(rt.info).toMatchObject({
      id: meta.id,
      parent: null,
      title: null,
      effort: null,
      archived: false,
      cwd: meta.cwd,
      project_root: meta.project_root,
      model: "fake/fake-model",
      created_ms: 1234,
      head_seq: 6,
      usage: { input: 30, cache_read: 10, output: 9 },
      context: 40,
      fresh: 30,
    });
    expect(rt.info.updated_ms).toBe(log.envelopes().at(-1)?.at_ms);
  });

  it("info uses created_ms as updated_ms for an empty log", () => {
    const rt = runtime();
    expect(rt.info.updated_ms).toBe(1234);
    expect(rt.info.head_seq).toBe(0);
  });

  it("start returns before the run ends and appends status, user_message, run_started in order", async () => {
    const rt = runtime();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    fake.enqueue({ text: "slow", hold });
    rt.start("hi", model());

    expect(types()).toEqual(["status", "user_message", "run_started"]);
    expect(log.envelopes()[0]?.event).toMatchObject({ type: "status", status: { state: "running", run: 1 } });
    expect(log.envelopes()[1]?.event).toMatchObject({
      type: "user_message",
      from: { kind: "user" },
      delivery: "auto",
      hops: 0,
      content: [{ type: "text", text: "hi" }],
    });
    expect(log.envelopes()[2]?.event).toEqual({ type: "run_started", run: 1, cause: { kind: "user" } });
    expect(rt.busy).toBe(true);
    expect(rt.snapshot().status).toMatchObject({ state: "running" });

    await fake.waitForRequests(1);
    expect(types()).toEqual(["status", "user_message", "run_started"]);
    release();
    await until(() => rt.status.state === "idle");
    expect(types().slice(-2)).toEqual(["run_settled", "status"]);
  });

  it("start while busy throws", async () => {
    const rt = runtime();
    let release!: () => void;
    fake.enqueue({
      text: "x",
      hold: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    rt.start("one", model());
    expect(() => rt.start("two", model())).toThrow();
    expect(log.head).toBe(3);
    release();
    await until(() => rt.status.state === "idle");
  });

  it("settles error then idle on a provider error", async () => {
    const rt = runtime();
    fake.enqueue({ status: 500 });
    rt.start("hi", model());
    await until(() => rt.status.state === "idle");
    const settled = log.envelopes().find((e) => e.event.type === "run_settled")?.event;
    expect(settled).toMatchObject({ type: "run_settled", run: 1, reason: "error" });
    expect(settled?.type === "run_settled" && typeof settled.error === "string" && settled.error.length > 0).toBe(true);
    expect(types().slice(-2)).toEqual(["run_settled", "status"]);
    expect(types()).not.toContain("assistant_message");
  });

  it("interrupt during a tool settles interrupted, then status interrupted, and the shell is gone", async () => {
    const rt = runtime();
    const pidFile = join(root, "pid");
    fake.enqueue({
      toolCalls: [{ id: "slow", name: "shell", arguments: { command: `echo $$ > ${pidFile} && exec sleep 300` } }],
    });
    rt.start("run it", model());
    await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
    await sleep(100);
    const pid = Number(readFileSync(pidFile, "utf8").trim());

    await rt.interrupt();
    expect(rt.status).toEqual({ state: "interrupted" });
    expect(rt.busy).toBe(false);
    expect(types().slice(-3)).toEqual(["tool_result", "run_settled", "status"]);
    expect(log.envelopes().find((e) => e.event.type === "run_settled")?.event).toEqual({
      type: "run_settled",
      run: 1,
      reason: "interrupted",
    });
    await until(() => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    });
    expect(deriveState(log.envelopes()).unansweredCalls).toEqual([]);
    expect(recoverThread(log).appended).toBe(0);
  });

  it("interrupt with no run resolves at once", async () => {
    const rt = runtime();
    await rt.interrupt();
    expect(log.head).toBe(0);
  });

  it("interrupt after a settled run resolves at once", async () => {
    const rt = runtime();
    fake.enqueue({ text: "ok" });
    rt.start("hi", model());
    await until(() => rt.status.state === "idle");
    const head = log.head;
    await rt.interrupt();
    expect(log.head).toBe(head);
  });

  it("keeps partial text in the snapshot while streaming and clears it afterwards", async () => {
    const rt = runtime();
    let release!: () => void;
    fake.enqueue({
      text: "hello world, this is streamed",
      reasoning: "pondering",
      hold: new Promise<void>((resolve) => {
        release = resolve;
      }),
    });
    const seen: { text: string; thinking: string; event: DeltaEvent }[] = [];
    rt.onDelta((event) => {
      const s = rt.snapshot();
      seen.push({ text: s.partial_text, thinking: s.partial_thinking, event });
    });
    let clearedAtAppend: string | null = null;
    log.onAppend((e) => {
      if (e.event.type === "assistant_message") clearedAtAppend = rt.snapshot().partial_text;
    });

    rt.start("hi", model());
    await fake.waitForRequests(1);
    await sleep(50);
    expect(rt.snapshot().partial_text).toBe("");
    expect(seen).toHaveLength(0);
    release();
    await until(() => rt.status.state === "idle");

    const texts = seen.filter((s) => s.event.delta.kind === "text");
    expect(texts.length).toBeGreaterThan(1);
    expect(texts.at(-1)?.text).toBe("hello world, this is streamed");
    expect(seen.some((s) => s.thinking === "pondering")).toBe(true);
    for (const s of seen) expect(s.event.after_seq).toBe(3);
    expect(clearedAtAppend).toBe("");
    const snap = rt.snapshot();
    expect(snap).toMatchObject({
      head_seq: log.head,
      steer: [],
      follow_up: [],
      partial_text: "",
      partial_thinking: "",
      partial_code: "",
      running_cell: null,
      jobs: [],
      workflows: [],
      git: null,
    });
  });

  it("an unsubscribed listener stops receiving deltas", async () => {
    const rt = runtime();
    fake.enqueue({ text: "abcdefgh" });
    let n = 0;
    const off = rt.onDelta(() => {
      n += 1;
    });
    off();
    rt.start("hi", model());
    await until(() => rt.status.state === "idle");
    expect(n).toBe(0);
  });

  it("a throwing delta listener does not hurt the run or other listeners", async () => {
    const rt = runtime();
    fake.enqueue({ text: "abcdefghijkl" });
    let good = 0;
    rt.onDelta(() => {
      throw new Error("bad listener");
    });
    rt.onDelta(() => {
      good += 1;
    });
    rt.start("hi", model());
    await until(() => rt.status.state === "idle");
    expect(good).toBeGreaterThan(0);
    expect(log.envelopes().find((e) => e.event.type === "run_settled")?.event).toMatchObject({ reason: "done" });
  });

  it("status always matches a fresh deriveState of the log", async () => {
    const rt = runtime();
    const mismatches: string[] = [];
    log.onAppend((e) => {
      const fresh = deriveState(log.envelopes());
      if (JSON.stringify(rt.status) !== JSON.stringify(fresh.status)) mismatches.push(`status at ${e.seq}`);
      if (JSON.stringify(rt.info.usage) !== JSON.stringify(fresh.usage)) mismatches.push(`usage at ${e.seq}`);
      if (rt.info.context !== fresh.context) mismatches.push(`context at ${e.seq}`);
    });
    fake.enqueue(
      { text: "calling", toolCalls: [{ id: "a", name: "shell", arguments: { command: "echo one" } }] },
      { text: "done", usage: { prompt_tokens: 77, completion_tokens: 3 } },
    );
    rt.start("hi", model());
    await until(() => rt.status.state === "idle");
    expect(mismatches).toEqual([]);
    expect(rt.status).toEqual(deriveState(log.envelopes()).status);
    expect(statuses()).toEqual(["running", "idle"]);
    expect(rt.info.usage.input).toBe(10 + 77);
  });

  it("a second run on the same thread is run 2 and sees the first", async () => {
    const rt = runtime();
    fake.enqueue({ text: "first" }, { text: "second" });
    rt.start("one", model());
    await until(() => rt.status.state === "idle");
    rt.start("two", model());
    await until(() => log.head >= 12 && rt.status.state === "idle");
    const starts = log.envelopes().flatMap((e) => (e.event.type === "run_started" ? [e.event.run] : []));
    expect(starts).toEqual([1, 2]);
    expect(log.envelopes().find((e) => e.event.type === "status" && e.seq > 6)?.event).toMatchObject({
      status: { state: "running", run: 2 },
    });
    expect(fake.requests[1]?.body.messages.length).toBeGreaterThan(fake.requests[0]?.body.messages.length);
  });

  it("run numbers continue after a restart", async () => {
    let rt = runtime();
    fake.enqueue({ text: "first" }, { text: "second" });
    rt.start("one", model());
    await until(() => rt.status.state === "idle");
    log.close();
    rt = runtime();
    rt.start("two", model());
    await until(() => rt.status.state === "idle");
    expect(log.envelopes().filter((e) => e.event.type === "run_started").map((e) => (e.event as { run: number }).run)).toEqual([1, 2]);
  });

  it("reports a failure to record the settle through logMessage and leaves the thread for recovery", async () => {
    let failing = false;
    const io: EventLogIo = {
      writeSync: (fd, data, offset, length) => {
        if (failing) throw new Error("disk full");
        return writeSync(fd, data, offset, length);
      },
      fdatasyncSync: (fd) => fdatasyncSync(fd),
    };
    const rt = runtime(io);
    log.onAppend((e) => {
      if (e.event.type === "assistant_message") failing = true;
    });
    fake.enqueue({ text: "hi" });
    rt.start("go", model());
    await until(() => messages.length > 0);
    expect(messages[0]).toContain("disk full");
    expect(rt.busy).toBe(true);
    expect(() => rt.start("again", model())).toThrow();
    await rt.interrupt();

    failing = false;
    const result = recoverThread(log);
    expect(result.interrupted).toBe(1);
    expect(rt.status).toEqual({ state: "interrupted" });
  });
});
