/**
 * Pure helpers for later posts: what the "Later…" dialog accepts and what the strip above the composer
 * says. No DOM and no clock of their own (`now` is an argument), so they are tested on their own. The
 * durations and times are the CLI's (`src/cli/board.ts`), written again here because the app's bundle
 * takes nothing from `src/`; `later.test.ts` holds the two to each other.
 */
import type { LaterInfo } from "./api.ts";

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** The daemon's shortest interval. */
const EVERY_MIN_MS = 60_000;

/** The latest time a date can hold, in ms since the epoch. */
const LAST_MS = 8_640_000_000_000_000;

/** A duration in ms: a whole number above 0 with a unit, `s`, `m`, `h` or `d` (`90m`). Null: it is none. */
export function parseDuration(text: string): number | null {
  const m = /^(\d+)([smhd])$/.exec(text);
  if (m === null) return null;
  const ms = Number(m[1]) * UNIT_MS[m[2] as keyof typeof UNIT_MS];
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/** A duration in the largest unit that holds it whole: `90m`, `1d`. */
export function durationText(ms: number): string {
  for (const unit of ["d", "h", "m", "s"] as const) if (ms % UNIT_MS[unit] === 0) return `${ms / UNIT_MS[unit]}${unit}`;
  return `${ms}ms`;
}

/**
 * The value of a `datetime-local` field ("2026-12-26T09:00") in ms since the epoch, read in local
 * time. A space may stand for the `T`: a webview without that field shows a plain text field. Null: it
 * is empty, no such time, or one that does not exist (a 30th of February, an hour that a change of the
 * clocks skips).
 */
export function localInputMs(value: string): number | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/.exec(value);
  if (m === null) return null;
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]));
  // `Date` moves a time that does not exist to another one, which then reads differently.
  return localMinute(d.getTime()) === value.replace("T", " ") ? d.getTime() : null;
}

/** A time, local and to the minute: "2026-12-26 09:00". */
export function localMinute(ms: number): string {
  const d = new Date(ms);
  const two = (n: number): string => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

const thenEvery = (everyMs: number | null): string => (everyMs !== null ? `, then every ${durationText(everyMs)}` : "");

/** What the daemon set, in the CLI's words: "later 3 on b1: 2026-12-26 09:00, then every 1d". */
export function laterSetText(board: number, later: number, dueMs: number, everyMs: number | null): string {
  return `later ${later} on b${board}: ${localMinute(dueMs)}${thenEvery(everyMs)}`;
}

/** Whom a later post wakes: "→ @lead @w1", or "wakes nobody". */
export function wakesText(wake: readonly string[]): string {
  return wake.length > 0 ? `→ ${wake.map((w) => `@${w}`).join(" ")}` : "wakes nobody";
}

/** The strip's label. */
export function stripLabel(n: number): string {
  return `${n} post${n === 1 ? "" : "s"} set for later`;
}

/** An open later post as its row shows it, part by part. */
export interface LaterRow {
  /** "2026-12-26 09:00, then every 1d"; a time of today without its date. */
  due: string;
  thread: string;
  wakes: string;
  /** The first line of its text, whole: the row's style cuts it. */
  text: string;
}

export function laterRow(l: Pick<LaterInfo, "slug" | "body" | "wake" | "due_ms" | "every_ms">, now: number): LaterRow {
  const [day, time] = localMinute(l.due_ms).split(" ") as [string, string];
  const today = localMinute(now).startsWith(`${day} `);
  return {
    due: `${today ? time : `${day} ${time}`}${thenEvery(l.every_ms)}`,
    thread: `#${l.slug}`,
    wakes: wakesText(l.wake),
    text: l.body.trim().split("\n", 1)[0]!.trimEnd(),
  };
}

/** The dialog's fields as typed; `first` says which of `in` and `at` counts. */
export interface LaterFields {
  first: "in" | "at";
  in: string;
  at: string;
  every: string;
}

/** The dialog's fields as `board.later` takes them (`every_ms` null: once), or the field that is wrong and why. */
export function checkLater(f: LaterFields, now: number): { due_ms: number; every_ms: number | null } | { field: "in" | "at" | "every"; why: string } {
  const noDuration = "Not a duration: give a whole number above 0 with a unit, s, m, h or d, such as 90m.";
  let due: number;
  if (f.first === "in") {
    const ms = parseDuration(f.in.trim());
    if (ms === null) return { field: "in", why: noDuration };
    due = now + ms;
    if (due > LAST_MS) return { field: "in", why: "Too far ahead." };
  } else {
    const at = localInputMs(f.at.trim());
    if (at === null) return { field: "at", why: "Not a time: give a date and a time, such as 2026-12-26 09:00." };
    if (at < now) return { field: "at", why: "This time is in the past." };
    due = at;
  }
  if (f.every.trim() === "") return { due_ms: due, every_ms: null };
  const every = parseDuration(f.every.trim());
  if (every === null) return { field: "every", why: noDuration };
  if (every < EVERY_MIN_MS) return { field: "every", why: "At least 1m." };
  return { due_ms: due, every_ms: every };
}
