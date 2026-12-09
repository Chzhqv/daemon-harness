/**
 * JSON-RPC 2.0 server side, one call to `serveConnection` per accepted socket (SPEC section 5).
 *
 * Nothing a peer does may throw out of this module: every socket event handler is wrapped, the
 * socket has an `error` handler for its whole life, and a handler that throws or rejects becomes an
 * error reply. A JavaScript promise cannot be cancelled, so a handler may outlive its connection;
 * its reply is then dropped, and its afterReply hooks do not run.
 */
import type { Socket } from "node:net";
import { code } from "../proto/rpc.js";
import { RpcError } from "./error.js";
import { LineDecoder, MAX_FRAME, encodeFrame } from "./framing.js";

/** A caller holding a member token: it may act only as that member, on its board. */
export interface MemberPrincipal {
  board: number;
  handle: string;
  /** Aborted when the token is revoked (the member's run ended). */
  signal: AbortSignal;
}

export interface RequestContext {
  connection: Connection;
  /** Who is calling, when the transport knows. Absent: the owner (the socket, or the owner token). */
  principal?: MemberPrincipal;
  /** Runs `fn` once this request's reply has been written, for a result or an RpcError. */
  afterReply(fn: () => void): void;
}

export interface Connection {
  /** Unique per process. */
  readonly id: number;
  /** Never throws. A closed connection or an oversize frame drops the notification. */
  notify(method: string, params: unknown): void;
  /** Bytes queued in the socket. */
  readonly writableLength: number;
  /** Runs `fn` once, when the queue has emptied or the connection closes (never synchronously). */
  onceDrain(fn: () => void): void;
  readonly isClosed: boolean;
  destroy(): void;
}

export interface RpcHandler {
  /** `params` is null when absent. Throw an RpcError to answer with an error; any other throw is -32603. */
  call(context: RequestContext, method: string, params: unknown): Promise<unknown>;
  /** The connection is gone. Exactly once per connection. */
  closed(connection: Connection): void;
}

export interface ServeOptions {
  /** How long the outbox may stay over `stallBytes` before the connection is destroyed. Default 30000. */
  stallMs?: number;
  /** Default 8 MiB. */
  stallBytes?: number;
  /** How long requests already received may run after the peer half-closed. Default 300000. */
  halfCloseGraceMs?: number;
  /** Requests running at once; the socket is paused at the limit. Default 256. */
  maxInflight?: number;
}

type Id = string | number | null;

type Incoming =
  | { kind: "request"; id: Id; method: string; params: unknown }
  | { kind: "ignore" }
  | { kind: "reject"; id: Id; message: string; code: number; fatal: boolean };

type Outcome =
  | { ok: true; result: unknown }
  | { ok: false; error: { code: number; message: string; data?: unknown } };

let nextConnectionId = 1;

const has = (obj: object, key: string): boolean => Object.hasOwn(obj, key);

function reject(id: Id, errorCode: number, message: string, fatal: boolean): Incoming {
  return { kind: "reject", id, code: errorCode, message, fatal };
}

function classify(frame: string): Incoming {
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch (e) {
    return reject(null, code.PARSE, `parse error: ${e instanceof Error ? e.message : String(e)}`, false);
  }
  if (Array.isArray(value)) {
    return reject(null, code.INVALID_REQUEST, "batch requests are not supported", true);
  }
  if (typeof value !== "object" || value === null) {
    return reject(null, code.INVALID_REQUEST, "request must be an object", false);
  }
  const obj = value as Record<string, unknown>;
  const isReply = has(obj, "result") || has(obj, "error");
  if (!has(obj, "id")) {
    if (typeof obj["method"] === "string") {
      return { kind: "ignore" }; // notification
    }
    if (!has(obj, "method") && isReply) {
      return { kind: "ignore" };
    }
    return reject(null, code.INVALID_REQUEST, "missing or invalid method", false);
  }
  const id = obj["id"];
  if (!(typeof id === "string" || typeof id === "number" || id === null)) {
    return reject(null, code.INVALID_REQUEST, "id must be a string, number or null", false);
  }
  const method = obj["method"];
  if (typeof method === "string") {
    return { kind: "request", id, method, params: has(obj, "params") ? obj["params"] : null };
  }
  if (!has(obj, "method") && isReply) {
    return { kind: "ignore" };
  }
  return reject(id, code.INVALID_REQUEST, "missing or invalid method", false);
}

/** The frame for one outcome, or why it cannot be made. */
function tryFrame(id: Id, outcome: Outcome): Buffer | "too-large" | "unserializable" {
  let text: string | undefined;
  try {
    text = JSON.stringify(
      outcome.ok
        ? { jsonrpc: "2.0", id, result: outcome.result === undefined ? null : outcome.result }
        : { jsonrpc: "2.0", id, error: outcome.error },
    );
  } catch {
    return "unserializable";
  }
  if (text === undefined) {
    return "unserializable";
  }
  if (Buffer.byteLength(text) > MAX_FRAME) {
    return "too-large";
  }
  return encodeFrame(text);
}

