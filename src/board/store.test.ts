import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { BoardEnvelope } from "../proto/board.js";
import { BoardFold } from "./fold.js";
import { BoardStore, StoreError } from "./store.js";

let root: string;
let file: string;
let store: BoardStore;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "board-store-"));
  file = join(root, "daemon.db");
  store = BoardStore.open(file);
});

afterEach(async () => {
  store.close();
  await rm(root, { recursive: true, force: true });
});

function newBoard(): number {
  return store.createBoard({ cwd: "/w", project_root: "/w" }).board;
}

describe("BoardStore", () => {
  it("gives each board its own gapless seq starting at 1", () => {
    const a = newBoard();
    const b = newBoard();
    const envs = store.appendBoard(a, [
      { type: "member_added", handle: "lead", permission: "orchestrator", cwd: "/w", options: {} },
      { type: "posted", thread: 1, author: "human", kind: "chat", body: "hi", wake: ["lead"], refs: [], origin: "explicit" },
    ]);
    expect(envs.map((e) => e.seq)).toEqual([2, 3]);
    expect(store.board(a)?.head_seq).toBe(3);
    expect(store.board(b)?.head_seq).toBe(1);
    expect(store.boardEnvelopes(a).map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it("writes projections in the same transaction as the event", () => {
    const a = newBoard();
    store.appendBoard(a, [
      { type: "member_added", handle: "lead", permission: "orchestrator", cwd: "/w", options: { model: "m" } },
      { type: "posted", thread: 2, author: "human", kind: "chat", body: "go", wake: ["lead"], refs: [], origin: "explicit" },
    ]);
    store.close();
    const db = new DatabaseSync(file);
    try {
      expect(db.prepare("SELECT slug FROM threads WHERE board_id = ? ORDER BY id").all(a)).toEqual([
        { slug: "main" },
        { slug: "general" },
      ]);
      expect(db.prepare("SELECT handle, board_cursor FROM members WHERE board_id = ?").all(a)).toEqual([
        { handle: "lead", board_cursor: 2 },
      ]);
      expect(db.prepare("SELECT seq, body FROM posts WHERE board_id = ?").all(a)).toEqual([{ seq: 3, body: "go" }]);
      expect(db.prepare("SELECT handle FROM post_wakes WHERE board_id = ?").all(a)).toEqual([{ handle: "lead" }]);
    } finally {
      db.close();
    }
    store = BoardStore.open(file);
  });

  it("adds woken handles to an explicit thread's participants", () => {
    const a = newBoard();
    store.appendBoard(a, [
      { type: "member_added", handle: "w1", permission: "worker", cwd: "/w", options: {} },
      { type: "posted", thread: 1, author: "human", kind: "chat", body: "x", wake: ["w1"], refs: [], origin: "explicit" },
    ]);
    store.close();
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT participants_json FROM threads WHERE board_id = ? AND id = 1").get(a) as {
      participants_json: string;
    };
    db.close();
    expect(JSON.parse(row.participants_json)).toEqual(["human", "w1"]);
    store = BoardStore.open(file);
  });

  it("T-G2. never lists human as a topic thread's participant, in the fold or in participants_json: not for a post that wakes it, nor for a thread_participants_added that names it; human still takes part in every thread", () => {
    const a = newBoard();
    store.appendBoard(a, [
      { type: "member_added", handle: "lead", permission: "orchestrator", cwd: "/w", options: {} },
      { type: "member_added", handle: "w1", permission: "worker", owner: "lead", cwd: "/w", options: {} },
      { type: "member_added", handle: "w2", permission: "worker", owner: "lead", cwd: "/w", options: {} },
      { type: "thread_created", thread: 3, slug: "auth", title: null, created_by: "lead", participants: ["lead"] },
      { type: "posted", thread: 3, author: "lead", kind: "chat", body: "look", wake: ["human", "w1"], refs: [], origin: "explicit" },
      { type: "thread_participants_added", thread: 3, handles: ["human", "w2"] },
    ]);
    // The fold, rebuilt from the board's log as a loaded board's is.
    const fold = new BoardFold(a);
    for (const env of store.boardEnvelopes(a)) fold.apply(env);
    store.close();
    const db = new DatabaseSync(file);
    const row = db.prepare("SELECT participants_json FROM threads WHERE board_id = ? AND id = 3").get(a) as { participants_json: string };
    db.close();
    store = BoardStore.open(file);
    expect({ fold: fold.threads.get(3)?.participants, store: JSON.parse(row.participants_json) as unknown }).toEqual({ fold: ["lead", "w1", "w2"], store: ["lead", "w1", "w2"] });
    expect(fold.wasParticipant(3, "human", fold.head)).toBe(true);
    expect(fold.participates(3, "w1")).toBe(true);
    // #main was created with human on its list, and keeps it.
    expect(fold.threads.get(1)?.participants).toEqual(["human"]);
  });

  it("tells listeners only after the commit, and survives a throwing listener", () => {
    const a = newBoard();
    const seen: number[] = [];
    store.onBoardAppend(() => {
      throw new Error("bad listener");
    });
    store.onBoardAppend((env: BoardEnvelope) => {
      // A second connection sees the row: the transaction has committed.
      const db = new DatabaseSync(file);
      const row = db.prepare("SELECT seq FROM board_events WHERE board = ? AND seq = ?").get(env.board, env.seq);
      db.close();
      if (row !== undefined) seen.push(env.seq);
    });
    store.appendBoard(a, [{ type: "member_added", handle: "x", permission: "worker", cwd: "/w", options: {} }]);
    expect(seen).toEqual([2]);
  });

  it("rolls back every event of a batch when one fails", () => {
    const a = newBoard();
    store.appendBoard(a, [{ type: "member_added", handle: "x", permission: "worker", cwd: "/w", options: {} }]);
    expect(() =>
      store.appendBoard(a, [
        { type: "posted", thread: 2, author: "x", kind: "chat", body: "first", wake: [], refs: [], origin: "explicit" },
        // the same handle again violates the members primary key
        { type: "member_added", handle: "x", permission: "worker", cwd: "/w", options: {} },
      ]),
    ).toThrow();
    expect(store.board(a)?.head_seq).toBe(2);
    expect(store.boardEnvelopes(a)).toHaveLength(2);
  });

  it("keeps the events, traces and cursors across a reopen", () => {
    const a = newBoard();
    store.appendBoard(a, [{ type: "member_added", handle: "lead", permission: "orchestrator", cwd: "/w", options: {} }]);
    store.appendTrace(a, "lead", { type: "run_started", run: 1, from_board_seq: 2, to_board_seq: 2, trigger: { kind: "notified", seq: 2, from: "human" } });
    store.appendTrace(a, "lead", { type: "run_settled", run: 1, reason: "done", cursor: 2 }, { cursor: 2 });
    store.close();
    store = BoardStore.open(file);
    expect(store.boardEnvelopes(a)).toHaveLength(2);
    expect(store.traceEnvelopes(a, "lead").map((t) => t.event.type)).toEqual(["run_started", "run_settled"]);
    expect(store.cursor(a, "lead")).toBe(2);
    expect(store.traceHead(a, "lead")).toBe(2);
  });

  it("keeps an event of a type this build does not know in the raw read, and skips it in the fold input", () => {
    const a = newBoard();
    store.close();
    const db = new DatabaseSync(file);
    db.prepare("INSERT INTO board_events(board, seq, thread_id, at_ms, type, json) VALUES (?, 2, NULL, 1, 'future', ?)").run(
      a,
      JSON.stringify({ type: "future", extra: 1 }),
    );
    db.prepare("UPDATE boards SET head_seq = 2 WHERE id = ?").run(a);
    db.close();
    store = BoardStore.open(file);
    expect(store.readBoard(a, 1)).toEqual([{ board: a, seq: 2, at_ms: 1, event: { type: "future", extra: 1 } }]);
    expect(store.boardEnvelopes(a).map((e) => e.seq)).toEqual([1]);
  });

  it("refuses a database of another schema version and leaves it as it is", () => {
    store.close();
    const db = new DatabaseSync(file);
    db.prepare("UPDATE meta SET value = '99' WHERE key = 'schema'").run();
    db.close();
    expect(() => BoardStore.open(file)).toThrow(StoreError);
    const check = new DatabaseSync(file);
    expect(check.prepare("SELECT value FROM meta WHERE key = 'schema'").get()).toEqual({ value: "99" });
    check.close();
    // put it back so afterEach can close a store
    const fix = new DatabaseSync(file);
    fix.prepare("UPDATE meta SET value = '1' WHERE key = 'schema'").run();
    fix.close();
    store = BoardStore.open(file);
  });
});
