/**
 * Members on hold after a usage limit. Such a member keeps its unread posts (its cursor did not move)
 * but runs again only for a wake after the seq it was held at, or once its hold's time has come. A hold
 * is read from the trace's last `run_settled` the first time it is needed, so it lasts across a restart.
 */
import type { BoardSeq, Handle, TraceEnvelope } from "../proto/board.js";

/** A member held at a usage limit runs again this long after the limit resets, so that it does not meet the same limit. */
export const LIMIT_RESUME_MARGIN_MS = 60_000;

/** A member's hold: only a wake after seq `through` runs it, or the time `until` (ms on the wall clock; null: no time). */
export interface Hold {
  through: BoardSeq;
  until: number | null;
}
const NO_HOLD: Readonly<Hold> = { through: 0, until: null };

export class Holds {
  readonly #held = new Map<Handle, Readonly<Hold>>();
  readonly #trace: (handle: Handle) => readonly TraceEnvelope[];

  constructor(trace: (handle: Handle) => readonly TraceEnvelope[]) {
    this.#trace = trace;
  }

  /** The hold `handle` is on, `NO_HOLD` when it is on none or the hold's time has come. */
  #get(handle: Handle): Readonly<Hold> {
    let held = this.#held.get(handle);
    if (held === undefined) {
      held = NO_HOLD;
      for (const { event: e } of this.#trace(handle)) {
        if (e.type === "run_settled") held = e.held_through !== undefined ? { through: e.held_through, until: e.held_until ?? null } : NO_HOLD;
      }
      this.#held.set(handle, held);
    }
    return held.until !== null && Date.now() >= held.until ? NO_HOLD : held;
  }

  /** The board seq `handle` is held at, or 0. */
  through(handle: Handle): BoardSeq {
    return this.#get(handle).through;
  }

  /** When `handle`, on hold, runs again by itself (ms); null: it is not on hold, or only a wake runs it. */
  resumesAt(handle: Handle): number | null {
    return this.#get(handle).until;
  }

  set(handle: Handle, hold: Hold): void {
    this.#held.set(handle, hold);
  }

  /** Ends the hold `handle` is on, if any: a run of it starts. */
  drop(handle: Handle): void {
    this.#held.set(handle, NO_HOLD);
  }

  /**
   * When the first timed hold of `handles` ends (Infinity: none is ahead). `lapsed`: a hold's time has
   * come, maybe since the board last looked for work, so it must look again, for no timer is left to
   * do it. Such a hold is dropped, so it is told once.
   */
  next(handles: Iterable<Handle>): { at: number; lapsed: boolean } {
    let at = Infinity;
    let lapsed = false;
    for (const h of handles) {
      const until = this.#held.get(h)?.until ?? null;
      if (until === null) continue;
      if (Date.now() < until) at = Math.min(at, until);
      else {
        this.drop(h);
        lapsed = true;
      }
    }
    return { at, lapsed };
  }
}
