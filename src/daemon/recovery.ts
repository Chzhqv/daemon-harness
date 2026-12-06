/**
 * Crash recovery of one thread (SPEC section 8, "Recovery"). Everything is derived from the log, so a
 * crash during recovery is harmless: running it again finds what is still missing and does the rest.
 */
import { INTERRUPTED_TEXT } from "../agent/context.js";
import { isBusy } from "../proto/events.js";
import type { EventLog } from "../store/event-log.js";
import { deriveState } from "./derive.js";

export interface RecoveryResult {
  /** The run that was closed, or null when no run was open. */
  interrupted: number | null;
  /** How many events were appended. */
  appended: number;
}

export function recoverThread(log: EventLog): RecoveryResult {
  const state = deriveState(log.envelopes());
  let appended = 0;

  if (state.openRun !== null) {
    const run = state.openRun;
    for (const callId of state.unansweredCalls) {
      log.append({
        type: "tool_result",
        call_id: callId,
        cell: 0,
        content: [{ type: "text", text: INTERRUPTED_TEXT }],
        is_error: true,
        ms: 0,
      });
      appended += 1;
    }
    log.append({ type: "run_settled", run, reason: "interrupted" });
    log.append({ type: "status", status: { state: "interrupted" } });
    return { interrupted: run, appended: appended + 2 };
  }

  if (isBusy(state.status)) {
    const finished = state.lastSettled === "done" || state.lastSettled === "error";
    log.append({ type: "status", status: { state: finished ? "idle" : "interrupted" } });
    appended += 1;
  }
  return { interrupted: null, appended };
}
