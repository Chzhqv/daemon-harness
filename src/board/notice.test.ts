/** When the human is called for: a post that wakes them, a hold, and a board gone quiet without either. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { Jobs } from "../jobs/jobs.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime, Notice } from "./board.js";
import { BoardHub } from "./hub.js";
import { BoardStore } from "./store.js";

let root: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let b: BoardRuntime;
let notices: Notice[];

function openHub(): BoardHub {
  const paths = statePaths(join(root, "home"));
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    // A command is waited for 200 ms, then goes on in the background.
    jobs: new Jobs({ logsDir: paths.jobsDir, recordsDir: paths.processGroupsDir, foregroundWaitMs: 200, graceMs: 300 }),
    logMessage: () => {},
    notify: (n) => notices.push(n),
    resolveModel: () => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
}
const quiet = (ms = 200): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string): Promise<void> {
  const end = Date.now() + 15_000;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const kinds = (): string[] => notices.map((n) => `${n.kind} ${n.from}`);
const post = (to: string, body: string): { toolCalls: { id: string; name: string; arguments: unknown }[] } => ({
  toolCalls: [{ id: `c${body.length}${to}`, name: "board_post", arguments: { thread: "general", body, wake: [to] } }],
});

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-notice-"));
  const paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  notices = [];
  hub = openHub();
  b = hub.create({ cwd: root, title: "Shop", lead: false });
  b.addMember({ handle: "w1", permission: "orchestrator" }); // only a lead's post wakes the human
  b.addMember({ handle: "w2", permission: "worker" });
});
afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

it("calls for a post that wakes the human, and not again when the board then goes quiet", async () => {
  fake.enqueue(post("human", "Merge it?"), { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => notices.length > 0 && b.working === 0, "the run");
  await quiet();
  expect(notices).toEqual([{ board: b.id, title: "Shop", kind: "post", from: "w1", text: "Merge it?" }]);
});

it("says a board has finished once, when the last run ends and nobody told the human anything", async () => {
  fake.enqueueFor("You are @w1", post("w2", "your turn"), { text: "done" });
  fake.enqueueFor("You are @w2", post("w1", "all good"), { text: "done" });
  fake.enqueueFor("You are @w1", { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => notices.length > 0, "the notice");
  await quiet();
  expect(kinds()).toEqual(["done system"]);
  expect(notices[0]!.text).toBe("all good");
  expect(b.info()).toMatchObject({ working: 0, due: 0 });
});

it("says it has finished though a post told the human something before the last run started", async () => {
  fake.enqueueFor("You are @w1", post("human", "started"), post("w2", "your turn"), { text: "done" });
  fake.enqueueFor("You are @w2", { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => notices.length === 2, "both notices");
  expect(kinds()).toEqual(["post w1", "done system"]);
});

it("waits for a job in the background before it says a board has finished", async () => {
  fake.enqueue({ toolCalls: [{ id: "c1", name: "shell", arguments: { command: "sleep 1.5" } }] }, { text: "done" }, { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => b.fold.jobs.size === 1 && b.working === 0, "the run's end with its job still running");
  await quiet(100);
  expect(notices).toEqual([]);
  await until(() => notices.length === 1, "the notice after the job");
  expect(b.fold.jobs.size).toBe(0);
  // No agent posted, and what the human wrote is not told back to them.
  expect(notices).toMatchObject([{ kind: "done", from: "system", text: "" }]);
});

it("says nothing of a board that is archived, stopped or only loaded again", async () => {
  let open = (): void => {};
  fake.enqueue({ text: "done", hold: new Promise<void>((r) => (open = r)) });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => b.working === 1, "the run");
  await b.archive("human");
  open();
  await quiet();
  hub.closeAll();
  hub = openHub();
  hub.loadAll();
  hub.startAll();
  await quiet();
  expect(notices).toEqual([]);
});
