/**
 * Talking to the daemon: calls over `POST /rpc`, live views over one WebSocket (`/ws`). The app holds
 * no truth of its own; it shows what the daemon sends.
 *
 * Each live view remembers the last seq it showed. When the WebSocket drops (the daemon restarts, the
 * laptop sleeps), the app reconnects and subscribes again from that seq, so there are no gaps and no
 * duplicates.
 */
import { invoke } from "@tauri-apps/api/core";

export interface Connection {
  url: string;
  token: string;
  e2e: boolean;
  e2e_cwd: string | null;
}

export function loadConnection(): Promise<Connection> {
  return invoke<Connection>("connection");
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

// ------------------------------------------------------------ the daemon's shapes (what the app reads)

export interface BoardInfo {
  id: number;
  cwd: string;
  title: string | null;
  head_seq: number;
  working: number;
  updated_ms: number;
  /** Put away: hidden in the list, its agents stopped, until restored. */
  archived?: boolean;
  /** `held`: the board has spent its budget, so no new run starts. Absent from an older daemon. */
  budget?: { limit_usd_micros: number; spent_usd_micros: number; held: boolean } | null;
  /** The recipe the board works by; null: none. Absent from an older daemon. */
  recipe?: string | null;
}

export interface MemberInfo {
  handle: string;
  permission: string;
  owner: string | null;
  driver: string | null;
  cwd: string;
  options: Record<string, unknown>;
  board_cursor: number;
  status: { state: string };
}

export interface ThreadInfo {
  id: number;
  slug: string;
  title: string | null;
  participants: "all" | string[];
  /** Put away once its workers are retired and nothing waits on the human; a post opens it again. */
  archived?: boolean;
}

export interface PostView {
  seq: number;
  thread: number;
  at_ms: number;
  author: string;
  kind: string;
  body: string;
  wake: string[];
  // The marks. Optional: a daemon older than them sends none.
  /** The post it answers. */
  reply_to?: number | null;
  /** In the board's dossier now. */
  pinned?: boolean;
  /** The earlier post it replaces. */
  supersedes?: number | null;
  /** The later post that replaced it. */
  superseded_by?: number | null;
}

export interface BoardGet {
  board: BoardInfo;
  threads: ThreadInfo[];
  members: MemberInfo[];
  posts: PostView[];
  /** The posts pinned now, oldest first, when `dossier: true` was asked of a daemon that knows it. */
  dossier?: PostView[];
}

/** One thing that waits for the human (`board.attention`): a post that woke them and has no answer, or a member on hold at a usage limit. */
export interface AttentionItem {
  board: number;
  title: string | null;
  kind: "post" | "hold";
  /** Who wrote the post, or who is on hold. */
  from: string;
  /** The post's thread, by slug; null for a hold. */
  thread: string | null;
  /** The post's seq, which `board.seen` takes as `through`. A hold cannot be marked seen. */
  seq: number;
  at_ms: number;
  text: string;
  /** For a hold: when the member goes on by itself; null when that is not known, or it is a post. */
  resumes_ms: number | null;
}

/** The sum of a member's runs, or of the board's, in the ledger. */
export interface LedgerTotals {
  runs: number;
  /** Model calls. */
  calls: number;
  /** Input tokens that were neither read from nor written to the cache. */
  input: number;
  cache_read: number;
  cache_write: number;
  output: number;
  cost_usd_micros: number;
  /** Time spent in runs; a run still going counts up to the read. */
  duration_ms: number;
}

/** One row's part of the usage report (`board.usage`): the ledger's sums without the time. Its runs are those with a model reply. */
export type UsageTotals = Omit<LedgerTotals, "duration_ms">;

/** Some model calls: their whole input (plain, read from the cache and written to it), and the part read from the cache. */
export interface UsageIdle {
  calls: number;
  input_side: number;
  cache_read: number;
  /** What these calls wrote to the cache. Absent from a daemon that does not say it yet. */
  cache_write?: number;
}

/** Where the tokens and the money went over every board (`board.usage`). */
export interface UsageReport {
  /** Only model replies recorded at or after this time are counted; null: all of them. */
  since_ms: number | null;
  /** Boards with a model reply in the report. */
  boards: number;
  total: UsageTotals;
  /** Costliest first, like `by_model`, `by_board` and `by_cause`. */
  by_driver: ({ driver: string } & UsageTotals)[];
  by_model: ({ model: string } & UsageTotals)[];
  by_board: ({ board: number; title: string | null } & UsageTotals)[];
  /** The daemon's local days (`YYYY-MM-DD`) that have a reply, oldest first. */
  by_day: ({ day: string } & UsageTotals)[];
  /** By what started the run. */
  by_cause: ({ cause: string } & UsageTotals)[];
  /** The model calls by the time since the same member's call before. */
  idle: { first: UsageIdle; within_5m: UsageIdle; within_1h: UsageIdle; over_1h: UsageIdle };
}

export interface LedgerRun {
  handle: string;
  run: number;
  started_ms: number;
  /** Null while the run is going. */
  duration_ms: number | null;
  cost_usd_micros: number;
  /** `done`, `aborted`, `error`, `interrupted`, `held` (stopped at a usage limit) or `running`. */
  outcome: string;
  error: string | null;
}

/** `board.cost`: where a board's tokens, money and time went. Only what the app shows of it. */
export interface BoardLedger {
  board: number;
  /** Every run, in the order they started. */
  runs: LedgerRun[];
  /** Each member that has run, with the sum of its runs. */
  members: (LedgerTotals & { handle: string; driver: string | null; model: string | null })[];
  /** `cost_unreported`: runs with tokens and no reported cost, which the total's cost leaves out. Absent from a daemon that does not say it yet. */
  total: LedgerTotals & { errors: number; interrupted: number; held: number; cost_unreported?: number };
}

/** A job of a board, from `job.list`: a command a member runs or ran. */
export interface JobView {
  id: number;
  owner: string;
  /** The command, cut at 1,000 characters by the daemon. */
  command: string;
  state: "running" | "ended";
  started_ms: number;
  /** How it ended; null while it runs. `ms`: how long it ran, null when that is not known. */
  end: { ended: string; exit_code: number | null; signal: string | null; stopped_by: string | null; reason: string | null; ms: number | null } | null;
}

/** `job.read`: the end of a job's log. `cut`: earlier output was left out. `log`: its file, null once it was removed. */
export interface JobLog {
  job: number;
  text: string;
  cut: boolean;
  log: string | null;
}

/** A post that `board.search` found. */
export interface SearchResult {
  board: number;
  board_title: string | null;
  seq: number;
  /** The thread's id, and its slug as it is now. */
  thread: number;
  thread_slug: string;
  author: string;
  at_ms: number;
  /** The post that replaced it, when one did. */
  superseded_by: number | null;
  /** One line of the body around the first match. */
  snippet: string;
  body: string;
}

/** An open later post, as `board.laters` lists it. */
export interface LaterInfo {
  board: number;
  later: number;
  slug: string;
  body: string;
  wake: string[];
  /** The time it is due at next. */
  due_ms: number;
  /** Null: it is posted once. */
  every_ms: number | null;
}

/** A member's worktree or branch that is still there, from `board.branches`. */
export interface BranchView {
  handle: string;
  retired: boolean;
  /** The repository's main folder. */
  repo: string;
  branch: string;
  /** What `branch` would be merged into: the branch the main worktree has checked out. */
  target: string;
  /** The worktree's folder; null when it is gone and only the branch is left. */
  path: string | null;
  /** Commits on `branch` that `target` does not have. */
  ahead: number;
  /** Files changed or new in the worktree and not committed. */
  uncommitted: number;
  /** What the worktree takes on disk; null when it is gone or was not measured. */
  bytes: number | null;
  /** The shell command that merges the branch; null when there is nothing to merge. */
  merge: string | null;
  /** What that merge would do; null when there is nothing to merge. A daemon older than the field does not give it. */
  merge_check?: MergeCheck | null;
  /** What the board's last check of the branches said of this one; null: it was not in it, or none ran. Absent from an older daemon. */
  check?: BranchCheck | null;
}

/** One branch's result of a check: the command exited 0 in its worktree (`passed`) or did not. */
export interface BranchCheck {
  command: string;
  at_ms: number;
  passed: boolean;
  /** `exited`, `timed_out`, `stopped`, `not_run`. */
  ended: string;
  exit_code: number | null;
  ms: number;
  /** The end of the command's output. */
  tail: string;
  /** Uncommitted files in the worktree when the command ran: a merge would not have them. */
  uncommitted: number;
  /** The branch has changed since: the result is not of what is there now. */
  stale: boolean;
}

/** `files` are the paths that would conflict, at most 20; `files_more` counts the rest. */
export type MergeCheck = { state: "clean" } | { state: "conflicts"; files: string[]; files_more: number } | { state: "unknown"; reason: string };

/** `board.changes`: what one member's branch and worktree hold that `target` does not. */
export interface BranchChanges {
  handle: string;
  branch: string;
  /** What the worktree has checked out when that is not `branch`: the commits and files are then the worktree's. */
  elsewhere: string | null;
  target: string;
  /** Newest first. The daemon cuts both lists and says how many more there are. */
  commits: { sha: string; subject: string; at_ms: number }[];
  commits_more: number;
  files: ChangedFile[];
  files_more: number;
}

export interface ChangedFile {
  path: string;
  /** The path it had before, of a renamed file. */
  from?: string;
  state: "added" | "changed" | "deleted" | "renamed";
  /** Line counts: both null for a binary file, `added` alone for an untracked file too large to count. */
  added: number | null;
  removed: number | null;
  committed: boolean;
  uncommitted: boolean;
}

/** `board.diff`: one of those files, from where the branch parted from `target` to what the worktree holds. */
export interface FileDiff {
  handle: string;
  branch: string;
  elsewhere: string | null;
  target: string;
  path: string;
  from?: string;
  state: ChangedFile["state"];
  /** `hunks` is then empty. */
  binary: boolean;
  hunks: { header: string; lines: { kind: "context" | "added" | "removed" | "note"; text: string }[] }[];
  /** The diff goes on after `hunks`; with none, the file is too large to show any of it. */
  cut: boolean;
}

/** A `board.event` or `trace.event` notification. */
export interface LiveNote {
  subscription: number;
  seq: number;
  at_ms: number;
  event: Record<string, unknown> & { type: string };
}

export type LinkState = "connecting" | "open" | "down";

interface Live {
  method: "board.subscribe" | "trace.subscribe";
  params: Record<string, unknown>;
  /** The last seq handed to `onNote`; a resubscribe starts after it. */
  after: number;
  onNote: (note: LiveNote) => void;
  serverId: number | null;
  closed: boolean;
}

export class Daemon {
  readonly #conn: Connection;
  #ws: WebSocket | null = null;
  #open = false;
  #nextId = 1;
  readonly #waiting = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  readonly #lives = new Set<Live>();
  readonly #byServerId = new Map<number, Live>();
  #retryMs = 500;
  #stopped = false;
  onLink: (state: LinkState) => void = () => {};

  constructor(conn: Connection) {
    this.#conn = conn;
  }

  /** One call over HTTP. Rejects with RpcError when the daemon refuses. */
  async call<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    const res = await fetch(`${this.#conn.url}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${this.#conn.token}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    });
    if (res.status === 401) throw new RpcError(401, "The daemon refused the token. Was its token file replaced? Restart the app.");
    const body = (await res.json()) as { result?: T; error?: { code: number; message: string } };
    if (body.error !== undefined) throw new RpcError(body.error.code, body.error.message);
    return body.result as T;
  }

  /** A live view: `onNote` gets every event after `after`, in order, once each, across reconnects. */
  live(method: Live["method"], params: Record<string, unknown>, after: number, onNote: (note: LiveNote) => void): { close(): void } {
    const live: Live = { method, params, after, onNote, serverId: null, closed: false };
    this.#lives.add(live);
    if (this.#open) void this.#subscribe(live);
    else this.#connect();
    return {
      close: () => {
        live.closed = true;
        this.#lives.delete(live);
        if (live.serverId !== null) {
          this.#byServerId.delete(live.serverId);
          if (this.#open) void this.#send("board.unsubscribe", { subscription: live.serverId }).catch(() => {});
        }
      },
    };
  }

  stop(): void {
    this.#stopped = true;
    this.#ws?.close();
  }

  /** Drops the live socket and connects again; every live view resumes from its last seq. */
  reconnect(): void {
    this.#ws?.close();
  }

  #connect(): void {
    if (this.#ws !== null || this.#stopped) return;
    this.onLink("connecting");
    const ws = new WebSocket(`${this.#conn.url.replace(/^http/, "ws")}/ws?token=${encodeURIComponent(this.#conn.token)}`);
    this.#ws = ws;
    ws.onopen = () => {
      void (async () => {
        try {
          await this.#send("initialize", { protocol: 1, client: { name: "daemon-app", version: "0.1.0" } });
          this.#open = true;
          this.#retryMs = 500;
          this.onLink("open");
          for (const live of this.#lives) await this.#subscribe(live);
        } catch {
          ws.close();
        }
      })();
    };
    ws.onmessage = (e) => this.#onMessage(String(e.data));
    ws.onclose = () => {
      this.#ws = null;
      this.#open = false;
      this.#byServerId.clear();
      for (const live of this.#lives) live.serverId = null;
      for (const w of this.#waiting.values()) w.reject(new Error("the connection to the daemon closed"));
      this.#waiting.clear();
      this.onLink("down");
      if (this.#stopped) return;
      // Reconnect while anything is live; calls use HTTP and need no socket.
      setTimeout(() => {
        if (this.#lives.size > 0) this.#connect();
      }, this.#retryMs);
      this.#retryMs = Math.min(this.#retryMs * 2, 5000);
    };
  }

  async #subscribe(live: Live): Promise<void> {
    try {
      const r = (await this.#send(live.method, { ...live.params, after_seq: live.after })) as { subscription: number };
      if (live.closed) {
        void this.#send("board.unsubscribe", { subscription: r.subscription }).catch(() => {});
        return;
      }
      live.serverId = r.subscription;
      this.#byServerId.set(r.subscription, live);
    } catch {
      // The socket dropped: the reconnect subscribes again.
    }
  }

  #send(method: string, params: Record<string, unknown>): Promise<unknown> {
    const ws = this.#ws;
    if (ws === null || ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error("not connected"));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  #onMessage(text: string): void {
    let m: { id?: number; result?: unknown; error?: { code: number; message: string }; method?: string; params?: unknown };
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.id !== undefined && m.id !== null) {
      const w = this.#waiting.get(m.id);
      if (w === undefined) return;
      this.#waiting.delete(m.id);
      if (m.error !== undefined) w.reject(new RpcError(m.error.code, m.error.message));
      else w.resolve(m.result);
      return;
    }
    if (m.method === "board.event" || m.method === "trace.event") {
      const note = m.params as LiveNote;
      const live = this.#byServerId.get(note.subscription);
      if (live === undefined || note.seq <= live.after) return; // gone, or already shown
      live.after = note.seq;
      live.onNote(note);
    }
  }
}
