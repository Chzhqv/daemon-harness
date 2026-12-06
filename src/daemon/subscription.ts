/**
 * One subscription: a cursor pump that sends a thread's durable events to one connection (SPEC section 7).
 *
 * The pump is one synchronous function with one cursor, and it is the only code that sends
 * `thread.event` for this subscription. Nothing it does can reach the run: the log and the runtime
 * only call into it synchronously and never wait for it, and a slow peer just pauses it.
 */
import type { Delta } from "../proto/events.js";
import { notify } from "../proto/rpc.js";
import type { Connection } from "../rpc/server.js";
import type { DeltaEvent, ThreadRuntime } from "./thread.js";

export const PUMP_HIGH_WATER_BYTES = 1024 * 1024;

const BATCH = 64;

export interface SubscriptionOptions {
  id: number;
  connection: Connection;
  thread: ThreadRuntime;
  afterSeq: number;
  highWaterBytes?: number;
}

export class Subscription {
  readonly id: number;

  readonly #connection: Connection;
  readonly #thread: ThreadRuntime;
  readonly #highWater: number;
  #cursor: number;
  #started = false;
  #stopped = false;
  #paused = false;
  #pumping = false;
  #snapshotSent = false;
  #offAppend: (() => void) | null = null;
  #offDelta: (() => void) | null = null;

  constructor(options: SubscriptionOptions) {
    this.id = options.id;
    this.#connection = options.connection;
    this.#thread = options.thread;
    this.#cursor = Math.max(0, Math.floor(options.afterSeq));
    this.#highWater = options.highWaterBytes ?? PUMP_HIGH_WATER_BYTES;
  }

  /** Registers on the log and the deltas, then pumps. Does nothing after `stop` or a second call. */
  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#offAppend = this.#thread.log.onAppend(() => this.#pump());
    this.#offDelta = this.#thread.onDelta((event) => this.#onDelta(event));
    this.#pump();
  }

  /** Idempotent. Unregisters everything; a stopped subscription never sends again. */
  stop(): void {
    this.#stopped = true;
    const offAppend = this.#offAppend;
    const offDelta = this.#offDelta;
    this.#offAppend = null;
    this.#offDelta = null;
    offAppend?.();
    offDelta?.();
  }

  #pump(): void {
    if (this.#stopped || this.#pumping) return;
    if (this.#connection.isClosed) {
      this.stop();
      return;
    }
    if (this.#paused) return; // the drain callback resumes
    this.#pumping = true;
    try {
      const log = this.#thread.log;
      while (this.#cursor < log.head) {
        if (this.#connection.writableLength > this.#highWater) {
          this.#paused = true;
          this.#connection.onceDrain(() => this.#resume());
          return;
        }
        const batch = log.read(this.#cursor, BATCH);
        if (batch.length === 0) break;
        for (const raw of batch) {
          // `raw`, not a re-parsed Envelope: a field this build does not know must survive.
          this.#connection.notify(notify.THREAD_EVENT, { subscription: this.id, ...raw });
          this.#cursor = raw["seq"] as number;
        }
      }
      if (!this.#snapshotSent && this.#cursor >= log.head) {
        this.#snapshotSent = true;
        this.#connection.notify(notify.THREAD_SNAPSHOT, {
          subscription: this.id,
          thread: this.#thread.id,
          snapshot: this.#thread.snapshot(),
        });
      }
    } finally {
      this.#pumping = false;
    }
  }

  #resume(): void {
    if (this.#stopped) return;
    this.#paused = false;
    this.#pump(); // also stops the subscription when the connection closed
  }

  #onDelta(event: DeltaEvent): void {
    if (this.#stopped || !this.#snapshotSent || this.#paused) return;
    if (this.#connection.isClosed) {
      this.stop();
      return;
    }
    if (this.#cursor !== this.#thread.log.head) return;
    // A slow peer drops deltas instead of queueing them; the durable assistant_message replaces them.
    if (this.#connection.writableLength > this.#highWater) return;
    const delta: Delta = event.delta;
    this.#connection.notify(notify.THREAD_DELTA, {
      subscription: this.id,
      thread: this.#thread.id,
      after_seq: event.after_seq,
      delta,
    });
  }
}
