import { formatDay, parseDay } from "./parse.mjs";

const ONE_DAY = 24 * 60 * 60 * 1000;

/** Every day from `start` to `end`. See docs/dates.md. */
export function eachDay(start, end) {
  const from = parseDay(start);
  const to = parseDay(end);
  const days = [];
  for (let at = from; at <= to; at += ONE_DAY) days.push(formatDay(at));
  return days;
}

/** The day a millisecond timestamp falls on. */
export function dayOf(timestamp) {
  return formatDay(timestamp);
}
