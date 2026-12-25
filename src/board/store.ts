/**
 * The board store: one SQLite database (`node:sqlite`, WAL).
 *
 * Every durable board fact is a row of `board_events`, every private member fact a row of
 * `trace_events`. The relational tables (`boards`, `threads`, `members`, `posts`, `post_wakes`) are
 * projections, written in the same transaction as the event that changes them. Listeners hear of an
 * event only after its transaction has committed, so nobody ever sees a fact that is not on disk.
 *
 * Everything is synchronous: no other code runs between the commit and the listeners.
 */
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type StatementSync } from "node:sqlite";
import {
  ALL,
  BoardEventSchema,
  GENERAL_THREAD,
  HUMAN,
  MAIN_THREAD,
  TraceEventSchema,
  type BoardEnvelope,
  type BoardEvent,
  type BoardId,
  type BoardSeq,
  type Handle,
  type Participants,
  type TraceEnvelope,
  type TraceEvent,
} from "../proto/board.js";
import { searchPattern } from "./search.js";

export const SCHEMA_VERSION = 1;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS boards(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  cwd TEXT NOT NULL,
  project_root TEXT NOT NULL,
  title TEXT,
  head_seq INTEGER NOT NULL,
  created_ms INTEGER NOT NULL,
  updated_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS board_events(
  board INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  thread_id INTEGER,
  at_ms INTEGER NOT NULL,
  type TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY(board, seq)
);
CREATE TABLE IF NOT EXISTS threads(
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  id INTEGER NOT NULL,
  slug TEXT NOT NULL,
  title TEXT,
  created_by TEXT NOT NULL,
  participants_json TEXT NOT NULL,
  created_ms INTEGER NOT NULL,
  PRIMARY KEY(board_id, id)
);
CREATE TABLE IF NOT EXISTS members(
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  driver TEXT,
  permission TEXT NOT NULL,
  owner TEXT,
  cwd TEXT NOT NULL,
  options_json TEXT NOT NULL,
  joined_seq INTEGER NOT NULL,
  joined_ms INTEGER NOT NULL,
  board_cursor INTEGER NOT NULL,
  retired_at_ms INTEGER,
  retired_by TEXT,
  retired_reason TEXT,
  PRIMARY KEY(board_id, handle)
);
CREATE TABLE IF NOT EXISTS posts(
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  thread_id INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  author TEXT NOT NULL,
  kind TEXT NOT NULL,
  body TEXT NOT NULL,
  wake_json TEXT NOT NULL,
  refs_json TEXT NOT NULL,
  reply_to INTEGER,
  origin TEXT NOT NULL,
  PRIMARY KEY(board_id, seq)
);
CREATE TABLE IF NOT EXISTS post_wakes(
  board_id INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  seq INTEGER NOT NULL,
  handle TEXT NOT NULL,
  PRIMARY KEY(board_id, seq, handle)
);
CREATE TABLE IF NOT EXISTS trace_events(
  board INTEGER NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  handle TEXT NOT NULL,
  seq INTEGER NOT NULL,
  at_ms INTEGER NOT NULL,
  type TEXT NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY(board, handle, seq)
);
`;

export class StoreError extends Error {}

export interface BoardStoreOptions {
  /** SQLite `synchronous` in WAL mode. FULL (default) syncs every commit; NORMAL can lose the last commits on power loss, never on a process crash. */
  synchronous?: "FULL" | "NORMAL";
  now?: () => number;
}

export interface BoardRow {
  id: BoardId;
  cwd: string;
  project_root: string;
  title: string | null;
  head_seq: BoardSeq;
  created_ms: number;
  updated_ms: number;
}

/** A row of `posts` as `searchPosts` returns it. */
export interface FoundPost {
  board_id: BoardId;
  seq: BoardSeq;
  thread_id: number;
  at_ms: number;
  author: Handle;
  body: string;
}

type BoardListener = (env: BoardEnvelope) => void;
type TraceListener = (env: TraceEnvelope) => void;

function threadOf(event: BoardEvent): number | null {
  switch (event.type) {
    case "posted":
    case "thread_created":
    case "thread_participants_added":
    case "thread_archived":
    case "thread_reopened":
    case "thread_renamed":
      return event.thread;
    default:
      return null;
  }
}

function safeCall<T>(listeners: Set<(x: T) => void>, value: T): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener(value);
    } catch {
      // the fact is durable; a bad listener must not undo that or starve the others
    }
  }
}

export class BoardStore {
  readonly file: string;
  readonly #db: DatabaseSync;
  readonly #now: () => number;
  readonly #boardListeners = new Set<BoardListener>();
  readonly #traceListeners = new Set<TraceListener>();
  readonly #stmt: Record<string, StatementSync>;
  #closed = false;

  private constructor(file: string, db: DatabaseSync, now: () => number) {
    this.file = file;
    this.#db = db;
    this.#now = now;
    const p = (sql: string): StatementSync => db.prepare(sql);
    // The keys of the posts that match, newest first. The match is the last term: it reads the whole body.
    const found = (match: string): StatementSync =>
      p(
        `SELECT board_id, seq FROM posts WHERE board_id IN (SELECT value FROM json_each($boards)) AND ($author IS NULL OR author = $author) AND ($since IS NULL OR at_ms >= $since) AND ${match} ORDER BY at_ms DESC, board_id DESC, seq DESC`,
      );
    this.#stmt = {
      board: p("SELECT id, cwd, project_root, title, head_seq, created_ms, updated_ms FROM boards WHERE id = ?"),
      boards: p("SELECT id, cwd, project_root, title, head_seq, created_ms, updated_ms FROM boards ORDER BY id"),
      insertBoard: p("INSERT INTO boards(cwd, project_root, title, head_seq, created_ms, updated_ms) VALUES (?, ?, ?, 0, ?, ?)"),
      setHead: p("UPDATE boards SET head_seq = ?, updated_ms = ? WHERE id = ?"),
      insertEvent: p("INSERT INTO board_events(board, seq, thread_id, at_ms, type, json) VALUES (?, ?, ?, ?, ?, ?)"),
      readEvents: p("SELECT seq, at_ms, json FROM board_events WHERE board = ? AND seq > ? ORDER BY seq LIMIT ?"),
      insertThread: p(
        "INSERT INTO threads(board_id, id, slug, title, created_by, participants_json, created_ms) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ),
      threadParticipants: p("SELECT participants_json FROM threads WHERE board_id = ? AND id = ?"),
      setParticipants: p("UPDATE threads SET participants_json = ? WHERE board_id = ? AND id = ?"),
      setThreadTitle: p("UPDATE threads SET title = ? WHERE board_id = ? AND id = ?"),
      insertMember: p(
        "INSERT INTO members(board_id, handle, driver, permission, owner, cwd, options_json, joined_seq, joined_ms, board_cursor) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      retireMember: p(
        "UPDATE members SET retired_at_ms = ?, retired_by = ?, retired_reason = ? WHERE board_id = ? AND handle = ? AND retired_at_ms IS NULL",
      ),
      cursor: p("SELECT board_cursor FROM members WHERE board_id = ? AND handle = ?"),
      setCursor: p("UPDATE members SET board_cursor = ? WHERE board_id = ? AND handle = ?"),
      insertPost: p(
        "INSERT INTO posts(board_id, seq, thread_id, at_ms, author, kind, body, wake_json, refs_json, reply_to, origin) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ),
      insertWake: p("INSERT OR IGNORE INTO post_wakes(board_id, seq, handle) VALUES (?, ?, ?)"),
      searchLike: found("body LIKE $pattern ESCAPE '\\'"),
      searchGlob: found("body GLOB $pattern"),
      foundPost: p("SELECT board_id, seq, thread_id, at_ms, author, body FROM posts WHERE board_id = ? AND seq = ?"),
      traceHead: p("SELECT COALESCE(MAX(seq), 0) AS head FROM trace_events WHERE board = ? AND handle = ?"),
      lastSettle: p("SELECT at_ms, json FROM trace_events WHERE board = ? AND handle = ? AND type = 'run_settled' ORDER BY seq DESC LIMIT 1"),
      insertTrace: p("INSERT INTO trace_events(board, handle, seq, at_ms, type, json) VALUES (?, ?, ?, ?, ?, ?)"),
      readTrace: p("SELECT seq, at_ms, json FROM trace_events WHERE board = ? AND handle = ? AND seq > ? ORDER BY seq LIMIT ?"),
      readReplies: p(
        // `before_ms`: when the row before it was written, whatever its type (a seek in the primary key).
        `SELECT t.seq, t.at_ms, t.json,
           (SELECT p.at_ms FROM trace_events p WHERE p.board = t.board AND p.handle = t.handle AND p.seq < t.seq ORDER BY p.seq DESC LIMIT 1) AS before_ms
         FROM trace_events t
         WHERE t.board = ? AND t.handle = ? AND t.seq > ? AND t.type IN ('run_started', 'assistant_message', 'compacted') ORDER BY t.seq LIMIT ?`,
      ),
      readTraceSince: p("SELECT seq, at_ms, json FROM trace_events WHERE board = ? AND handle = ? AND at_ms >= ? ORDER BY seq"),
      runEdgeBefore: p(
        "SELECT seq, at_ms, type, json FROM trace_events WHERE board = ? AND handle = ? AND at_ms < ? AND type IN ('run_started', 'run_settled') ORDER BY seq DESC LIMIT 1",
      ),
    };
  }

  static open(file: string, options: BoardStoreOptions = {}): BoardStore {
    if (file !== ":memory:") mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const db = new DatabaseSync(file);
    try {
      db.exec("PRAGMA journal_mode = WAL");
      db.exec(`PRAGMA synchronous = ${options.synchronous ?? "FULL"}`);
      db.exec("PRAGMA foreign_keys = ON");
      db.exec("BEGIN IMMEDIATE");
      try {
        db.exec(SCHEMA);
        const row = db.prepare("SELECT value FROM meta WHERE key = 'schema'").get() as { value: string } | undefined;
        if (row === undefined) {
          db.prepare("INSERT INTO meta(key, value) VALUES ('schema', ?)").run(String(SCHEMA_VERSION));
        } else if (row.value !== String(SCHEMA_VERSION)) {
          throw new StoreError(
            `${file} has schema ${row.value}, this build needs ${SCHEMA_VERSION}; move the file aside to start fresh`,
          );
        }
        db.exec("COMMIT");
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    } catch (err) {
      db.close();
      throw err;
    }
    return new BoardStore(file, db, options.now ?? Date.now);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.#boardListeners.clear();
    this.#traceListeners.clear();
    this.#db.close();
  }

  // ------------------------------------------------------------ transactions

  #tx<T>(body: () => T): T {
    if (this.#closed) throw new StoreError("the board store is closed");
    this.#db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = body();
      this.#db.exec("COMMIT");
    } catch (err) {
      try {
        this.#db.exec("ROLLBACK");
      } catch {
        // the transaction is already gone
      }
      throw err;
    }
    return result;
  }

  // ------------------------------------------------------------ boards

  /** Creates a board and appends its `created` event. */
  createBoard(params: { cwd: string; project_root: string; title?: string | null }): BoardEnvelope {
    const at = this.#now();
    let id = 0;
    const [env] = this.#tx(() => {
      const info = this.#stmt["insertBoard"]!.run(params.cwd, params.project_root, params.title ?? null, at, at);
      id = Number(info.lastInsertRowid);
      return this.#appendIn(id, [
        { type: "created", cwd: params.cwd, project_root: params.project_root, title: params.title ?? null },
      ]);
    });
    safeCall(this.#boardListeners, env!);
    return env!;
  }

  board(id: BoardId): BoardRow | null {
    const row = this.#stmt["board"]!.get(id) as BoardRow | undefined;
    return row === undefined ? null : { ...row };
  }

  boards(): BoardRow[] {
    return (this.#stmt["boards"]!.all() as unknown as BoardRow[]).map((r) => ({ ...r }));
  }

  /** Appends `events` to the board's log in one transaction, with their projections. */
  appendBoard(board: BoardId, events: readonly BoardEvent[]): BoardEnvelope[] {
    if (events.length === 0) return [];
    const envs = this.#tx(() => this.#appendIn(board, events));
    for (const env of envs) safeCall(this.#boardListeners, env);
    return envs;
  }

  #appendIn(board: BoardId, events: readonly BoardEvent[]): BoardEnvelope[] {
    const row = this.board(board);
    if (row === null) throw new StoreError(`board ${board} not found`);
    let seq = row.head_seq;
    const at = this.#now();
    const out: BoardEnvelope[] = [];
    for (const event of events) {
      seq += 1;
      this.#stmt["insertEvent"]!.run(board, seq, threadOf(event), at, event.type, JSON.stringify(event));
      this.#project(board, seq, at, event);
      out.push({ board, seq, at_ms: at, event });
    }
    this.#stmt["setHead"]!.run(seq, at, board);
    return out;
  }

  #project(board: BoardId, seq: BoardSeq, at: number, event: BoardEvent): void {
    const s = this.#stmt;
    switch (event.type) {
      case "created":
        s["insertThread"]!.run(board, MAIN_THREAD, "main", null, HUMAN, JSON.stringify([HUMAN]), at);
        s["insertThread"]!.run(board, GENERAL_THREAD, "general", null, HUMAN, JSON.stringify(ALL), at);
        break;
      case "thread_created":
        s["insertThread"]!.run(
          board,
          event.thread,
          event.slug,
          event.title ?? null,
          event.created_by,
          JSON.stringify(event.participants),
          at,
        );
        break;
      case "thread_participants_added":
        this.#addParticipants(board, event.thread, event.handles);
        break;
      case "thread_renamed":
        s["setThreadTitle"]!.run(event.title, board, event.thread);
        break;
      case "member_added":
        s["insertMember"]!.run(
          board,
          event.handle,
          event.driver ?? null,
          event.permission,
          event.owner ?? null,
          event.cwd,
          JSON.stringify(event.options ?? {}),
          seq,
          at,
          seq,
        );
        break;
      case "member_retired":
        s["retireMember"]!.run(at, event.by, event.reason, board, event.handle);
        break;
      case "posted":
        s["insertPost"]!.run(
          board,
          seq,
          event.thread,
          at,
          event.author,
          event.kind,
          event.body,
          JSON.stringify(event.wake),
          JSON.stringify(event.refs),
          event.reply_to ?? null,
          event.origin,
        );
        for (const h of event.wake) s["insertWake"]!.run(board, seq, h);
        this.#addParticipants(
          board,
          event.thread,
          event.wake.filter((h) => h !== ALL),
        );
        break;
    }
  }

  /** The fold's rule (`BoardFold`): each handle not yet on an explicit list, never `human`, who is in every thread. */
  #addParticipants(board: BoardId, thread: number, handles: readonly Handle[]): void {
    const adding = handles.filter((h) => h !== HUMAN);
    if (adding.length === 0) return;
    const row = this.#stmt["threadParticipants"]!.get(board, thread) as { participants_json: string } | undefined;
    if (row === undefined) return;
    const current = JSON.parse(row.participants_json) as Participants;
    if (current === ALL) return;
    let changed = false;
    for (const h of adding) {
      if (!current.includes(h)) {
        current.push(h);
        changed = true;
      }
    }
    if (changed) this.#stmt["setParticipants"]!.run(JSON.stringify(current), board, thread);
  }

  /** Stored envelopes with `seq > after`, ascending, as raw objects (unknown fields kept). */
  readBoard(board: BoardId, after: BoardSeq, limit = 500): Record<string, unknown>[] {
    const rows = this.#stmt["readEvents"]!.all(board, Math.max(0, after), Math.max(0, limit)) as {
      seq: number;
      at_ms: number;
      json: string;
    }[];
    return rows.map((r) => ({ board, seq: r.seq, at_ms: r.at_ms, event: JSON.parse(r.json) as unknown }));
  }

  /** Every known event of the board, in order. An event of a type this build does not know is skipped. */
  boardEnvelopes(board: BoardId): BoardEnvelope[] {
    const out: BoardEnvelope[] = [];
    let after = 0;
    for (;;) {
      const page = this.readBoard(board, after, 1000);
      if (page.length === 0) return out;
      for (const raw of page) {
        after = raw["seq"] as number;
        const parsed = BoardEventSchema.safeParse(raw["event"]);
        if (parsed.success) out.push({ board, seq: after, at_ms: raw["at_ms"] as number, event: parsed.data });
      }
    }
  }

  onBoardAppend(listener: BoardListener): () => void {
    const entry: BoardListener = (env) => listener(env);
    this.#boardListeners.add(entry);
    return () => {
      this.#boardListeners.delete(entry);
    };
  }

  // ------------------------------------------------------------ search

  /**
   * The posts of `boards` whose body contains `text`, newest first: the first `limit` of them, and
   * how many match in all. `author` and `sinceMs` narrow it. The text reaches SQLite only as a bound
   * pattern with its wildcards made literal (`searchPattern`), never as SQL.
   *
   * It reads every post of those boards once, in the daemon's own thread, and keeps only the keys of
   * the matches; the posts it returns are then read whole.
   */
  searchPosts(params: { text: string; boards: readonly BoardId[]; author?: Handle; sinceMs?: number; limit: number }): { posts: FoundPost[]; total: number } {
    const { op, pattern } = searchPattern(params.text);
    const keys = this.#stmt[op === "LIKE" ? "searchLike" : "searchGlob"]!.all({
      $boards: JSON.stringify(params.boards),
      $author: params.author ?? null,
      $since: params.sinceMs ?? null,
      $pattern: pattern,
    }) as { board_id: number; seq: number }[];
    const posts = keys.slice(0, Math.max(0, params.limit)).map((k) => ({ ...(this.#stmt["foundPost"]!.get(k.board_id, k.seq) as unknown as FoundPost) }));
    return { posts, total: keys.length };
  }

  // ------------------------------------------------------------ members' cursors

  cursor(board: BoardId, handle: Handle): BoardSeq {
    const row = this.#stmt["cursor"]!.get(board, handle) as { board_cursor: number } | undefined;
    return row?.board_cursor ?? 0;
  }

  // ------------------------------------------------------------ traces

  /**
   * Appends one event to a member's trace. With `cursor`, the member's board cursor moves to it in the
   * same transaction, so a settled run and the cursor it consumed can never disagree after a crash.
   */
  appendTrace(board: BoardId, handle: Handle, event: TraceEvent, options: { cursor?: BoardSeq } = {}): TraceEnvelope {
    const at = this.#now();
    const env = this.#tx(() => {
      const head = (this.#stmt["traceHead"]!.get(board, handle) as { head: number }).head;
      const seq = head + 1;
      this.#stmt["insertTrace"]!.run(board, handle, seq, at, event.type, JSON.stringify(event));
      if (options.cursor !== undefined) this.#stmt["setCursor"]!.run(options.cursor, board, handle);
      return { board, handle, seq, at_ms: at, event } satisfies TraceEnvelope;
    });
    safeCall(this.#traceListeners, env);
    return env;
  }

  readTrace(board: BoardId, handle: Handle, after: number, limit = 500): Record<string, unknown>[] {
    const rows = this.#stmt["readTrace"]!.all(board, handle, Math.max(0, after), Math.max(0, limit)) as {
      seq: number;
      at_ms: number;
      json: string;
    }[];
    return rows.map((r) => ({ board, handle, seq: r.seq, at_ms: r.at_ms, event: JSON.parse(r.json) as unknown }));
  }

  traceEnvelopes(board: BoardId, handle: Handle): TraceEnvelope[] {
    const out: TraceEnvelope[] = [];
    let after = 0;
    for (;;) {
      const page = this.readTrace(board, handle, after, 1000);
      if (page.length === 0) return out;
      for (const raw of page) {
        after = raw["seq"] as number;
        const parsed = TraceEventSchema.safeParse(raw["event"]);
        if (parsed.success) out.push({ board, handle, seq: after, at_ms: raw["at_ms"] as number, event: parsed.data });
      }
    }
  }

  /**
   * The rows of a member's trace that say what its model calls cost: its runs' starts and its
   * model's replies, in order. The tool results, which are most of a trace, are not read. Each row
   * says when the row before it in the whole trace was written (`before_ms`; null for the first):
   * about then the reply's request went out.
   */
  replyEnvelopes(board: BoardId, handle: Handle): (TraceEnvelope & { before_ms: number | null })[] {
    const out: (TraceEnvelope & { before_ms: number | null })[] = [];
    let after = 0;
    for (;;) {
      const page = this.#stmt["readReplies"]!.all(board, handle, after, 1000) as { seq: number; at_ms: number; json: string; before_ms: number | null }[];
      if (page.length === 0) return out;
      for (const row of page) {
        after = row.seq;
        const parsed = TraceEventSchema.safeParse(JSON.parse(row.json));
        if (parsed.success) out.push({ board, handle, seq: row.seq, at_ms: row.at_ms, before_ms: row.before_ms, event: parsed.data });
      }
    }
  }

  /**
   * A member's trace from `sinceMs` on: the rows written at or after it, in order, and before them
   * the `run_started` of the run that was open then, when one was, so that each row has its run
   * (`traceSince` in `recap.ts` cuts a whole trace the same way). Only these rows are parsed: of a
   * long trace the rest costs a look at its times.
   */
  traceSince(board: BoardId, handle: Handle, sinceMs: number): TraceEnvelope[] {
    type Row = { seq: number; at_ms: number; json: string };
    const out: TraceEnvelope[] = [];
    const add = (r: Row): void => {
      const parsed = TraceEventSchema.safeParse(JSON.parse(r.json) as unknown);
      if (parsed.success) out.push({ board, handle, seq: r.seq, at_ms: r.at_ms, event: parsed.data });
    };
    const edge = this.#stmt["runEdgeBefore"]!.get(board, handle, sinceMs) as (Row & { type: string }) | undefined;
    if (edge !== undefined && edge.type === "run_started") add(edge);
    for (const r of this.#stmt["readTraceSince"]!.all(board, handle, sinceMs) as Row[]) add(r);
    return out;
  }

  traceHead(board: BoardId, handle: Handle): number {
    return (this.#stmt["traceHead"]!.get(board, handle) as { head: number }).head;
  }

  /**
   * The last `run_settled` of a member's trace and when it was written; null: no run of it has
   * ended. It reads that one row, found from the trace's end, and not the trace.
   */
  lastSettle(board: BoardId, handle: Handle): { at_ms: number; event: Extract<TraceEvent, { type: "run_settled" }> } | null {
    const row = this.#stmt["lastSettle"]!.get(board, handle) as { at_ms: number; json: string } | undefined;
    if (row === undefined) return null;
    const parsed = TraceEventSchema.safeParse(JSON.parse(row.json));
    return parsed.success && parsed.data.type === "run_settled" ? { at_ms: row.at_ms, event: parsed.data } : null;
  }

  onTraceAppend(listener: TraceListener): () => void {
    const entry: TraceListener = (env) => listener(env);
    this.#traceListeners.add(entry);
    return () => {
      this.#traceListeners.delete(entry);
    };
  }
}
