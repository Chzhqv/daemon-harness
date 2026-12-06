/** Ids and times of the wire protocol. A thread id is shown as "t3"; on the wire it is the number 3. */

/** A thread's number. */
export type ThreadId = number;
/** A per-thread event sequence number. Gapless, starts at 1. */
export type Seq = number;
/** A run's number within its thread. */
export type RunId = number;
/** Milliseconds since the Unix epoch. */
export type Millis = number;

const THREAD_ID_TEXT = /^t?(\d+)$/;

/** "t3" for thread 3. */
export function formatThreadId(id: ThreadId): string {
  return `t${id}`;
}

/** Accepts "t3" or "3" and returns 3. Returns null for anything else: negatives, "t", "3x", "", "t3.5". */
export function parseThreadId(text: string): ThreadId | null {
  const match = THREAD_ID_TEXT.exec(text);
  if (match === null) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) ? id : null;
}
