import test from "node:test";
import assert from "node:assert/strict";
import { formatDay, parseDay } from "../../src/dates/parse.mjs";

test("parses and formats a day", () => {
  assert.equal(formatDay(parseDay("2026-03-01")), "2026-03-01");
});

test("refuses what is not a real day", () => {
  assert.throws(() => parseDay("2026-02-30"), /not a real day/);
  assert.throws(() => parseDay("yesterday"), /not a day/);
});
