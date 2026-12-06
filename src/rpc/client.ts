/**
 * JSON-RPC 2.0 client side over a socket (SPEC section 5): request ids, a pending map and a
 * notification callback.
 *
 * When the connection closes, pending calls reject with -32603 "connection closed", or with the
 * last error the server sent with `id:null` (it could not tell which request was at fault).
 */
import type { Socket } from "node:net";
import type { ZodType } from "zod";
import { code, methods, type MethodName, type Params, type Result } from "../proto/rpc.js";
import { RpcError } from "./error.js";
import { LineDecoder, MAX_FRAME, encodeFrame } from "./framing.js";

/** Replies to server requests are dropped, not queued, past this many bytes in the socket. */
const REPLY_CAP = 1024 * 1024;

interface Waiter {
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export class RpcClient {
  readonly #socket: Socket;
  readonly #onNotification: ((method: string, params: unknown) => void) | undefined;
  readonly #decoder = new LineDecoder();
  readonly #pending = new Map<number, Waiter>();
  readonly #closeListeners: Array<() => void> = [];
  #nextId = 1;
  #closed = false;
  #cause: RpcError | null = null;

  constructor(socket: Socket, onNotification?: (method: string, params: unknown) => void) {
    this.#socket = socket;
    this.#onNotification = onNotification;
    // EPIPE and ECONNRESET are ordinary; an unhandled 'error' would kill the process.
    socket.on("error", () => {
      socket.destroy();
    });
    socket.on("data", (chunk: Buffer | string) => {
      try {
        if (this.#closed) {
          return;
        }
        const result = this.#decoder.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
        for (const frame of result.frames) {
          this.#handleFrame(frame);
        }
        if (result.error !== null) {
          this.#teardown();
        }
      } catch {
        this.#teardown();
      }
    });
    socket.on("end", () => {
      try {
        if (!this.#closed) {
          for (const frame of this.#decoder.end().frames) {
            this.#handleFrame(frame);
          }
        }
      } catch {
        // Fall through to teardown.
      }
      this.#teardown();
    });
    socket.on("close", () => this.#fail());
    if (socket.closed) {
      queueMicrotask(() => this.#fail());
    }
  }

  get isClosed(): boolean {
    return this.#closed;
  }

  /** Calls a method of the protocol; params and result are checked against `methods`. */
  async call<M extends MethodName>(method: M, params: Params<M>): Promise<Result<M>> {
    const spec = methods[method] as { params: ZodType; result: ZodType };
    const checkedParams = spec.params.safeParse(params);
    if (!checkedParams.success) {
      throw new RpcError(code.INVALID_PARAMS, `invalid params for ${method}: ${checkedParams.error.message}`);
    }
    const raw = await this.callRaw(method, checkedParams.data);
    const checkedResult = spec.result.safeParse(raw);
    if (!checkedResult.success) {
      throw new RpcError(code.INTERNAL, `bad result for ${method}`, checkedResult.error.message);
    }
    return checkedResult.data as Result<M>;
  }

  /** Sends a request and waits for its reply. Absent (undefined or null) params are left out of the frame. */
  callRaw(method: string, params?: unknown): Promise<unknown> {
    if (this.#closed) {
      return Promise.reject(this.#closeError());
    }
    let frame: Buffer;
    try {
      const id = this.#nextId;
      const body: Record<string, unknown> = { jsonrpc: "2.0", id, method };
      if (params !== undefined && params !== null) {
        body["params"] = params;
      }
      const text = JSON.stringify(body);
      if (text === undefined || Buffer.byteLength(text) > MAX_FRAME) {
        return Promise.reject(new RpcError(code.INVALID_REQUEST, "request too large"));
      }
      frame = encodeFrame(text);
    } catch (e) {
      return Promise.reject(new RpcError(code.INVALID_PARAMS, e instanceof Error ? e.message : String(e)));
    }
    const id = this.#nextId++;
    return new Promise<unknown>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#write(frame);
    });
  }

  /**
   * Sends a notification (no reply). Throws an RpcError when the connection is gone or the frame is
   * too large, like the Rust `notify` returning Err.
   */
  notify(method: string, params?: unknown): void {
    if (this.#closed) {
      throw this.#closeError();
    }
    const body: Record<string, unknown> = { jsonrpc: "2.0", method };
    if (params !== undefined && params !== null) {
      body["params"] = params;
    }
    let text: string | undefined;
    try {
      text = JSON.stringify(body);
    } catch (e) {
      throw new RpcError(code.INVALID_PARAMS, e instanceof Error ? e.message : String(e));
    }
    if (text === undefined || Buffer.byteLength(text) > MAX_FRAME) {
      throw new RpcError(code.INVALID_REQUEST, "notification too large");
    }
    this.#write(encodeFrame(text));
  }

  /** Runs `fn` once when the connection is gone; at once if it already is. */
  onClose(fn: () => void): void {
    if (this.#closed) {
      try {
        fn();
      } catch {
        // The listener's failure is its own.
      }
    } else {
      this.#closeListeners.push(fn);
    }
  }

  /** Ends the socket. Pending calls reject with "connection closed". */
  close(): void {
    this.#fail();
    const socket = this.#socket;
    if (socket.destroyed) {
      return;
    }
    socket.once("finish", () => socket.destroy());
    const timer = setTimeout(() => socket.destroy(), 5000);
    timer.unref();
    socket.once("close", () => clearTimeout(timer));
    try {
      socket.end();
    } catch {
      socket.destroy();
    }
  }

  #closeError(): RpcError {
    return this.#cause ?? new RpcError(code.INTERNAL, "connection closed");
  }

  #write(frame: Buffer): void {
    try {
      this.#socket.write(frame);
    } catch {
      this.#teardown();
    }
  }

