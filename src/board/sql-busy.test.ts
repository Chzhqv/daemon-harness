/**
 * `board_sql` on a busy database (F). Its read-only connection waits up to 500 ms for a lock that
 * keeps it out, then fails saying the database was busy.
 *
 * In WAL mode a writer's lock (`BEGIN IMMEDIATE`) does not keep a reader out at all. What does is a
 * connection in exclusive locking mode holding its lock; it can take that lock only while no other
 * connection is open, the daemon's store included. So the store is closed after the board is made,
 * and the query is `boardSql` alone, on the store's file, as `board_sql` runs it.
 */
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ResolvedModel } from "../config.js";
import { statePaths } from "../paths.js";
import { BoardHub } from "./hub.js";
import { boardSql } from "./sql.js";
import { BoardStore } from "./store.js";

let root: string;
let file: string;
let board: number;
const open: DatabaseSync[] = [];

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "daemon-sql-busy-"));
  const paths = statePaths(join(root, "home"));
  await mkdir(paths.stateDir, { recursive: true });
  file = join(paths.stateDir, "daemon.db");
  const store = BoardStore.open(file);
  const hub = new BoardHub({
    store,
    paths,
    logMessage: () => {},
    resolveModel: (): ResolvedModel => ({ id: "fake/fake-model", provider: { id: "fake", url: "http://127.0.0.1:9" }, upstream: "fake-model" }),
  });
  const b = hub.create({ cwd: root });
  b.addMember({ handle: "w1", permission: "worker", owner: "lead" });
  for (const body of ["one", "two", "three"]) b.post({ author: "human", thread: "general", body, wake: [] });
  board = b.id;
  hub.closeAll();
  store.close();
});

afterEach(async () => {
  for (const db of open.splice(0)) if (db.isOpen) db.close();
  await rm(root, { recursive: true, force: true });
});

const count = (): ReturnType<typeof boardSql> => boardSql({ file, board, handle: "w1", query: "SELECT count(*) AS n FROM posts WHERE thread_slug = 'general'" });

/** Another connection that holds the database in exclusive locking mode, keeping every reader out. */
function hold(): DatabaseSync {
  const db = new DatabaseSync(file);
  open.push(db);
  db.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE");
  return db;
}

describe("board_sql on a busy database (F)", () => {
  it("answers beside a writer's lock held all through: in WAL mode it does not keep a reader out", async () => {
    const writer = new DatabaseSync(file);
    open.push(writer);
    writer.exec("BEGIN IMMEDIATE");
    // Held all through the query: had it kept the reader out, the answer would be EBUSY.
    expect(await count()).toEqual({ text: "n\n3\n(1 row)", isError: false });
    writer.exec("ROLLBACK");
  });

  it("waits for a lock that keeps it out and is let go after 200 ms, then answers", async () => {
    const lock = hold();
    const started = Date.now();
    const release = setTimeout(() => lock.close(), 200);
    try {
      const out = await count();
      expect(out).toEqual({ text: "n\n3\n(1 row)", isError: false });
      expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    } finally {
      clearTimeout(release);
    }
  });

  it("fails after 500 ms, saying the database was busy, while the lock is held longer", async () => {
    const lock = hold();
    const started = Date.now();
    const out = await count();
    const waited = Date.now() - started;
    lock.close();
    expect(out.isError).toBe(true);
    expect(out.text).toBe("EBUSY: the database was busy for 500 ms (database is locked); run the query again");
    expect(waited).toBeGreaterThanOrEqual(450);
    expect(waited).toBeLessThan(3000);
    // Let go, it answers again.
    expect(await count()).toEqual({ text: "n\n3\n(1 row)", isError: false });
  });
});
