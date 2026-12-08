/**
 * Phase C: posts that arrive while a member works reach it mid-run (`inbox` trace events), a crash
 * after such a delivery loses nothing, and a retire lets a working run finish before it stops it.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { statePaths, type StatePaths } from "../paths.js";
import type { BoardRuntime } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let graceMs: number;

function openHub(): BoardHub {
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    retireGraceMs: graceMs,
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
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
const call = (id: string, name: string, args: unknown) => ({ id, name, arguments: args });
const types = (b: BoardRuntime, h: string): string[] => store.traceEnvelopes(b.id, h).map((t) => t.event.type);
const has = (b: BoardRuntime, h: string, type: string) => types(b, h).includes(type);
const count = (b: BoardRuntime, h: string, type: string) => types(b, h).filter((t) => t === type).length;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-inbox-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  graceMs = 5000;
  hub = openHub();
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

describe("mid-run inbox", () => {
  it("hands a post that arrives during a tool call to the same run", async () => {
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", "shell", { command: "sleep 0.5" })] }, { text: "saw the update" });
    const b = hub.create({ cwd: work, text: "start" });
    await until(() => has(b, "lead", "assistant_message"), "the shell call");
    const update = b.post({ author: "human", thread: "main", body: "UPDATE: use port 8080", wake: ["lead"] });
    await until(() => has(b, "lead", "run_settled") && b.working === 0, "the run to settle");

    expect(types(b, "lead")).toEqual([
      "run_started",
      "context",
      "context",
      "context",
      "context",
      "wake_sections",
      "assistant_message",
      "tool_result",
      "inbox",
      "wake_sections",
      "assistant_message",
      "run_settled",
    ]);
    const inbox = store.traceEnvelopes(b.id, "lead").find((t) => t.event.type === "inbox")!.event;
    // Handed over up to the board's head: the update, and after it the end of the shell call's job,
    // which is a board event too and wakes nobody.
    const head = store.board(b.id)!.head_seq;
    expect(head).toBe(update.seq + 1);
    expect(store.boardEnvelopes(b.id).at(-1)?.event).toMatchObject({ type: "job_ended", job: 1, exit_code: 0, delivered_to: ["lead"] });
    expect(inbox).toMatchObject({ run: 1, to_board_seq: head });
    expect(inbox.type === "inbox" ? inbox.text : "").toContain("UPDATE: use port 8080");
    // the model's second call carries the update after the tool result
    const messages = fake.requests[1]!.body.messages;
    expect(messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("UPDATE: use port 8080") });
    // one run covered both posts, and the cursor is past the update
    expect(count(b, "lead", "run_started")).toBe(1);
    expect(store.cursor(b.id, "lead")).toBe(head);
    expect(fake.requests).toHaveLength(2);
  });

  it("keeps a run going when a post arrives while the model is answering", async () => {
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    fake.enqueueFor("You are @lead", { text: "first answer", hold }, { text: "answer to the follow-up" });
    const b = hub.create({ cwd: work, text: "question one" });
    await until(() => fake.requests.length === 1, "the first model call");
    b.post({ author: "human", thread: "main", body: "and question two", wake: ["lead"] });
    release();
    await until(() => has(b, "lead", "run_settled") && b.working === 0, "the run to settle");
    expect(types(b, "lead")).toEqual(["run_started", "context", "context", "context", "context", "wake_sections", "assistant_message", "inbox", "wake_sections", "assistant_message", "run_settled"]);
    expect(count(b, "lead", "run_started")).toBe(1);
    expect(JSON.stringify(fake.requests[1]!.body.messages)).toContain("and question two");
  });

  it("does not hand over a post that wakes nobody", async () => {
    fake.enqueueFor("You are @lead", { toolCalls: [call("c1", "shell", { command: "sleep 0.3" })] }, { text: "done" });
    const b = hub.create({ cwd: work, text: "start" });
    await until(() => has(b, "lead", "assistant_message"), "the shell call");
    b.post({ author: "human", thread: "main", body: "just a note", wake: [] });
    await until(() => has(b, "lead", "run_settled") && b.working === 0, "the run to settle");
    expect(has(b, "lead", "inbox")).toBe(false);
    await sleep(100);
    expect(count(b, "lead", "run_started")).toBe(1);
  });

  it("delivers a handed-over post again after a crash, because the cursor never moved", async () => {
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [call("c1", "shell", { command: "sleep 0.4" })] },
      { toolCalls: [call("c2", "shell", { command: "sleep 60" })] },
    );
    const b = hub.create({ cwd: work, text: "start" });
    await until(() => has(b, "lead", "assistant_message"), "the first shell call");
    const update = b.post({ author: "human", thread: "main", body: "MID-RUN-NOTE", wake: ["lead"] });
    await until(() => count(b, "lead", "assistant_message") === 2, "the second shell call");
    expect(has(b, "lead", "inbox")).toBe(true);

    // "Crash" in the middle of the second call: a fresh hub on the same database.
    const oldHub = hub;
    hub = openHub();
    expect(hub.loadAll()).toEqual({ boards: 1, interrupted: 1, jobs: 1 }); // the run, and the job of its second shell call
    expect(store.cursor(b.id, "lead")).toBeLessThan(update.seq);

    fake.enqueueFor("You are @lead", { text: "resumed" });
    hub.startAll();
    const b2 = hub.get(b.id);
    await until(() => fake.requests.length === 3 && b2.working === 0, "the resumed run");
    const wakes = store
      .traceEnvelopes(b.id, "lead")
      .filter((t) => t.event.type === "context" && t.event.kind === "wake")
      .map((t) => (t.event.type === "context" ? t.event.text : ""));
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toContain("Your previous run was interrupted");
    expect(wakes[1]).toContain("MID-RUN-NOTE");
    // Past the note and the job events after it (the first call's end, the second call's start and its end).
    expect(store.cursor(b.id, "lead")).toBe(update.seq + 3);
    expect(store.cursor(b.id, "lead")).toBe(store.board(b.id)!.head_seq);

    await oldHub.interruptAll();
    oldHub.closeAll();
  });
});

describe("retire waits for a working run", () => {
  it("lets the run finish and records done", async () => {
    fake.enqueueFor("You are @w1", { toolCalls: [call("c1", "shell", { command: "sleep 0.4" })] }, { text: "finished" });
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.post({ author: "lead", thread: "general", body: "go", wake: ["w1"] });
    await until(() => has(b, "w1", "assistant_message"), "w1's shell call");
    await b.retire("w1", "lead");
    const settled = store.traceEnvelopes(b.id, "w1").at(-1)!.event;
    expect(settled).toMatchObject({ type: "run_settled", reason: "done" });
    expect(b.members().find((m) => m.handle === "w1")!.status).toMatchObject({ state: "retired", reason: "done" });
  });

  it("stops a run that outlasts the grace period and records killed", async () => {
    graceMs = 100;
    await hub.interruptAll();
    hub.closeAll();
    store.close();
    hub = openHub();
    fake.enqueueFor("You are @w1", { toolCalls: [call("c1", "shell", { command: "sleep 30" })] });
    const b = hub.create({ cwd: work });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    b.post({ author: "lead", thread: "general", body: "go", wake: ["w1"] });
    await until(() => has(b, "w1", "assistant_message"), "w1's shell call");
    await b.retire("w1", "lead");
    expect(store.traceEnvelopes(b.id, "w1").at(-1)!.event).toMatchObject({ type: "run_settled", reason: "interrupted" });
    expect(b.members().find((m) => m.handle === "w1")!.status).toMatchObject({ state: "retired", reason: "killed" });
  });
});
