import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { INTERRUPTED_TEXT } from "../agent/context.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import { BoardError, type BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let logs: string[];

function model(): ResolvedModel {
  return { id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" };
}

function openHub(): BoardHub {
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: (m) => logs.push(m),
    resolveModel: (id) => {
      if (id !== undefined && id !== "fake/fake-model") throw new Error(`unknown model "${id}"`);
      return model();
    },
  });
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

const idle = (b: BoardRuntime): boolean => b.working === 0;

function call(id: string, name: string, args: unknown): { id: string; name: string; arguments: unknown } {
  return { id, name, arguments: args };
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "board-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  logs = [];
  hub = openHub();
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("board posting rules", () => {
  it("refuses what the rules forbid", () => {
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    const refused = (f: () => unknown): string => {
      try {
        f();
      } catch (err) {
        if (err instanceof BoardError) return err.code;
        throw err;
      }
      return "accepted";
    };
    expect(refused(() => b.post({ author: "w1", thread: "general", body: "x", wake: ["human"] }))).toBe("EPERM");
    expect(refused(() => b.post({ author: "w1", thread: "main", body: "x", wake: [] }))).toBe("EPERM");
    expect(refused(() => b.post({ author: "human", thread: "general", body: "x", wake: ["nobody"] }))).toBe("ENOTFOUND");
    expect(refused(() => b.post({ author: "human", thread: "nope", body: "x" }))).toBe("ENOTFOUND");
    expect(refused(() => b.post({ author: "human", thread: "general", body: "  " }))).toBe("EINVALID");
    expect(refused(() => b.addMember({ handle: "Lead", permission: "worker" }))).toBe("EINVALID");
    expect(refused(() => b.addMember({ handle: "lead", permission: "worker" }))).toBe("EINVALID");
    expect(refused(() => b.addMember({ handle: "x", permission: "worker", model: "other/m" }))).toBe("EINVALID");
    // a post that only wakes nobody starts no run
    b.post({ author: "human", thread: "general", body: "fyi", wake: [] });
    expect(b.working).toBe(0);
  });

  it("puts the lead in #main and wakes it with the first message", async () => {
    fake.enqueueFor("You are @lead", { text: "noted" });
    const b = hub.create({ cwd: work, text: "hello lead" });
    expect(b.threads().find((t) => t.slug === "main")?.participants).toEqual(["human", "lead"]);
    await until(() => fake.requests.length === 1 && idle(b), "the lead's run");
    const sent = JSON.stringify(fake.requests[0]!.body.messages);
    expect(sent).toContain("You are @lead, the lead");
    expect(sent).toContain("hello lead");
    // The run consumed the post: the cursor moved to it, and nothing is pending.
    const lead = b.members().find((m) => m.handle === "lead")!;
    expect(lead.board_cursor).toBe(b.info().head_seq);
    // The final text is private: no post was made.
    expect(b.posts().map((p) => p.author)).toEqual(["human"]);
  });
});

describe("lead, worker and back", () => {
  it("spawns a worker, which reports to the lead, which answers the human", async () => {
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [call("l1", "member_spawn", { handle: "w1", brief: "write hello.txt containing hi, then tell me" })] },
      { text: "waiting for w1" },
      { toolCalls: [call("l2", "board_post", { thread: "main", body: "done: hello.txt written", wake: ["human"] })] },
      { toolCalls: [call("l3", "member_retire", { handle: "w1" })] },
      { text: "all done" },
    );
    fake.enqueueFor(
      "You are @w1",
      { toolCalls: [call("w1a", "write", { path: "hello.txt", content: "hi\n" })] },
      { toolCalls: [call("w1b", "board_post", { thread: "general", body: "hello.txt written", wake: ["lead"] })] },
      { text: "reported" },
    );

    const b = hub.create({ cwd: work, text: "please make hello.txt" });
    await until(() => b.posts().some((p) => p.author === "lead" && p.wake.includes("human")), "the lead's answer");
    await until(() => idle(b) && b.members().find((m) => m.handle === "w1")?.status.state === "retired", "w1 retired");

    expect(await readFile(join(work, "hello.txt"), "utf8")).toBe("hi\n");
    expect(b.posts().map((p) => `${p.author}:${p.thread}:${p.wake.join(",")}`)).toEqual([
      "human:1:lead",
      "lead:2:w1", // the brief, in #general
      "w1:2:lead", // the report
      "lead:1:human", // the answer
      "system:2:", // the retire's note, in the thread of w1's newest post, waking nobody
    ]);
    expect(b.posts().at(-1)!.body).toBe("retired @w1 · by @lead");
    const w1 = b.members().find((m) => m.handle === "w1")!;
    expect(w1.owner).toBe("lead");
    expect(w1.status).toMatchObject({ state: "retired", by: "lead", reason: "done" });

    // The worker saw its brief, not the human's private message in #main.
    const workerReq = fake.requests.find((r) => JSON.stringify(r.body.messages[0]).includes("You are @w1"))!;
    const workerSaw = JSON.stringify(workerReq.body.messages);
    expect(workerSaw).toContain("write hello.txt containing hi");
    expect(workerSaw).not.toContain("please make hello.txt");

    // Every run settled and recorded its cursor.
    const settles = store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_settled");
    expect(settles.length).toBe(2);
    expect(settles.every((t) => t.event.type === "run_settled" && t.event.reason === "done")).toBe(true);
  });

  it("tells the owner when a worker's run fails", async () => {
    fake.enqueueFor("You are @lead", { text: "ok" });
    fake.enqueueFor("You are @w1", { status: 500 });
    const b = hub.create({ cwd: work, lead: true });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.post({ author: "human", thread: "general", body: "w1, go", wake: ["w1"] });
    await until(() => b.posts().some((p) => p.author === "system") && idle(b), "the health post");
    const health = b.posts().find((p) => p.author === "system")!;
    expect(health.body).toMatch(/^\[health\] @w1 run 1 failed/);
    expect(health.wake).toEqual(["lead"]);
    expect(health.thread).toBe(2);
  });
});

