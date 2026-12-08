/**
 * Phase D: `board_sql`. One board's views only, read-only, bounded in rows and time, and usable by an
 * agent as a tool.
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
import { boardSql } from "./sql.js";
import { BoardStore } from "./store.js";
import { NO_WAKE_DELAY } from "../../test/helpers/wake-delay.js";

let root: string;
let work: string;
let paths: StatePaths;
let fake: FakeModel;
let store: BoardStore;
let hub: BoardHub;
let b1: BoardRuntime;
let b2: BoardRuntime;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, what: string, ms = 8000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(10);
  }
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-sql-"));
  work = join(root, "work");
  await mkdir(work);
  paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  fake = await startFakeModel();
  store = BoardStore.open(join(paths.stateDir, "daemon.db"));
  hub = new BoardHub({
    ...NO_WAKE_DELAY,
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: fake.url }, upstream: "fake-model" }),
  });
  b1 = hub.create({ cwd: work, lead: false });
  b1.addMember({ handle: "w1", permission: "worker" });
  b1.post({ author: "human", thread: "main", body: "first: the tests are flaky", wake: [] });
  b1.post({ author: "human", thread: "general", body: "second: deploy on friday", wake: [] });
  b1.post({ author: "human", thread: "general", body: "third: tests fixed", wake: [] });
  b2 = hub.create({ cwd: work, lead: false });
  b2.post({ author: "human", thread: "main", body: "SECRET OF BOARD TWO", wake: [] });
  store.appendTrace(b1.id, "w1", { type: "context", kind: "wake", text: "w1 private note" });
  store.appendTrace(b1.id, "lead", { type: "context", kind: "wake", text: "lead private note" });
});

afterEach(async () => {
  await hub.interruptAll();
  hub.closeAll();
  store.close();
  await fake.close();
  await rm(root, { recursive: true, force: true });
});

const run = (query: string, extra: Partial<Parameters<typeof boardSql>[0]> = {}) =>
  boardSql({ file: store.file, board: b1.id, handle: "w1", query, ...extra });

describe("board_sql", () => {
  it("answers a SELECT over the board's posts as a table", async () => {
    const r = await run("SELECT seq, thread_slug, body FROM posts WHERE body LIKE '%tests%' ORDER BY seq");
    expect(r.isError).toBe(false);
    expect(r.text.split("\n")[0]).toBe("seq | thread_slug | body");
    expect(r.text).toContain("| main | first: the tests are flaky");
    expect(r.text).toContain("| general | third: tests fixed");
    expect(r.text).toMatch(/\(2 rows\)$/);
  });

  it("sees only its own board", async () => {
    const r = await run("SELECT body FROM posts");
    expect(r.text).not.toContain("SECRET OF BOARD TWO");
    const other = await boardSql({ file: store.file, board: b2.id, handle: "w1", query: "SELECT body FROM posts" });
    expect(other.text).toContain("SECRET OF BOARD TWO");
  });

  it("shows a member only its own trace", async () => {
    const r = await run("SELECT json FROM my_trace");
    expect(r.text).toContain("w1 private note");
    expect(r.text).not.toContain("lead private note");
  });

  it("refuses the raw tables, PRAGMA, ATTACH and every write", async () => {
    for (const q of [
      "SELECT body FROM main.posts",
      "SELECT json FROM main.trace_events",
      "PRAGMA table_info(posts)",
      "ATTACH DATABASE '/tmp/x.db' AS x",
      "DELETE FROM main.posts",
      "INSERT INTO main.posts(board_id) VALUES (1)",
      "DROP TABLE main.posts",
      "CREATE TABLE t(x)",
      "UPDATE main.members SET board_cursor = 0",
    ]) {
      const r = await run(q);
      expect(r.isError, q).toBe(true);
      expect(r.text, q).toMatch(/^(EPERM|ESQL):/);
    }
    // nothing changed
    expect(b1.posts().map((p) => p.body)).toHaveLength(3);
    expect(store.cursor(b1.id, "w1")).toBeGreaterThan(0);
  });

  it("caps the rows and says there are more", async () => {
    const r = await run("SELECT seq FROM events", { maxRows: 2 });
    expect(r.text).toMatch(/first 2 rows; there are more/);
  });

  it("stops a runaway query without blocking the daemon", async () => {
    let ticks = 0;
    const tick = setInterval(() => (ticks += 1), 20);
    const started = Date.now();
    const r = await run("WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c) SELECT count(*) FROM c", { timeoutMs: 400 });
    clearInterval(tick);
    expect(r).toMatchObject({ isError: true, text: expect.stringMatching(/^ETIMEOUT/) });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(ticks).toBeGreaterThan(5); // the main thread kept running meanwhile
  });

  it("reports SQL errors, empty queries and a stopped run", async () => {
    expect((await run("SELEC nonsense")).text).toMatch(/^ESQL:/);
    expect((await run("   ")).text).toBe("EINVALID: the query is empty");
    const ac = new AbortController();
    ac.abort();
    expect((await run("SELECT 1", { signal: ac.signal })).text).toBe("EINTERRUPTED: the run was stopped");
  });

  it("is a tool every member has", async () => {
    fake.enqueueFor(
      "You are @w1",
      { toolCalls: [{ id: "q1", name: "board_sql", arguments: { query: "SELECT count(*) AS n FROM posts WHERE body LIKE '%tests%'" } }] },
      { text: "two posts mention tests" },
    );
    b1.post({ author: "human", thread: "general", body: "w1, how many posts mention tests?", wake: ["w1"] });
    await until(() => fake.requests.length === 2 && b1.working === 0, "w1's run");
    expect(fake.requests[0]!.body.tools.map((t: { function: { name: string } }) => t.function.name)).toContain("board_sql");
    const result = store.traceEnvelopes(b1.id, "w1").find((t) => t.event.type === "tool_result")!.event;
    expect(result.type === "tool_result" ? result.content[0] : null).toMatchObject({ text: "n\n3\n(1 row)" });
  });
});
