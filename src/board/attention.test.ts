/** What waits for the human: the posts that woke them and wait for an answer, the members on hold, and what "seen" takes out. */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { startFakeModel, type FakeModel } from "../../test/helpers/fake-model.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";
import { statePaths } from "../paths.js";
import type { BoardRuntime, Notice } from "./board.js";
import { BoardFold } from "./fold.js";
import { BoardHub } from "./hub.js";
import { boardAttention } from "./attention.js";
import { BoardStore } from "./store.js";

let root: string;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let b: BoardRuntime;
let notices: Notice[];

function openHub(): BoardHub {
  return new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths: statePaths(join(root, "home")),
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
const post = (to: string, body: string, thread = "general"): { toolCalls: { id: string; name: string; arguments: unknown }[] } => ({
  toolCalls: [{ id: `c${body.length}${to}`, name: "board_post", arguments: { thread, body, wake: [to] } }],
});
const seq = (body: string): number => b.fold.posts.find((p) => p.body === body)!.seq;
const seenEvents = (): number => store.boardEnvelopes(b.id).filter((e) => e.event.type === "human_seen").length;
/** One run of @w1 that asks the human `body`, then ends. */
async function ask(body: string): Promise<void> {
  const before = b.fold.posts.length;
  fake.enqueueFor("You are @w1", post("human", body), { text: "done" });
  b.post({ author: "human", thread: "main", body: `go: ${body}`, wake: ["w1"] });
  await until(() => b.fold.posts.length >= before + 2 && b.working === 0 && b.info().due === 0, `the run that asks "${body}"`);
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-attention-"));
  const paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(paths.db);
  notices = [];
  hub = openHub();
  b = hub.create({ cwd: root, title: "Shop", lead: false });
  b.addMember({ handle: "w1", permission: "orchestrator" }); // only a lead's post wakes the human
});
afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

it("lists a post that woke the human until they answer in its thread", async () => {
  expect(b.attention()).toEqual([]);
  await ask("Merge it?");
  expect(b.attention()).toEqual([
    { board: b.id, title: "Shop", kind: "post", from: "w1", thread: "general", seq: seq("Merge it?"), at_ms: expect.any(Number), text: "Merge it?", resumes_ms: null, from_retired: false },
  ]);
  // What the human writes in another thread answers nothing here; nor does a post that does not wake them.
  b.post({ author: "human", thread: "main", body: "noted, elsewhere", wake: [] });
  expect(b.attention().map((i) => i.text)).toEqual(["Merge it?"]);
  b.post({ author: "human", thread: "general", body: "yes", wake: [] });
  expect(b.attention()).toEqual([]);
  // A later question is a new item; the answered one stays out.
  await ask("And push?");
  expect(b.attention().map((i) => i.text)).toEqual(["And push?"]);
});

it("takes an answer by the human's own session as theirs", async () => {
  await ask("Merge it?");
  const me = b.ensureClient("me");
  b.post({ author: me, thread: "general", body: "yes", wake: [] });
  expect(b.attention()).toEqual([]);
});

it("takes out what the human has seen, writes that once, and keeps it over a restart", async () => {
  await ask("Merge it?");
  await ask("And push?");
  expect(b.attention().map((i) => i.text)).toEqual(["Merge it?", "And push?"]);

  // Seen through the first only: the second stays.
  expect(b.markSeen(seq("Merge it?"))).toBe(seq("Merge it?"));
  expect(b.attention().map((i) => i.text)).toEqual(["And push?"]);
  // Seeing less than was seen changes nothing and writes nothing.
  expect(b.markSeen(1)).toBe(seq("Merge it?"));
  expect(seenEvents()).toBe(1);

  // With no seq: through the last thing that waits. Again, with nothing waiting: nothing is written.
  expect(b.markSeen()).toBe(seq("And push?"));
  expect(b.attention()).toEqual([]);
  const through = b.fold.seenThrough;
  expect(b.markSeen()).toBe(through);
  expect(seenEvents()).toBe(2);
  hub.closeAll();
  hub = openHub();
  hub.loadAll();
  b = hub.get(b.id);
  expect(b.fold.seenThrough).toBe(through);
  expect(b.attention()).toEqual([]);
  await ask("Still there?");
  expect(b.attention().map((i) => i.text)).toEqual(["Still there?"]);
});

it("refuses a seq the board does not have", async () => {
  expect(() => b.markSeen(0)).toThrow(/has no event 0/);
  expect(() => b.markSeen(b.fold.head + 1)).toThrow(/its last is \d+/);
  expect(() => b.markSeen(1.5)).toThrow(/has no event/);
  expect(seenEvents()).toBe(0);
});

