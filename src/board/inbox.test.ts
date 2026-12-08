/**
 * Phase C: posts that arrive while a member works reach it mid-run (`inbox` trace events), a crash
 * after such a delivery loses nothing, and a retire lets a working run finish before it stops it.
 * What reaches a run mid-run is what is for it at once (a human's post, a job's end it is owed);
 * a post by an agent waits for the settle.
 */
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import type { ResolvedModel } from "../config.js";
import { Jobs } from "../jobs/jobs.js";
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

/** `foregroundWaitMs`: how long a shell call waits before its job moves to the background; unset, the engine's own. */
function openHub(foregroundWaitMs?: number): BoardHub {
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    retireGraceMs: graceMs,
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
    ...(foregroundWaitMs !== undefined ? { jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs, graceMs: 300 }) } : {}),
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
    // Handed over up to the update, the event the daemon told the run of: not the end of the shell
    // call's job after it, which is a board event too and wakes nobody.
    const head = store.board(b.id)!.head_seq;
    expect(head).toBe(update.seq + 1);
    expect(store.boardEnvelopes(b.id).at(-1)?.event).toMatchObject({ type: "job_ended", job: 1, exit_code: 0, delivered_to: ["lead"] });
    const started = store.traceEnvelopes(b.id, "lead").find((t) => t.event.type === "run_started")!.event;
    expect(inbox).toMatchObject({ run: 1, from_board_seq: started.type === "run_started" ? started.to_board_seq : -1, to_board_seq: update.seq });
    expect(inbox.type === "inbox" ? inbox.text : "").toContain("UPDATE: use port 8080");
    // the model's second call carries the update after the tool result
    const messages = fake.requests[1]!.body.messages;
    expect(messages.at(-1)).toMatchObject({ role: "user", content: expect.stringContaining("UPDATE: use port 8080") });
    // one run covered both posts, and the cursor is past the update
    expect(count(b, "lead", "run_started")).toBe(1);
    expect(store.cursor(b.id, "lead")).toBe(update.seq);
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

  it("I. hands a working member a human's post and the end of a job it is owed, each as a message of its own, and not an agent's post, which starts its next run", async () => {
    // A shell call's job moves to the background after 300 ms: its end is then owed to its member.
    await hub.interruptAll();
    hub.closeAll();
    store.close();
    hub = openHub(300);
    const gate = join(root, "job-gate");
    let release!: () => void;
    const hold = new Promise<void>((r) => (release = r));
    fake.enqueueFor(
      "You are @lead",
      { toolCalls: [call("c1", "shell", { command: `while [ ! -e '${gate}' ]; do sleep 0.05; done; echo I-JOB-LAST-LINE` })] },
      { text: "waiting for the job", hold },
      { text: "run one done" },
      { text: "run two done" },
    );
    const b = hub.create({ cwd: work, text: "start" });
    b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
    const board = (type: string) => store.boardEnvelopes(b.id).filter((e) => e.event.type === type);
    // While the model answers, the job ends, the human posts, and then an agent posts.
    await until(() => fake.requests.length === 2, "the model's call after the job moved to the background");
    expect(board("job_moved")).toHaveLength(1);
    await writeFile(gate, "");
    await until(() => board("job_ended").length === 1, "the job's end");
    const ended = board("job_ended")[0]!;
    expect(ended.event).toMatchObject({ job: 1, owed: ["lead"] });
    const human = b.post({ author: "human", thread: "main", body: "HUMAN-I: also update the README", wake: ["lead"] });
    const agent = b.post({ author: "w1", thread: "general", body: "AGENT-I: my part is done", wake: ["lead"] });
    release();
    await until(() => count(b, "lead", "run_settled") >= 1, "the run to settle");

    // The model's next call in the run: the job's end and the human's post, each a message of its
    // own, and not the agent's post.
    const third = (fake.requests[2]!.body.messages as { role: string; content: unknown }[]).map((m) => ({ role: m.role, text: JSON.stringify(m.content) }));
    const end = third.findIndex((m) => m.text.includes("I-JOB-LAST-LINE"));
    expect(third[end]).toMatchObject({ role: "user" });
    expect(third[end]!.text).not.toContain("HUMAN-I");
    expect(third[end + 1]).toMatchObject({ role: "user", text: expect.stringContaining("HUMAN-I: also update the README") });
    expect(JSON.stringify(fake.requests[2]!.body.messages)).not.toContain("AGENT-I");
    const traceOf = () => store.traceEnvelopes(b.id, "lead").map((t) => t.event);
    const inbox = traceOf().flatMap((e) => (e.type === "inbox" ? [e] : []));
    expect(inbox.map((e) => [e.run, e.to_board_seq])).toEqual([
      [1, human.seq],
      [1, human.seq],
    ]);
    expect(ended.seq).toBeLessThan(human.seq);
    // Run 1 settled past the human's post and before the agent's, which started run 2 and is its wake alone.
    await until(() => count(b, "lead", "run_settled") === 2 && b.working === 0, "the run the agent's post starts");
    const trace = traceOf();
    const settled = trace.flatMap((e) => (e.type === "run_settled" ? [e] : []));
    expect(settled.map((e) => [e.reason, e.cursor])).toEqual([
      ["done", human.seq],
      ["done", agent.seq],
    ]);
    const second = trace.find((e) => e.type === "run_started" && e.run === 2);
    expect(second).toMatchObject({ trigger: { kind: "notified", seq: agent.seq, from: "w1" } });
    const wakes = trace.flatMap((e) => (e.type === "context" && e.kind === "wake" ? [e.text] : []));
    expect(wakes).toHaveLength(2);
    expect(wakes[1]).toContain("AGENT-I: my part is done");
    expect(wakes[1]).not.toContain("HUMAN-I");
    expect(fake.requests).toHaveLength(4);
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
