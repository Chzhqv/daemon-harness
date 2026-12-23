/**
 * The cap on runs at once, over every board (`[limits] max_runs`). A member that finds no slot free
 * waits in one queue for the whole daemon, first come first served, with its posts unread in the
 * board's log: nothing of the queue is stored, and after a restart each board asks again.
 */
import type { BoardId, Handle } from "../proto/board.js";

export interface RunSlotsDeps {
  /** The most runs at once, read at each ask; undefined: no cap. */
  max: () => number | undefined;
  /** Members in a run now, over every board. */
  running: () => number;
  /** Has a board look for work again. */
  schedule: (board: BoardId) => void;
}

export class RunSlots {
  readonly #deps: RunSlotsDeps;
  #queue: { board: BoardId; handle: Handle }[] = [];

  constructor(deps: RunSlotsDeps) {
    this.#deps = deps;
  }

  /** Members waiting for a slot. */
  get waiting(): number {
    return this.#queue.length;
  }

  /** Whether `handle` waits for a slot: it was ready to run already, and is not made to wait for more posts again. */
  waits(board: BoardId, handle: Handle): boolean {
    return this.#queue.some((q) => q.board === board && q.handle === handle);
  }

  /** True when `handle`'s run may start now; the caller starts it at once. Otherwise it is queued. */
  take(board: BoardId, handle: Handle): boolean {
    const at = this.#queue.findIndex((q) => q.board === board && q.handle === handle);
    const max = this.#deps.max();
    // Those ahead of it in the queue have the first claim on the free slots.
    const ahead = at < 0 ? this.#queue.length : at;
    if (max === undefined || ahead < max - this.#deps.running()) {
      if (at >= 0) this.#queue.splice(at, 1);
      return true;
    }
    if (at < 0) this.#queue.push({ board, handle });
    return false;
  }

  /** After `board` looked for work: only `handles` of its members still wait. Those behind the ones dropped may run now. */
  keep(board: BoardId, handles: readonly Handle[]): void {
    const before = this.#queue.length;
    this.#queue = this.#queue.filter((q) => q.board !== board || handles.includes(q.handle));
    if (this.#queue.length < before) this.freed();
  }

  /** A run has ended, or the cap may have changed: every board with a member in the queue looks again, in the queue's order. */
  freed(): void {
    for (const board of new Set(this.#queue.map((q) => q.board))) this.#deps.schedule(board);
  }
}