it("tells nobody and starts nothing when the human marks a board seen", async () => {
  await ask("Merge it?");
  await quiet();
  const told = notices.length;
  const calls = fake.requests.length;
  b.markSeen();
  await quiet(300);
  expect(notices.length).toBe(told);
  expect(fake.requests.length).toBe(calls);
  expect(b.info()).toMatchObject({ working: 0, due: 0 });
});

it("lists a member on hold at a usage limit for as long as the hold lasts, seen or not", async () => {
  // The run asks the human something and works on; the human marks the board seen; then the run
  // is held. `held_through` is where the run began to read, which is before what the human saw.
  const began = b.fold.head;
  await ask("Merge it?");
  expect(b.markSeen()).toBe(seq("Merge it?"));
  expect(b.attention()).toEqual([]);
  // The hold as the Claude Code driver records it: the run settles `error` with `held_through`.
  const settled = store.appendTrace(b.id, "w1", { type: "run_settled", run: 9, reason: "error", error: "usage limit reached", held_through: began, held_until: 5_000_000_000_000 });
  const hold = { board: b.id, title: "Shop", kind: "hold", from: "w1", thread: null, seq: began, at_ms: settled.at_ms, text: "usage limit reached", resumes_ms: 5_000_000_000_000, from_retired: false };
  expect(began).toBeLessThan(b.fold.seenThrough);
  expect(b.attention(4_000_000_000_000)).toEqual([hold]);

  // Marking the board seen writes nothing for a hold and leaves it listed.
  const events = seenEvents();
  b.markSeen();
  b.markSeen(b.fold.head);
  expect(seenEvents()).toBe(events + 1); // the explicit seq only
  expect(b.attention(4_000_000_000_000)).toEqual([hold]);
  expect(b.attention(5_000_000_000_000)).toEqual([]); // its time has come: it runs again by itself

  // A hold with no known reset stays until the member runs again; a run that ended some other way is no hold.
  store.appendTrace(b.id, "w1", { type: "run_settled", run: 10, reason: "error", error: "limit", held_through: began });
  expect(b.attention(9_000_000_000_000)).toMatchObject([{ kind: "hold", from: "w1", seq: began, resumes_ms: null }]);
  store.appendTrace(b.id, "w1", { type: "run_settled", run: 11, reason: "done", cursor: b.fold.head });
  expect(b.attention()).toEqual([]);
});

it("does not count the human's seen mark as a change of the board", async () => {
  await ask("Merge it?");
  const { updated_ms: before, head_seq: head } = b.info();
  await quiet(20);
  b.markSeen();
  expect(b.info().head_seq).toBe(head + 1);
  expect(b.info().updated_ms).toBe(before);
  // After a restart too: the fold reads the log the same way.
  hub.closeAll();
  hub = openHub();
  hub.loadAll();
  b = hub.get(b.id);
  expect(b.info().updated_ms).toBe(before);
  b.post({ author: "human", thread: "main", body: "later", wake: [] });
  expect(b.info().updated_ms).toBeGreaterThan(before);
});

it("lists no hold of a member that is in a run, retired, or a client", () => {
  const fold = new BoardFold(1);
  for (const [i, event] of (
    [
      { type: "created", cwd: "/w", project_root: "/w" },
      { type: "member_added", handle: "busy", permission: "worker", cwd: "/w", options: {} },
      { type: "member_added", handle: "gone", permission: "worker", cwd: "/w", options: {} },
      { type: "member_added", handle: "me", driver: null, permission: "client", owner: null, cwd: "/w", options: {} },
      { type: "member_added", handle: "held", permission: "worker", cwd: "/w", options: {} },
      { type: "member_retired", handle: "gone", by: "human", reason: "done" },
    ] as const
  ).entries()) {
    fold.apply({ board: 1, seq: i + 1, at_ms: 1000 + i, event });
  }
  const settle = { at_ms: 2000, event: { type: "run_settled" as const, run: 1, reason: "error" as const, error: "limit", held_through: 5 } };
  const items = boardAttention(fold, () => settle, (h) => h === "busy", 3000);
  expect(items.map((i) => [i.kind, i.from])).toEqual([["hold", "held"]]);
});

it("gathers every board that is not archived, the oldest item first", async () => {
  await ask("first");
  const other = hub.create({ cwd: root, lead: false });
  other.addMember({ handle: "w1", permission: "orchestrator" });
  fake.enqueueFor("You are @w1", post("human", "second"), { text: "done" });
  other.post({ author: "human", thread: "main", body: "go", wake: ["w1"] });
  await until(() => other.attention().length === 1 && other.working === 0, "the other board's question");
  expect(hub.attention().map((i) => [i.board, i.title, i.text])).toEqual([[b.id, "Shop", "first"], [other.id, null, "second"]]);

  await b.archive("human");
  expect(hub.attention().map((i) => i.text)).toEqual(["second"]);
  expect(() => b.markSeen()).toThrow(/archived/);
});