describe("recovery", () => {
  it("closes a run a crash left open and wakes the member again with the same posts", async () => {
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", "shell", { command: "sleep 60" })] });
    const b = hub.create({ cwd: work, text: "start the long job" });
    await until(
      () => store.traceEnvelopes(b.id, "lead").some((t) => t.event.type === "assistant_message"),
      "the lead's shell call",
    );

    // "Crash": a fresh hub on the same database while the old one is abandoned mid-call, so the
    // shell call has no result and the run never settled.
    const oldHub = hub;
    hub = openHub();
    // The open run is closed, and so is the job of its shell call: no daemon is left to watch it.
    expect(hub.loadAll()).toEqual({ boards: 1, interrupted: 1, jobs: 1 });
    expect(store.boardEnvelopes(b.id).map((e) => e.event).find((e) => e.type === "job_ended")).toMatchObject({ job: 1, owner: "lead", command: "sleep 60", ended: "lost", ms: null });
    const trace = store.traceEnvelopes(b.id, "lead").map((t) => t.event);
    expect(trace.map((e) => e.type)).toEqual(["run_started", "context", "context", "context", "context", "wake_sections", "assistant_message", "tool_result", "run_settled"]);
    expect(trace.slice(1, 5).map((e) => (e.type === "context" ? e.kind : ""))).toEqual(["environment", "threads", "roster", "wake"]);
    expect(trace[7]).toMatchObject({ call_id: "c1", is_error: true });
    expect(trace[8]).toEqual({ type: "run_settled", run: 1, reason: "interrupted" });
    // The cursor did not move: the post is still pending.
    expect(store.cursor(b.id, "lead")).toBeLessThan(store.board(b.id)!.head_seq);

    fake.enqueueFor("You are @lead", { text: "picked up again" });
    hub.startAll();
    const b2 = hub.get(b.id);
    await until(() => fake.requests.length === 2 && idle(b2), "the resumed run");
    const resumed = JSON.stringify(fake.requests[1]!.body.messages);
    expect(resumed).toContain("Your previous run was interrupted");
    expect(resumed).toContain("start the long job");
    expect(resumed).toContain("cell was interrupted by a daemon restart");
    expect(store.cursor(b.id, "lead")).toBe(store.board(b.id)!.head_seq);
    const runs = store.traceEnvelopes(b.id, "lead").filter((t) => t.event.type === "run_started");
    expect(runs.map((t) => t.event.type === "run_started" && t.event.trigger.kind)).toEqual(["notified", "resumed"]);

    // Recovery is idempotent: running it again changes nothing.
    expect(b2.recover()).toEqual({ interrupted: [], jobs: [] });

    await oldHub.interruptAll(); // ends the abandoned sleep
    oldHub.closeAll();
  });
});

