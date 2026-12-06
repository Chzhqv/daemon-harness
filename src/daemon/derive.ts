/**
 * Everything the daemon knows about a thread's state, computed from its event log (SPEC section 8).
 * The log is the only source of truth: there is no second copy that could disagree after a crash.
 */
import {
  addUsage,
  emptyUsage,
  usageContext,
  type Envelope,
  type SettleReason,
  type ThreadStatus,
  type Usage,
} from "../proto/events.js";

export interface DerivedState {
  /** The last `status` event; idle when there is none. */
  status: ThreadStatus;
  /** Highest run number seen plus one; 1 when there is none. Runs continue across restarts. */
  nextRun: number;
  /** A run_started with no matching run_settled. */
  openRun: number | null;
  lastSettled: SettleReason | null;
  /** Summed over every assistant_message. */
  usage: Usage;
  /** usageContext of the newest assistant_message's usage, 0 if none. */
  context: number;
  /** That usage's input, 0 if none. */
  fresh: number;
  /** at_ms of the last event. */
  updatedMs: number | null;
  /** Ids of tool calls of the LAST assistant_message with no tool_result, in call order. */
  unansweredCalls: string[];
}

/** Folds envelopes into a DerivedState one at a time, so a caller can keep the answer current cheaply. */
export class StateTracker {
  #status: ThreadStatus = { state: "idle" };
  #highestRun = 0;
  #openRun: number | null = null;
  #lastSettled: SettleReason | null = null;
  #usage: Usage = emptyUsage();
  #context = 0;
  #fresh = 0;
  #updatedMs: number | null = null;
  #calls: string[] = [];
  #answered = new Set<string>();

  push(envelope: Envelope): void {
    this.#updatedMs = envelope.at_ms;
    const event = envelope.event;
    switch (event.type) {
      case "status":
        this.#status = event.status;
        if (event.status.state === "running" || event.status.state === "slot") this.#see(event.status.run);
        break;
      case "run_started":
        this.#see(event.run);
        this.#openRun = event.run;
        break;
      case "run_settled":
        this.#see(event.run);
        if (this.#openRun === event.run) this.#openRun = null;
        this.#lastSettled = event.reason;
        break;
      case "assistant_message":
        this.#see(event.run);
        this.#usage = addUsage(this.#usage, event.usage);
        this.#context = usageContext(event.usage);
        this.#fresh = event.usage.input;
        this.#calls = [];
        this.#answered = new Set();
        for (const part of event.content) if (part.type === "tool_call") this.#calls.push(part.id);
        break;
      case "tool_result":
        this.#answered.add(event.call_id);
        break;
      case "user_message":
        break;
    }
  }

  #see(run: number): void {
    if (run > this.#highestRun) this.#highestRun = run;
  }

  state(): DerivedState {
    return {
      status: this.#status,
      nextRun: this.#highestRun + 1,
      openRun: this.#openRun,
      lastSettled: this.#lastSettled,
      usage: { ...this.#usage },
      context: this.#context,
      fresh: this.#fresh,
      updatedMs: this.#updatedMs,
      unansweredCalls: this.#calls.filter((id) => !this.#answered.has(id)),
    };
  }
}

export function deriveState(envelopes: readonly Envelope[]): DerivedState {
  const tracker = new StateTracker();
  for (const envelope of envelopes) tracker.push(envelope);
  return tracker.state();
}
