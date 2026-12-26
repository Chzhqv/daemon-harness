/**
 * The daemon's RPC method handler (SPEC section 4). One instance serves every connection; the only
 * per-connection state is whether it has initialized and its subscriptions.
 *
 * A closing connection drops its subscriptions and nothing else: no thread and no run is touched.
 */
import { code, methods, notify, PROTOCOL, type MethodName } from "../proto/rpc.js";
import { RpcError } from "../rpc/error.js";
import type { Connection, RequestContext, RpcHandler } from "../rpc/server.js";
import { BoardError, type BoardRuntime } from "../board/board.js";
import { boardTool, threadTool } from "../board/member.js";
import type { BoardHub } from "../board/hub.js";
import type { BoardStore } from "../board/store.js";
import { LogPump } from "../board/subscription.js";
import { HUMAN, MAIN_THREAD, type Recipe } from "../proto/board.js";
import type { KeepAwakeState } from "./power.js";
import { InvalidCwd, ThreadLoadError, ThreadNotFound, ThreadRegistry, UnknownModel } from "./registry.js";
import { Subscription } from "./subscription.js";

export interface DaemonControl {
  readonly info: { version: string; build: string; pid: number; started_ms: number };
  readonly connections: number;
  readonly stopping: boolean;
  /** What `[power] keep_awake` does now. Absent in tests without it: reported as off. */
  readonly keepAwake?: KeepAwakeState;
  /**
   * Stops the daemon. With reason "upgrade" it first waits for the members in a run, unless `force`,
   * and then starts again in the same process; with "restart" it does not wait. Both leave the note
   * of what they cut for the next daemon. The first call decides: a later one waits for it.
   */
  shutdown(reason: string | null, force?: boolean): void;
}

export interface DaemonHandlerOptions {
  registry: ThreadRegistry;
  control: DaemonControl;
  /** Boards; absent in tests that only exercise threads. */
  boards?: { hub: BoardHub; store: BoardStore };
}

interface ConnectionState {
  initialized: boolean;
  readonly subscriptions: Map<number, { stop(): void }>;
}

/** Process-wide, so a subscription id is unique across connections. */
let nextSubscriptionId = 1;

function mapError(err: unknown): unknown {
  if (err instanceof RpcError) return err;
  if (err instanceof ThreadNotFound) return new RpcError(code.THREAD_NOT_FOUND, err.message);
  if (err instanceof UnknownModel) return new RpcError(code.UNKNOWN_MODEL, err.message);
  if (err instanceof InvalidCwd) return new RpcError(code.INVALID_PARAMS, err.message);
  if (err instanceof ThreadLoadError) return new RpcError(code.INTERNAL, err.message);
  if (err instanceof BoardError) {
    return new RpcError(err.code === "ENOTFOUND" ? code.BOARD_NOT_FOUND : code.REFUSED, `${err.code}: ${err.message}`);
  }
  return err;
}

function isMethod(name: string): name is MethodName {
  return Object.hasOwn(methods, name);
}

export class DaemonHandler implements RpcHandler {
  readonly #registry: ThreadRegistry;
  readonly #control: DaemonControl;
  readonly #boards: { hub: BoardHub; store: BoardStore } | null;
  readonly #states = new Map<Connection, ConnectionState>();

  constructor(options: DaemonHandlerOptions) {
    this.#registry = options.registry;
    this.#control = options.control;
    this.#boards = options.boards ?? null;
  }

  get #hub(): BoardHub {
    if (this.#boards === null) throw new RpcError(code.METHOD_NOT_FOUND, "this daemon has no boards");
    return this.#boards.hub;
  }

  async call(context: RequestContext, method: string, params: unknown): Promise<unknown> {
    try {
      return await this.#dispatch(context, method, params);
    } catch (err) {
      throw mapError(err);
    }
  }

  closed(connection: Connection): void {
    const state = this.#states.get(connection);
    this.#states.delete(connection);
    if (state === undefined) return;
    for (const subscription of state.subscriptions.values()) subscription.stop();
    state.subscriptions.clear();
  }

