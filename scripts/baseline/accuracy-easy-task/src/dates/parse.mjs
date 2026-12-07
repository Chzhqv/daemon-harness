import { check } from "../util/assert.mjs";

const DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

/** The UTC midnight of a `YYYY-MM-DD` day, in milliseconds. Throws on anything else. */
export function parseDay(day) {
  const m = DAY.exec(String(day));
  check(m !== null, `not a day: ${day}`);
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  check(formatDay(ms) === day, `not a real day: ${day}`);
  return ms;
}

/** The `YYYY-MM-DD` day of a UTC timestamp. */
export function formatDay(ms) {
  return new Date(ms).toISOString().slice(0, 10);
}
