/** Later posts in the app: what the dialog accepts and what the strip says. `now` is always given. */
import { describe, expect, it } from "vitest";
import * as cli from "../../src/cli/board.ts";
import { checkLater, durationText, laterRow, laterSetText, localInputMs, localMinute, parseDuration, stripLabel, wakesText, type LaterFields } from "./later.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const local = (y: number, mo: number, d: number, h: number, mi: number): number => new Date(y, mo - 1, d, h, mi).getTime();
const T0 = local(2026, 12, 25, 10, 0);

describe("durations", () => {
  it("reads and writes a duration", () => {
    expect(["45s", "90m", "2h", "1d", "007m"].map(parseDuration)).toEqual([45_000, 90 * MIN, 2 * HOUR, DAY, 7 * MIN]);
    for (const text of ["", "2", "h", "0m", "1.5h", "-5m", "2w", "2 h", "2H", "1h30m", " 2h", "99999999999999999d"]) expect(parseDuration(text), text).toBeNull();
    expect([45_000, 90 * MIN, 2 * HOUR, DAY, 36 * HOUR, 7 * DAY, 1500].map(durationText)).toEqual(["45s", "90m", "2h", "1d", "36h", "7d", "1500ms"]);
  });

  it("is the CLI's rule, in both directions", () => {
    for (const text of ["45s", "90m", "2h", "1d", "007m", "60s", "24h", "1000000d", "", "2", "h", "0s", "0d", "1.5h", "-5m", "+5m", "2w", "2 h", " 2h", "2h ", "2h\n", "2H", "1h30m", "1e3s", "٣m", "104249991d", "104249992d", "99999999999999999d"]) {
      expect(parseDuration(text), JSON.stringify(text)).toBe(cli.parseDuration(text));
    }
    for (const ms of [1, 999, 1000, 1500, 45_000, MIN, 61_000, 90 * MIN, HOUR, 2 * HOUR, 36 * HOUR, DAY, 7 * DAY]) expect(durationText(ms), String(ms)).toBe(cli.durationText(ms));
  });
});

describe("times", () => {
  it("reads a datetime-local value in local time", () => {
    expect(localInputMs("2026-12-26T09:00")).toBe(local(2026, 12, 26, 9, 0));
    expect(localInputMs("2026-12-26 09:00")).toBe(local(2026, 12, 26, 9, 0));
    expect(localInputMs("2028-02-29T00:00")).toBe(local(2028, 2, 29, 0, 0));
    for (const value of ["", "T", "09:00", "2026-12-26", "2026-12-26T", "2026-12-26T9:00", "2026-12-26T09:00:00", "2026-02-30T10:00", "2026-13-01T10:00", "2026-12-26T24:00", "2026-12-26T10:60", "tomorrow"]) expect(localInputMs(value), value).toBeNull();
  });

  it("writes a time as the CLI does", () => {
    expect([T0, T0 + 59_999, local(2027, 1, 2, 3, 4)].map(localMinute)).toEqual(["2026-12-25 10:00", "2026-12-25 10:00", "2027-01-02 03:04"]);
    for (const ms of [T0, T0 + 59_999, local(2027, 1, 2, 3, 4)]) expect(localMinute(ms)).toBe(cli.localMinute(ms));
  });
});

describe("the strip and the toast", () => {
  it("labels the strip and says what was set and whom it wakes", () => {
    expect([1, 2, 50].map(stripLabel)).toEqual(["1 post set for later", "2 posts set for later", "50 posts set for later"]);
    expect(laterSetText(1, 3, local(2026, 12, 26, 9, 0), DAY)).toBe("later 3 on b1: 2026-12-26 09:00, then every 1d");
    expect(laterSetText(12, 1, T0, null)).toBe("later 1 on b12: 2026-12-25 10:00");
    expect(wakesText(["lead", "w1"])).toBe("→ @lead @w1");
    expect(wakesText([])).toBe("wakes nobody");
  });

  it("shows a later post in a row: today's as the time only, and the first line of its text", () => {
    const later = { slug: "main", body: "pull main and run the checks", wake: ["lead"], due_ms: local(2026, 12, 26, 9, 0), every_ms: DAY };
    expect(laterRow(later, T0)).toEqual({ due: "2026-12-26 09:00, then every 1d", thread: "#main", wakes: "→ @lead", text: "pull main and run the checks" });
    expect(laterRow({ slug: "general", body: "\n  first line \r\nsecond", wake: [], due_ms: local(2026, 12, 25, 23, 59), every_ms: null }, T0)).toEqual({ due: "23:59", thread: "#general", wakes: "wakes nobody", text: "first line" });
    expect(laterRow({ ...later, due_ms: local(2026, 12, 25, 12, 30), every_ms: 90 * MIN }, T0).due).toBe("12:30, then every 90m");
    // Less than a day away, but tomorrow; and the same day of another year.
    expect(laterRow({ ...later, due_ms: local(2026, 12, 26, 0, 0), every_ms: null }, T0).due).toBe("2026-12-26 00:00");
    expect(laterRow({ ...later, due_ms: local(2027, 12, 25, 12, 30), every_ms: null }, T0).due).toBe("2027-12-25 12:30");
  });
});

describe("the dialog's fields", () => {
  const check = (f: Partial<LaterFields>, now = T0) => checkLater({ first: "in", in: "", at: "", every: "", ...f }, now);
  const noDuration = "Not a duration: give a whole number above 0 with a unit, s, m, h or d, such as 90m.";
  const noTime = "Not a time: give a date and a time, such as 2026-12-26 09:00.";

  it("gives the first time and the interval", () => {
    expect(check({ in: "90m" })).toEqual({ due_ms: T0 + 90 * MIN, every_ms: null });
    expect(check({ in: " 2h ", every: " 1d " })).toEqual({ due_ms: T0 + 2 * HOUR, every_ms: DAY });
    expect(check({ first: "at", at: "2026-12-26T09:00", every: "1m" })).toEqual({ due_ms: local(2026, 12, 26, 9, 0), every_ms: MIN });
    expect(check({ in: "2h", every: "60s" })).toEqual({ due_ms: T0 + 2 * HOUR, every_ms: MIN });
    expect(check({ first: "at", at: "2026-12-25T10:00" })).toEqual({ due_ms: T0, every_ms: null });
  });

  it("reads only the chosen one of In and At", () => {
    expect(check({ in: "2h", at: "nonsense" })).toEqual({ due_ms: T0 + 2 * HOUR, every_ms: null });
    expect(check({ first: "at", in: "nonsense", at: "2026-12-26T09:00" })).toEqual({ due_ms: local(2026, 12, 26, 9, 0), every_ms: null });
  });

  it("names the field that is wrong and says why", () => {
    expect(check({})).toEqual({ field: "in", why: noDuration });
    expect(check({ in: "soon" })).toEqual({ field: "in", why: noDuration });
    expect(check({ in: "100000000d" })).toEqual({ field: "in", why: "Too far ahead." });
    expect(check({ first: "at" })).toEqual({ field: "at", why: noTime });
    expect(check({ first: "at", at: "2026-02-30T10:00" })).toEqual({ field: "at", why: noTime });
    expect(check({ first: "at", at: "2026-12-25T10:00" }, T0 + 1)).toEqual({ field: "at", why: "This time is in the past." });
    expect(check({ in: "2h", every: "daily" })).toEqual({ field: "every", why: noDuration });
    expect(check({ in: "2h", every: "59s" })).toEqual({ field: "every", why: "At least 1m." });
    // The first wrong field, from the top.
    expect(check({ in: "x", every: "y" })).toEqual({ field: "in", why: noDuration });
  });
});