  #state(connection: Connection): ConnectionState {
    let state = this.#states.get(connection);
    if (state === undefined) {
      state = { initialized: false, subscriptions: new Map() };
      this.#states.set(connection, state);
    }
    return state;
  }

  async #dispatch(context: RequestContext, method: string, rawParams: unknown): Promise<unknown> {
    const connection = context.connection;
    if (connection.isClosed) throw new RpcError(code.INTERNAL, "connection closed");
    const state = this.#state(connection);
    if (method !== "initialize" && !state.initialized) {
      throw new RpcError(code.HANDSHAKE, "call initialize first");
    }
    if (!isMethod(method)) throw new RpcError(code.METHOD_NOT_FOUND, `method not found: ${method}`);
    // A member token may only act as its member; member.tool needs one, since it says who acts.
    const principal = context.principal;
    const asMember = method === "member.tool";
    if (principal !== undefined && method !== "initialize" && !asMember) {
      throw new RpcError(code.REFUSED, `EPERM: a member token can only call member.tool, not ${method}`);
    }
    if (principal === undefined && asMember) {
      throw new RpcError(code.REFUSED, `EPERM: ${method} needs a member token (DAEMON_TOKEN inside a run)`);
    }

    const parsed = methods[method].params.safeParse(rawParams ?? undefined);
    if (!parsed.success) {
      throw new RpcError(code.INVALID_PARAMS, `invalid params for ${method}: ${parsed.error.message}`);
    }
    const params = parsed.data as Record<string, unknown>;

    switch (method) {
      case "initialize": {
        const protocol = params["protocol"];
        if (protocol !== PROTOCOL) {
          throw new RpcError(code.HANDSHAKE, `protocol ${String(protocol)} not supported`);
        }
        state.initialized = true;
        return { protocol: PROTOCOL, daemon: { ...this.#control.info } };
      }
      case "daemon.status": {
        const info = this.#control.info;
        return {
          uptime_ms: Math.max(0, Date.now() - info.started_ms),
          started_ms: info.started_ms,
          build: info.build,
          running: this.#registry.running + (this.#boards?.hub.working ?? 0),
          threads_loaded: this.#registry.loaded,
          connections: this.#control.connections,
          boards_loaded: this.#boards?.hub.loaded ?? 0,
          members_working: this.#boards?.hub.working ?? 0,
          members_queued: this.#boards?.hub.slots.waiting ?? 0,
          keep_awake: this.#control.keepAwake ?? "off",
        };
      }
      case "daemon.shutdown": {
        const reason = params["reason"];
        const force = params["force"] === true;
        context.afterReply(() => this.#control.shutdown(typeof reason === "string" ? reason : null, force));
        return {};
      }
      case "thread.create": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const text = params["text"];
        const model = params["model"];
        const runtime = this.#registry.create({
          cwd: params["cwd"] as string,
          ...(typeof model === "string" ? { model } : {}),
          ...(typeof text === "string" ? { text } : {}),
        });
        return { thread: runtime.info, disposition: typeof text === "string" ? "started" : null };
      }
      case "thread.get": {
        const runtime = this.#registry.get(params["thread"] as number);
        return { thread: runtime.info, snapshot: runtime.snapshot() };
      }
      case "thread.events": {
        const runtime = this.#registry.get(params["thread"] as number);
        const limit = params["limit"] as number | undefined;
        const before = params["before_seq"] as number | undefined;
        const events = runtime.log.read(params["after_seq"] as number, limit ?? 500, before);
        return { events, head_seq: runtime.log.head };
      }
      case "thread.subscribe": {
        const runtime = this.#registry.get(params["thread"] as number);
        const id = nextSubscriptionId++;
        const subscription = new Subscription({
          id,
          connection,
          thread: runtime,
          afterSeq: params["after_seq"] as number,
        });
        state.subscriptions.set(id, subscription);
        // After the reply, so the result always comes before any event.
        context.afterReply(() => subscription.start());
        return { subscription: id, head_seq: runtime.log.head };
      }
      case "board.create": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const p = params as { cwd: string; title?: string; model?: string; lead: boolean; text?: string; driver?: "daemon" | "claude"; recipe?: Recipe };
        const board = this.#hub.create({
          ...(p.recipe !== undefined ? { recipe: p.recipe } : {}),
          cwd: p.cwd,
          lead: p.lead,
          ...(p.title !== undefined ? { title: p.title } : {}),
          ...(p.model !== undefined ? { leadModel: p.model } : {}),
          ...(p.driver !== undefined ? { leadDriver: p.driver } : {}),
          ...(p.text !== undefined ? { text: p.text } : {}),
        });
        return { board: board.info(), defaults: board.defaults() };
      }
      case "board.list":
        return { boards: this.#hub.list() };
      case "board.search": {
        const p = params as { text: string; board?: number; author?: string; since_ms?: number; limit: number; all: boolean };
        return this.#hub.search({
          text: p.text,
          limit: p.limit,
          all: p.all,
          ...(p.board !== undefined ? { board: p.board } : {}),
          ...(p.author !== undefined ? { author: p.author } : {}),
          ...(p.since_ms !== undefined ? { sinceMs: p.since_ms } : {}),
        });
      }
      case "board.cost":
        return { ledger: this.#hub.get(params["board"] as number).ledger() };
      case "board.usage":
        return { usage: await this.#hub.usage((params["since_ms"] as number | undefined) ?? null) };
      case "board.attention":
        return { items: this.#hub.attention() };
      case "board.seen": {
        const board = this.#hub.get(params["board"] as number);
        return { board: board.id, through: board.markSeen(params["through"] as number | undefined) };
      }
      case "board.recap":
        return this.#hub.recap(params["since_ms"] as number, params["board"] as number | undefined);
      case "board.branches": {
        const board = this.#hub.get(params["board"] as number);
        // Read before the branches, which take a while: a check that ends meanwhile is then still
        // said to run, with results that may be the earlier one's, and the next read has its own.
        // Read after, it would be said to be over beside results it did not give.
        const checking = board.fold.openCheck?.command ?? null;
        return { branches: await board.branches(), checking };
      }
      case "board.merge": {
        const board = this.#hub.get(params["board"] as number);
        return { board: board.id, ...(await board.mergeBranch(HUMAN, params["handle"] as string)) };
      }
      case "board.check": {
        const board = this.#hub.get(params["board"] as number);
        const command = params["command"] as string;
        const { handles } = board.startBranchCheck(HUMAN, command, params["timeout_ms"] as number | undefined);
        return { board: board.id, command, handles };
      }
      case "board.recipe": {
        const board = this.#hub.get(params["board"] as number);
        board.setRecipe(HUMAN, params["recipe"] as Recipe | null);
        return { board: board.info() };
      }
      case "board.changes":
        return this.#hub.get(params["board"] as number).changes(params["handle"] as string);
      case "board.diff":
        return this.#hub.get(params["board"] as number).diff(params["handle"] as string, params["path"] as string);
      case "board.budget": {
        const board = this.#hub.get(params["board"] as number);
        board.setBudget(HUMAN, params["usd_micros"] as number | null);
        return { board: board.info() };
      }
      case "board.archive": {
        const board = this.#hub.get(params["board"] as number);
        await board.archive(HUMAN);
        return { board: board.info() };
      }
      case "board.restore": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const board = this.#hub.get(params["board"] as number);
        board.restore(HUMAN);
        return { board: board.info() };
      }
      case "board.get": {
        const board = this.#hub.get(params["board"] as number);
        return {
          board: board.info(),
          threads: board.threads(),
          members: board.members(),
          posts: board.posts({ limit: params["posts"] as number }),
          ...(params["dossier"] === true ? { dossier: board.dossier() } : {}),
        };
      }
      case "board.post": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const board = this.#hub.get(params["board"] as number);
        const thread = board.resolveThread(params["thread"] as string | number);
        const wake = this.#wakeOf(board, thread.id, params["wake"] as string[] | undefined);
        const replyTo = params["reply_to"] as number | undefined;
        const supersedes = params["supersedes"] as number | undefined;
        return board.post({
          author: HUMAN,
          thread: thread.id,
          body: params["body"] as string,
          wake,
          ...(replyTo !== undefined ? { replyTo } : {}),
          ...(params["pinned"] === true ? { pinned: true } : {}),
          ...(supersedes !== undefined ? { supersedes } : {}),
        });
      }
      case "board.pin": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const board = this.#hub.get(params["board"] as number);
        return board.pin(HUMAN, params["seq"] as number, params["pinned"] as boolean);
      }
      case "board.later": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const board = this.#hub.get(params["board"] as number);
        // The thread and the wake list are settled now, as for a post made now, and stored.
        const thread = board.resolveThread(params["thread"] as string | number);
        return board.later({
          by: HUMAN,
          thread: thread.id,
          body: params["body"] as string,
          wake: this.#wakeOf(board, thread.id, params["wake"] as string[] | undefined),
          dueMs: params["due_ms"] as number,
          everyMs: (params["every_ms"] as number | null | undefined) ?? null,
        });
      }
      case "board.laters": {
        const id = params["board"] as number | undefined;
        const boards = id !== undefined ? [this.#hub.get(id)] : this.#hub.list().filter((b) => !b.archived).map((b) => this.#hub.get(b.id));
        return { laters: boards.flatMap((b) => b.laters()).sort((a, b) => a.due_ms - b.due_ms || a.board - b.board || a.later - b.later) };
      }
      case "board.later_cancel": {
        this.#hub.get(params["board"] as number).cancelLater(HUMAN, params["later"] as number);
        return {};
      }
      case "board.thread": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const { board: id, ...args } = params as { board: number } & Record<string, unknown>;
        return threadTool(this.#hub.get(id), HUMAN, args);
      }
      case "board.events": {
        const board = this.#hub.get(params["board"] as number);
        const store = this.#boards!.store;
        const limit = (params["limit"] as number | undefined) ?? 500;
        return { events: store.readBoard(board.id, params["after_seq"] as number, limit), head_seq: board.fold.head };
      }
      case "board.subscribe": {
        const board = this.#hub.get(params["board"] as number);
        const store = this.#boards!.store;
        const id = nextSubscriptionId++;
        const pump = new LogPump({
          id,
          connection,
          method: notify.BOARD_EVENT,
          afterSeq: params["after_seq"] as number,
          source: {
            head: () => board.fold.head,
            read: (after, limit) => store.readBoard(board.id, after, limit),
            onAppend: (listener) =>
              store.onBoardAppend((env) => {
                if (env.board === board.id) listener();
              }),
          },
        });
        state.subscriptions.set(id, pump);
        context.afterReply(() => pump.start());
        return { subscription: id, head_seq: board.fold.head };
      }
      case "member.add": {
        if (this.#control.stopping) throw new RpcError(code.SHUTTING_DOWN, "daemon is shutting down");
        const board = this.#hub.get(params["board"] as number);
        const model = params["model"] as string | undefined;
        const owner = params["owner"] as string | undefined;
        const workspace = params["workspace"] as "shared" | "worktree" | undefined;
        const repo = params["repo"] as string | undefined;
        const driver = params["driver"] as "daemon" | "claude" | undefined;
        const desktop = params["desktop"] === true;
        const member = await board.spawnMember({
          handle: params["handle"] as string,
          permission: params["permission"] as "orchestrator" | "worker",
          ...(model !== undefined ? { model } : {}),
          ...(owner !== undefined ? { owner } : {}),
          ...(workspace !== undefined ? { workspace } : {}),
          ...(repo !== undefined ? { repo } : {}),
          ...(driver !== undefined ? { driver } : {}),
          ...(desktop ? { desktop: true } : {}),
        });
        return { member };
      }
      case "member.tool": {
        const who = principal!;
        const board = this.#hub.get(who.board);
        const name = params["name"] as string;
        try {
          const out = await boardTool(board, who.handle, name, params["args"] ?? {}, who.signal);
          if (out === null) throw new RpcError(code.INVALID_PARAMS, `${name} is not a board tool`);
          return { text: out.text, is_error: out.isError };
        } catch (err) {
          // The same text the member would see in a run.
          if (err instanceof BoardError) return { text: `${err.code}: ${err.message}`, is_error: true };
          throw err;
        }
      }
      case "member.retire": {
        const board = this.#hub.get(params["board"] as number);
        return { retired: await board.retire(params["handle"] as string, HUMAN) };
      }
      case "job.list": {
        const board = this.#hub.get(params["board"] as number);
        return { jobs: board.jobList(params["all"] === true) };
      }
      case "job.read": {
        const board = this.#hub.get(params["board"] as number);
        const lines = params["lines"] as number | undefined;
        const bytes = params["bytes"] as number | undefined;
        return board.jobLog(params["job"] as number, { ...(lines !== undefined ? { lines } : {}), ...(bytes !== undefined ? { bytes } : {}) });
      }
      case "job.stop": {
        const board = this.#hub.get(params["board"] as number);
        const id = params["job"] as number;
        const { report, already } = await board.stopJob(HUMAN, id, params["reason"] as string | undefined);
        const job = board.jobList(true).find((j) => j.id === id)!;
        return { job, already, output: report.state === "ended" ? report.output : null };
      }
      case "trace.events": {
        const board = this.#hub.get(params["board"] as number);
        const handle = this.#memberOf(board, params["handle"] as string);
        const store = this.#boards!.store;
        const limit = (params["limit"] as number | undefined) ?? 500;
        return {
          events: store.readTrace(board.id, handle, params["after_seq"] as number, limit),
          head_seq: store.traceHead(board.id, handle),
        };
      }
      case "trace.subscribe": {
        const board = this.#hub.get(params["board"] as number);
        const handle = this.#memberOf(board, params["handle"] as string);
        const store = this.#boards!.store;
        const id = nextSubscriptionId++;
        const pump = new LogPump({
          id,
          connection,
          method: notify.TRACE_EVENT,
          afterSeq: params["after_seq"] as number,
          source: {
            head: () => store.traceHead(board.id, handle),
            read: (after, limit) => store.readTrace(board.id, handle, after, limit),
            onAppend: (listener) =>
              store.onTraceAppend((env) => {
                if (env.board === board.id && env.handle === handle) listener();
              }),
          },
        });
        // A member whose trace a client follows is not retired for being idle while it does.
        const unfollow = board.follow(handle);
        state.subscriptions.set(id, {
          stop: () => {
            pump.stop();
            unfollow();
          },
        });
        context.afterReply(() => pump.start());
        return { subscription: id, head_seq: store.traceHead(board.id, handle) };
      }
      case "board.unsubscribe":
      case "thread.unsubscribe": {
        const id = params["subscription"] as number;
        const subscription = state.subscriptions.get(id);
        if (subscription !== undefined) {
          subscription.stop();
          state.subscriptions.delete(id);
        }
        return {};
      }
    }
  }

  /** Who a post of the human's wakes: the list given; without one, the active leads in #main and nobody elsewhere. */
  #wakeOf(board: BoardRuntime, thread: number, given: string[] | undefined): string[] {
    if (given !== undefined) return given;
    if (thread !== MAIN_THREAD) return [];
    return board
      .members()
      .filter((m) => m.permission === "orchestrator" && m.status.state !== "retired")
      .map((m) => m.handle);
  }

  #memberOf(board: { fold: { members: Map<string, unknown> } }, raw: string): string {
    const handle = raw.replace(/^@/, "");
    if (!board.fold.members.has(handle)) throw new BoardError("ENOTFOUND", `no member @${handle}`);
    return handle;
  }
}