  /** The connection is unusable: destroy the socket and fail every call. */
  #teardown(): void {
    this.#socket.destroy();
    this.#fail();
  }

  /** Marks the client closed, rejects pending calls and runs the close listeners, once. */
  #fail(): void {
    if (this.#closed) {
      return;
    }
    this.#closed = true;
    const error = this.#closeError();
    const waiting = [...this.#pending.values()];
    this.#pending.clear();
    for (const waiter of waiting) {
      waiter.reject(error);
    }
    const listeners = this.#closeListeners.splice(0);
    for (const fn of listeners) {
      try {
        fn();
      } catch {
        // The listener's failure is its own.
      }
    }
  }

  #handleFrame(frame: string): void {
    let value: unknown;
    try {
      value = JSON.parse(frame);
    } catch {
      return;
    }
    if (!isObject(value)) {
      return;
    }
    if (Object.hasOwn(value, "result") || Object.hasOwn(value, "error")) {
      this.#handleReply(value);
      return;
    }
    const method = value["method"];
    if (typeof method !== "string") {
      return;
    }
    if (Object.hasOwn(value, "id")) {
      // Never wait here: a stuck writer must not stop replies to our own calls from being read.
      if (this.#socket.writableLength > REPLY_CAP) {
        return;
      }
      try {
        const text = JSON.stringify({
          jsonrpc: "2.0",
          id: value["id"],
          error: { code: code.METHOD_NOT_FOUND, message: `client has no method ${method}` },
        });
        if (text !== undefined) {
          this.#socket.write(encodeFrame(text));
        }
      } catch {
        // The reply does not fit; the peer's request simply goes unanswered.
      }
      return;
    }
    const callback = this.#onNotification;
    if (callback !== undefined) {
      try {
        callback(method, Object.hasOwn(value, "params") ? value["params"] : null);
      } catch {
        // A failing callback must not stop the reader.
      }
    }
  }

  #handleReply(reply: Record<string, unknown>): void {
    const id = reply["id"];
    if (id === null) {
      // The server could not say which request was at fault; it usually closes next.
      const error = reply["error"];
      if (isObject(error) && typeof error["code"] === "number" && typeof error["message"] === "string") {
        this.#cause = new RpcError(error["code"], error["message"], error["data"]);
      }
      return;
    }
    if (typeof id !== "number") {
      return;
    }
    const waiter = this.#pending.get(id);
    if (waiter === undefined) {
      return;
    }
    this.#pending.delete(id);
    if (Object.hasOwn(reply, "error")) {
      const error = reply["error"];
      if (isObject(error) && typeof error["code"] === "number" && typeof error["message"] === "string") {
        waiter.reject(new RpcError(error["code"], error["message"], error["data"]));
      } else {
        waiter.reject(new RpcError(code.INTERNAL, "malformed error"));
      }
    } else {
      waiter.resolve(reply["result"] ?? null);
    }
  }
}
