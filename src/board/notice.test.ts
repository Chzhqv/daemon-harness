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
const settled = (h: string): number => store.traceEnvelopes(b.id, h).filter((t) => t.event.type === "run_settled").length;
/** A promise for a turn's `hold`, and what ends it. */
function gate(): { hold: Promise<void>; open: () => void } {
  let open = (): void => {};
  const hold = new Promise<void>((r) => (open = r));
  return { hold, open };
}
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

it("quotes the last agent post, and not the retire note that came after it", async () => {
  b.addMember({ handle: "w3", permission: "worker", owner: "w1" });
  const retire = gate();
  fake.enqueueFor(
    "You are @w1",
    post("w3", "your turn"),
    { text: "done" },
    { toolCalls: [{ id: "r1", name: "member_retire", arguments: { handle: "w3" } }], hold: retire.hold },
    { text: "done" },
  );
  fake.enqueueFor("You are @w3", post("w1", "all good"), { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => settled("w3") === 1, "w3's run");
  retire.open();
  await until(() => notices.length > 0, "the notice");
  // The retire's note is the board's last post, and it wakes nobody.
  expect(b.fold.posts.at(-1)).toMatchObject({ author: "system", wake: [], body: expect.stringContaining("@w3") });
  expect(notices).toMatchObject([{ kind: "done", from: "system", text: "all good" }]);
});

it("quotes the system's note of a failed run, which woke the lead that then posted nothing", async () => {
  b.addMember({ handle: "w3", permission: "worker", owner: "w1" });
  fake.enqueueFor("You are @w1", post("w3", "build the parser"), { text: "done" }, { text: "noted" });
  fake.enqueueFor("You are @w3", { status: 400 });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => notices.length > 0, "the notice");
  await quiet();
  expect(notices).toMatchObject([{ kind: "done", from: "system", text: expect.stringMatching(/^\[health\] @w3 run 1 failed: /) }]);
});

it.each(["human", "ui"])("quotes no post older than one that @%s wrote while the runs went on", async (author) => {
  if (author !== "human") expect(b.ensureClient(author)).toBe(author);
  const w2 = gate();
  fake.enqueueFor("You are @w1", post("w2", "your turn"), { text: "done" }, { text: "done" });
  fake.enqueueFor("You are @w2", { text: "done", hold: w2.hold });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => settled("w1") === 1 && b.working === 1, "w1's run, with w2 still in its own");
  b.post({ author, thread: "general", body: "and bump the version", wake: ["w1"] });
  await until(() => settled("w1") === 2 && b.working === 1, "w1's second run");
  // The board was never quiet: "your turn" is of these runs, and older than what was asked last.
  expect(notices).toEqual([]);
  w2.open();
  await until(() => notices.length > 0, "the notice");
  expect(notices).toMatchObject([{ kind: "done", from: "system", text: "" }]);
});

it("quotes no post that the human has replaced with one of their own", async () => {
  const end = gate();
  fake.enqueue({ toolCalls: [{ id: "p1", name: "board_post", arguments: { thread: "general", body: "Plan: store it in Postgres", wake: [] } }] }, { text: "done", hold: end.hold }, { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => b.fold.posts.length === 2, "the plan");
  const plan = b.fold.posts[1]!;
  const { seq } = b.post({ author: "human", thread: "general", body: "Plan: store it in SQLite", wake: [], supersedes: plan.seq });
  expect(plan.superseded_by).toBe(seq);
  end.open();
  await until(() => notices.length > 0, "the notice");
  expect(notices).toMatchObject([{ kind: "done", from: "system", text: "" }]);
});

it("quotes nothing posted before the runs it tells the end of", async () => {
  b.setBudget("human", 1_000_000);
  fake.enqueue({ text: "done", usage: { prompt_tokens: 10, completion_tokens: 5, cost: 2 } }, { text: "done" });
  b.post({ author: "human", thread: "general", body: "go", wake: ["w1"] });
  await until(() => notices.length === 1, "the notice of the first run's end");
  // The budget is spent, so this run is held back and the human is told with a post.
  b.post({ author: "human", thread: "general", body: "and the rest", wake: ["w1"] });
  await until(() => notices.length === 2, "the budget's note");
  expect(b.fold.posts.at(-1)).toMatchObject({ author: "system", wake: ["human"], body: expect.stringMatching(/^\[budget\]/) });
  b.setBudget("human", 5_000_000);
  await until(() => notices.length === 3, "the notice of the held run's end");
  expect(kinds()).toEqual(["done system", "post system", "done system"]);
  // The budget's note is the board's last post still, and it is from before this run.
  expect(notices[2]!.text).toBe("");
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
