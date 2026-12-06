/**
 * A cursor pump that sends one log (a board's events, or one member's trace) to one connection, in
 * order and without gaps, from `afterSeq` on. Like the thread pump: one cursor, one sender, and a slow
 * peer only pauses it; nothing it does can reach a run.
 */
import type { Connection } from "../rpc/server.js";

export interface LogSource {
  head(): number;
  /** Raw envelopes with seq > after, ascending, at most `limit`. */
  read(after: number, limit: number): Record<string, unknown>[];
  /** Calls `listener` after each durable append to this log. Returns an unsubscribe. */
  onAppend(listener: () => void): () => void;
}

export const LOG_PUMP_HIGH_WATER_BYTES = 1024 * 1024;
const BATCH = 64;

export class LogPump {
  readonly id: number;
  readonly #connection: Connection;
  readonly #source: LogSource;
  readonly #method: string;
  readonly #highWater: number;
  #cursor: number;
  #started = false;
  #stopped = false;
  #paused = false;
  #pumping = false;
  #off: (() => void) | null = null;

  constructor(options: {
    id: number;
    connection: Connection;
    source: LogSource;
    method: string;
    afterSeq: number;
    highWaterBytes?: number;
  }) {
    this.id = options.id;
    this.#connection = options.connection;
    this.#source = options.source;
    this.#method = options.method;
    this.#cursor = Math.max(0, Math.floor(options.afterSeq));
    this.#highWater = options.highWaterBytes ?? LOG_PUMP_HIGH_WATER_BYTES;
  }

  start(): void {
    if (this.#started || this.#stopped) return;
    this.#started = true;
    this.#off = this.#source.onAppend(() => this.#pump());
    this.#pump();
  }

  stop(): void {
    this.#stopped = true;
    const off = this.#off;
    this.#off = null;
    off?.();
  }

  #pump(): void {
    if (this.#stopped || this.#pumping) return;
    if (this.#connection.isClosed) {
      this.stop();
      return;
    }
    if (this.#paused) return;
    this.#pumping = true;
    try {
      while (this.#cursor < this.#source.head()) {
        if (this.#connection.writableLength > this.#highWater) {
          this.#paused = true;
          this.#connection.onceDrain(() => {
            if (this.#stopped) return;
            this.#paused = false;
            this.#pump();
          });
          return;
        }
        const batch = this.#source.read(this.#cursor, BATCH);
        if (batch.length === 0) break;
        for (const raw of batch) {
          this.#connection.notify(this.#method, { subscription: this.id, ...raw });
          this.#cursor = raw["seq"] as number;
        }
      }
    } finally {
      this.#pumping = false;
    }
  }
}
