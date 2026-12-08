/**
 * `board_sql`: read-only SQL over one board, for an agent that wants to ask "did I already answer
 * this?" or "who woke whom about the tests?" without paging through posts.
 *
 * Each query runs in a worker thread with its own read-only connection, so a slow query can be cut
 * off without blocking the daemon. That connection sees only TEMP views limited to the member's board,
 * and an authorizer refuses everything else: direct table reads, PRAGMA, ATTACH, and any write.
 * The connection waits up to `SQL_BUSY_MS` for a database another connection holds.
 */
import { Worker } from "node:worker_threads";

/** Most rows returned; the reply says when there were more. */
export const SQL_MAX_ROWS = 200;
/** A query running longer than this is stopped. */
export const SQL_TIMEOUT_MS = 5000;
/**
 * How long a query waits for the database while another connection holds a lock that keeps it out;
 * then it fails as busy. In WAL mode a writer does not keep a reader out, so this is rare.
 */
export const SQL_BUSY_MS = 500;
/** SQLite's result code for a database another connection holds (its extended codes share the low byte). */
const SQLITE_BUSY = 5;
/** A longer cell is cut, so one big json or body cannot fill the result. */
const CELL_MAX = 300;

export interface SqlOptions {
  /** The database file (never ":memory:": the worker opens its own connection). */
  file: string;
  board: number;
  handle: string;
  query: string;
  signal?: AbortSignal;
  timeoutMs?: number;
  maxRows?: number;
}

export interface SqlOutcome {
  text: string;
  isError: boolean;
}

/** The views an agent can query, with their columns, for the tool description. */
export const SQL_VIEWS: Record<string, string> = {
  posts: "seq, thread, thread_slug, author, kind, body, wake (JSON array), reply_to, at_ms",
  threads: "id, slug, title, created_by, participants (JSON)",
  members: "handle, permission, owner, driver, options (JSON), joined_seq, board_cursor, retired_reason, retired_by",
  wakes: "seq, handle (one row per handle a post woke)",
  events: "seq, type, thread, json, at_ms (every board event)",
  my_trace: "seq, type, json, at_ms (your own private trace)",
};