const LAST_RESORT = Buffer.from('{"jsonrpc":"2.0","id":null,"error":{"code":-32603,"message":"internal error"}}\n');

/** The reply to write: the outcome, else "response too large", else that with `id:null`. */
function responseFrame(id: Id, outcome: Outcome): Buffer {
  const first = tryFrame(id, outcome);
  if (typeof first !== "string") {
    return first;
  }
  const message = first === "too-large" ? "response too large" : "response not serializable";
  const failure: Outcome = { ok: false, error: { code: code.INTERNAL, message } };
  const second = tryFrame(id, failure);
  if (typeof second !== "string") {
    return second;
  }
  // An id too large to echo would not fit even this; the peer cannot match the reply anyway.
  const third = tryFrame(null, failure);
  return typeof third === "string" ? LAST_RESORT : third;
}

/** Serves one accepted socket until it closes. Never throws. */
export function serveConnection(socket: Socket, handler: RpcHandler, options: ServeOptions = {}): Connection {
  const stallMs = options.stallMs ?? 30_000;
  const stallBytes = options.stallBytes ?? 8 * 1024 * 1024;
  const graceMs = options.halfCloseGraceMs ?? 300_000;
  const maxInflight = Math.max(1, options.maxInflight ?? 256);
  const pollMs = Math.min(1000, Math.max(5, Math.floor(stallMs / 4)));

  const decoder = new LineDecoder();
  const queue: Incoming[] = [];
  const drainWaiters: Array<() => void> = [];
  let closed = false;
  let inputEnded = false; // no more frames will be queued
  let readDone = false; // every queued frame has been dealt with; reading has stopped
  let closing = false; // our side has been ended
  let paused = false;
  let pumping = false;
  let inflight = 0;
  let stallTimer: NodeJS.Timeout | null = null;
  let stallSince = 0;
  let graceTimer: NodeJS.Timeout | null = null;
  let endTimer: NodeJS.Timeout | null = null;

  const canWrite = (): boolean => !closed && !socket.destroyed && socket.writable && !socket.writableEnded;

  const safe = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // A callback's failure is its own; it must not reach the event loop.
    }
  };

  const flushDrain = (): void => {
    const waiters = drainWaiters.splice(0);
    for (const fn of waiters) {
      safe(fn);
    }
  };

  const clearStall = (): void => {
    if (stallTimer !== null) {
      clearInterval(stallTimer);
      stallTimer = null;
    }
  };

  // The stall is timed on the monotonic clock: a change of the wall clock neither drops a reader
  // early nor keeps a stalled one longer.
  const stallTick = (): void => {
    if (closed || socket.destroyed || socket.writableLength <= stallBytes) {
      clearStall();
    } else if (performance.now() - stallSince >= stallMs) {
      clearStall();
      socket.destroy();
    }
  };

  const checkStall = (): void => {
    if (!closed && stallTimer === null && socket.writableLength > stallBytes) {
      stallSince = performance.now();
      stallTimer = setInterval(stallTick, pollMs);
    }
  };

  const write = (frame: Buffer): void => {
    try {
      socket.write(frame, () => {
        // Errors surface through the socket's 'error' event, which is handled.
        if (socket.writableLength === 0) {
          clearStall();
          flushDrain();
        }
      });
    } catch {
      return;
    }
    checkStall();
  };

  const shutdownWrite = (): void => {
    if (closing || closed) {
      return;
    }
    closing = true;
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
    if (socket.destroyed) {
      return;
    }
    // Destroy once everything is flushed; the timer covers a peer that never reads it.
    socket.once("finish", () => socket.destroy());
    endTimer = setTimeout(() => socket.destroy(), stallMs);
    try {
      socket.end();
    } catch {
      socket.destroy();
    }
  };

  const maybeFinish = (): void => {
    if (readDone && inflight === 0 && queue.length === 0) {
      shutdownWrite();
    }
  };

  const onReadDone = (): void => {
    if (readDone) {
      return;
    }
    readDone = true;
    paused = true;
    socket.pause();
    if (inflight > 0 && !closed && graceTimer === null) {
      graceTimer = setTimeout(shutdownWrite, graceMs);
    }
    maybeFinish();
  };

  const updateFlow = (): void => {
    if (closed || readDone) {
      return;
    }
    const wantPause = queue.length > 0 || inflight >= maxInflight;
    if (wantPause && !paused) {
      paused = true;
      socket.pause();
    } else if (!wantPause && paused) {
      paused = false;
      socket.resume();
    }
  };

  const connection: Connection = {
    id: nextConnectionId++,
    notify(method: string, params: unknown): void {
      try {
        if (!canWrite()) {
          return;
        }
        const text = JSON.stringify({ jsonrpc: "2.0", method, params: params === undefined ? null : params });
        if (text === undefined || Buffer.byteLength(text) > MAX_FRAME) {
          return;
        }
        write(encodeFrame(text));
      } catch {
        // Unserializable params or an oversize frame: this notification is dropped, nothing else.
      }
    },
    get writableLength(): number {
      return socket.writableLength;
    },
    onceDrain(fn: () => void): void {
      if (closed || socket.destroyed || socket.writableLength === 0) {
        queueMicrotask(() => safe(fn));
      } else {
        drainWaiters.push(fn);
      }
    },
    get isClosed(): boolean {
      return closed || socket.destroyed || !socket.writable;
    },
    destroy(): void {
      socket.destroy();
    },
  };

  const settle = (id: Id, outcome: Outcome, hooks: Array<() => void>, runHooks: boolean): void => {
    inflight--;
    try {
      if (canWrite()) {
        write(responseFrame(id, outcome));
        if (runHooks) {
          for (const hook of hooks) {
            safe(hook);
          }
        }
      }
      pump();
    } catch {
      socket.destroy();
    }
  };

  const startRequest = (id: Id, method: string, params: unknown): void => {
    inflight++;
    const hooks: Array<() => void> = [];
    const context: RequestContext = {
      connection,
      afterReply(fn: () => void): void {
        hooks.push(fn);
      },
    };
    let promise: Promise<unknown>;
    try {
      promise = Promise.resolve(handler.call(context, method, params));
    } catch (e) {
      promise = Promise.reject(e);
    }
    promise.then(
      (result) => settle(id, { ok: true, result }, hooks, true),
      (e: unknown) => {
        if (e instanceof RpcError) {
          const error: { code: number; message: string; data?: unknown } = { code: e.code, message: e.message };
          if (e.data !== undefined) {
            error.data = e.data;
          }
          settle(id, { ok: false, error }, hooks, true);
        } else {
          settle(id, { ok: false, error: { code: code.INTERNAL, message: "internal error" } }, hooks, false);
        }
      },
    );
  };

  /** Deals with queued frames, taking a request only while there is room for it. */
  const pump = (): void => {
    if (pumping) {
      return;
    }
    pumping = true;
    try {
      while (!closed && !readDone) {
        const item = queue[0];
        if (item === undefined || (item.kind === "request" && inflight >= maxInflight)) {
          break;
        }
        queue.shift();
        if (item.kind === "request") {
          startRequest(item.id, item.method, item.params);
        } else if (item.kind === "reject") {
          if (canWrite()) {
            write(responseFrame(item.id, { ok: false, error: { code: item.code, message: item.message } }));
          }
          if (item.fatal) {
            queue.length = 0;
            onReadDone();
          }
        }
      }
      if (!closed && inputEnded && queue.length === 0) {
        onReadDone();
      }
    } finally {
      pumping = false;
    }
    updateFlow();
    maybeFinish();
  };

  const enqueue = (result: { frames: string[]; error: Error | null }): void => {
    for (const frame of result.frames) {
      const item = classify(frame);
      if (item.kind !== "ignore") {
        queue.push(item);
      }
    }
    if (result.error !== null) {
      queue.push(reject(null, code.INVALID_REQUEST, result.error.message, true));
      inputEnded = true;
    }
  };

  const onClose = (): void => {
    if (closed) {
      return;
    }
    closed = true;
    clearStall();
    for (const timer of [graceTimer, endTimer]) {
      if (timer !== null) {
        clearTimeout(timer);
      }
    }
    graceTimer = null;
    endTimer = null;
    queue.length = 0;
    flushDrain();
    safe(() => handler.closed(connection));
  };

  // EPIPE and ECONNRESET from a dead client are ordinary. 'close' follows and ends the connection.
  socket.on("error", () => {
    socket.destroy();
  });
  socket.on("drain", () => {
    clearStall();
    flushDrain();
  });
  socket.on("data", (chunk: Buffer | string) => {
    try {
      if (closed || inputEnded) {
        return;
      }
      enqueue(decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk));
      pump();
    } catch {
      socket.destroy();
    }
  });
  socket.on("end", () => {
    try {
      if (closed || inputEnded) {
        return;
      }
      enqueue(decoder.end());
      inputEnded = true;
      pump();
    } catch {
      socket.destroy();
    }
  });
  socket.on("close", onClose);
  if (socket.closed) {
    queueMicrotask(onClose);
  }

  return connection;
}
