import test from "node:test";
import assert from "node:assert/strict";
import { dayOf, eachDay } from "../../src/dates/range.mjs";

test("lists the days of a range", () => {
  assert.deepEqual(eachDay("2026-03-01", "2026-03-03"), ["2026-03-01", "2026-03-02", "2026-03-03"]);
});

test("an end before the start gives no days", () => {
  assert.deepEqual(eachDay("2026-03-03", "2026-03-01"), []);
});

test("dayOf gives the UTC day", () => {
  assert.equal(dayOf(Date.UTC(2026, 2, 1, 23, 59)), "2026-03-01");
});
