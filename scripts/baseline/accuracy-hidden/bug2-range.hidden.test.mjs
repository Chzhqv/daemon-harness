import test from "node:test";
import assert from "node:assert/strict";
import { eachDay } from "../src/dates/range.mjs";
import { dailyTotals } from "../src/reports/daily.mjs";

test("bug 2: a range includes its last day", () => {
  assert.deepEqual(eachDay("2026-03-01", "2026-03-03"), ["2026-03-01", "2026-03-02", "2026-03-03"]);
  assert.deepEqual(eachDay("2026-03-05", "2026-03-05"), ["2026-03-05"]);
  assert.deepEqual(eachDay("2026-02-27", "2026-03-01"), ["2026-02-27", "2026-02-28", "2026-03-01"]);
  assert.deepEqual(eachDay("2026-03-03", "2026-03-01"), []);
  assert.equal(eachDay("2026-01-01", "2026-12-31").length, 365);
  const rows = dailyTotals([{ at: Date.parse("2026-03-02T10:00:00Z"), customer: { spent: 0 }, lines: [{ sku: "pen", qty: 2 }] }], "2026-03-01", "2026-03-02");
  assert.deepEqual(rows.map((r) => [r.day, r.orders, r.total]), [["2026-03-01", 0, 0], ["2026-03-02", 1, 5]]);
});