describe("archiving a board", () => {
  const settles = (b: BoardRuntime, h: string): string[] =>
    store
      .traceEnvelopes(b.id, h)
      .map((t) => t.event)
      .flatMap((e) => (e.type === "run_settled" ? [e.reason] : []));

  it("stops its runs, refuses posts and members, and is listed as archived", async () => {
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", "shell", { command: "sleep 5" })] }, { text: "after restore" });
    const b = hub.create({ cwd: work, text: "start a long job" });
    await until(() => b.working === 1, "the lead to start");
    const cursor = store.cursor(b.id, "lead");

    expect(await b.archive("human")).toBe(true);
    expect(b.working).toBe(0);
    expect(settles(b, "lead")).toEqual(["interrupted"]);
    expect(store.cursor(b.id, "lead")).toBe(cursor); // its posts are delivered again after a restore
    expect(hub.list().find((x) => x.id === b.id)).toMatchObject({ archived: true });
    expect(await b.archive("human")).toBe(false);

    expect(() => b.post({ author: "human", thread: "main", body: "hello", wake: ["lead"] })).toThrow(/b\d+ is archived; restore it first/);
    expect(() => b.addMember({ handle: "w1", permission: "worker" })).toThrow(/is archived/);
    await sleep(50);
    expect(b.working).toBe(0); // nothing wakes while archived
  });

  it("restores: the interrupted lead picks up where it stopped", async () => {
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", "shell", { command: "sleep 5" })] }, { text: "resumed and done" });
    const b = hub.create({ cwd: work, text: "start a long job" });
    await until(() => b.working === 1, "the lead to start");
    await b.archive("human");
    fake.enqueueFor("You are @lead", { text: "resumed and done" });

    expect(b.restore("human")).toBe(true);
    expect(b.restore("human")).toBe(false);
    expect(b.info().archived).toBe(false);
    await until(() => settles(b, "lead").length === 2, "the resumed run");
    expect(settles(b, "lead")).toEqual(["interrupted", "done"]);
    const started = store.traceEnvelopes(b.id, "lead").map((t) => t.event).filter((e) => e.type === "run_started");
    expect(started.at(-1)).toMatchObject({ trigger: { kind: "resumed" } });
  });

  it("stays archived after the daemon restarts", async () => {
    const b = hub.create({ cwd: work, lead: false });
    await b.archive("human");
    hub.closeAll();
    store.close();
    hub = openHub();
    hub.loadAll();
    expect(hub.get(b.id).info().archived).toBe(true);
  });
});

describe("a tool call's time", () => {
  it("T-G3h, on a board. with the wall clock moved an hour back during a daemon-driver member's tool call, the member's trace keeps its result and the model's next request gives it the tool's own text", async () => {
    const began = join(root, "began");
    const go = join(root, "go");
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [call("s1", "shell", { command: `touch ${began}; while [ ! -e ${go} ]; do sleep 0.02; done; echo the-tools-own-text` })] },
      { text: "done" },
    );
    const wall = Date.now.bind(Date);
    let moved: { mockRestore(): void } | undefined;
    // Every wait of this test from the move on is on the monotonic clock: none reads the moved one.
    const untilMono = async (what: string, pred: () => boolean): Promise<void> => {
      const end = performance.now() + 10_000;
      while (!pred()) {
        if (performance.now() > end) throw new Error(`timed out waiting for ${what}`);
        await sleep(10);
      }
    };
    const asked = (): { role: string; content: unknown; tool_call_id?: string }[][] =>
      fake.requests.filter((r) => JSON.stringify(r.body.messages[0]).includes("You are @lead")).map((r) => r.body.messages);
    const b = hub.create({ cwd: work, text: "run it" });
    try {
      // The command has begun: the wall clock jumps an hour back, then the command ends.
      await untilMono("the command to begin", () => existsSync(began));
      moved = vi.spyOn(Date, "now").mockImplementation(() => wall() - 60 * 60_000);
      await writeFile(go, "");
      await untilMono("the lead's second request", () => asked().length >= 2);
      await untilMono("the lead's run to settle", () => idle(b));
    } finally {
      moved?.mockRestore();
    }
    // Each is told, should either fail: the trace keeps the result (it skips one its schema refuses),
    // and the model is given the tool's own text, not the text of a call that was interrupted.
    const kept = store.traceEnvelopes(b.id, "lead").map((t) => t.event).find((e) => e.type === "tool_result" && e.call_id === "s1");
    expect.soft(kept).toBeDefined();
    const answer = asked()[1]!.find((m) => m.role === "tool" && m.tool_call_id === "s1");
    expect.soft(JSON.stringify(answer?.content)).toContain("the-tools-own-text");
    expect.soft(JSON.stringify(answer?.content)).not.toContain(INTERRUPTED_TEXT);
  });
});