/** Runs in the worker. Plain JavaScript, since it is evaluated as a string. */
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync, constants: C } = require("node:sqlite");
const { file, board, handle, query, maxRows, cellMax, busyMs } = workerData;
const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
try {
  const db = new DatabaseSync(file, { readOnly: true, timeout: busyMs });
  const B = Number(board);
  db.exec([
    "CREATE TEMP VIEW posts AS SELECT p.seq, p.thread_id AS thread, t.slug AS thread_slug, p.author, p.kind, p.body, p.wake_json AS wake, p.reply_to, p.at_ms FROM main.posts p JOIN main.threads t ON t.board_id = p.board_id AND t.id = p.thread_id WHERE p.board_id = " + B,
    "CREATE TEMP VIEW threads AS SELECT id, slug, title, created_by, participants_json AS participants FROM main.threads WHERE board_id = " + B,
    "CREATE TEMP VIEW members AS SELECT handle, permission, owner, driver, options_json AS options, joined_seq, board_cursor, retired_reason, retired_by FROM main.members WHERE board_id = " + B,
    "CREATE TEMP VIEW wakes AS SELECT seq, handle FROM main.post_wakes WHERE board_id = " + B,
    "CREATE TEMP VIEW events AS SELECT seq, type, thread_id AS thread, json, at_ms FROM main.board_events WHERE board = " + B,
    "CREATE TEMP VIEW my_trace AS SELECT seq, type, json, at_ms FROM main.trace_events WHERE board = " + B + " AND handle = " + q(handle),
  ].join(";\n"));
  // From here on: SELECT only, reading main tables only through the views above.
  db.setAuthorizer((code, a1, a2, dbName, view) => {
    if (code === C.SQLITE_SELECT || code === C.SQLITE_FUNCTION || code === C.SQLITE_RECURSIVE) return C.SQLITE_OK;
    // The real tables live in "main": readable only through a view. A WITH table has no database.
    if (code === C.SQLITE_READ) return view || dbName !== "main" ? C.SQLITE_OK : C.SQLITE_DENY;
    return C.SQLITE_DENY;
  });
  const stmt = db.prepare(query);
  const columns = stmt.columns().map((c) => c.name);
  const rows = [];
  let more = false;
  for (const row of stmt.iterate()) {
    if (rows.length >= maxRows) { more = true; break; }
    rows.push(columns.map((c) => {
      const v = row[c];
      if (v === null || v === undefined) return "NULL";
      if (v instanceof Uint8Array) return "<blob " + v.length + " bytes>";
      let s = String(v).replace(/\r?\n/g, "\\n").replace(/\|/g, "\\|");
      if (s.length > cellMax) s = s.slice(0, cellMax) + "…";
      return s;
    }));
  }
  parentPort.postMessage({ ok: true, columns, rows, more });
} catch (err) {
  parentPort.postMessage({ ok: false, message: err && err.message ? err.message : String(err), errcode: err && typeof err.errcode === "number" ? err.errcode : null });
}
`;

function render(columns: string[], rows: string[][], more: boolean, maxRows: number): string {
  if (columns.length === 0) return "(the statement returned no columns)";
  const lines = [columns.join(" | ")];
  for (const r of rows) lines.push(r.join(" | "));
  const count = more ? `first ${maxRows} rows; there are more: add a LIMIT or a narrower WHERE` : `${rows.length} row${rows.length === 1 ? "" : "s"}`;
  return `${lines.join("\n")}\n(${count})`;
}

/** Runs one read-only query over a board. Never rejects: every failure is a result the agent can read. */
export function boardSql(o: SqlOptions): Promise<SqlOutcome> {
  const maxRows = o.maxRows ?? SQL_MAX_ROWS;
  const timeoutMs = o.timeoutMs ?? SQL_TIMEOUT_MS;
  if (o.query.trim() === "") return Promise.resolve({ text: "EINVALID: the query is empty", isError: true });
  if (o.signal?.aborted) return Promise.resolve({ text: "EINTERRUPTED: the run was stopped", isError: true });

  return new Promise((resolve) => {
    const worker = new Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { file: o.file, board: o.board, handle: o.handle, query: o.query, maxRows, cellMax: CELL_MAX, busyMs: SQL_BUSY_MS },
    });
    let done = false;
    const finish = (out: SqlOutcome): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      void worker.terminate();
      resolve(out);
    };
    const timer = setTimeout(
      () => finish({ text: `ETIMEOUT: the query ran longer than ${timeoutMs / 1000} s and was stopped; narrow it or add a LIMIT`, isError: true }),
      timeoutMs,
    );
    const onAbort = (): void => finish({ text: "EINTERRUPTED: the run was stopped", isError: true });
    o.signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (m: { ok: true; columns: string[]; rows: string[][]; more: boolean } | { ok: false; message: string; errcode: number | null }) => {
      if (m.ok) finish({ text: render(m.columns, m.rows, m.more, maxRows), isError: false });
      else if (m.errcode !== null && (m.errcode & 0xff) === SQLITE_BUSY) {
        finish({ text: `EBUSY: the database was busy for ${SQL_BUSY_MS} ms (${m.message}); run the query again`, isError: true });
      } else {
        const refused = /not authorized|prohibited/i.test(m.message);
        const hint = refused ? ` (only SELECT over the views ${Object.keys(SQL_VIEWS).join(", ")} is allowed)` : "";
        finish({ text: `${refused ? "EPERM" : "ESQL"}: ${m.message}${hint}`, isError: true });
      }
    });
    worker.on("error", (err: unknown) => finish({ text: `EINTERNAL: ${err instanceof Error ? err.message : String(err)}`, isError: true }));
    worker.on("exit", () => finish({ text: "EINTERNAL: the query worker exited without an answer", isError: true }));
  });
}
