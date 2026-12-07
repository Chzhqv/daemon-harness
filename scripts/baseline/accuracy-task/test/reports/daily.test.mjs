import test from "node:test";
import assert from "node:assert/strict";
import { dailyTotals } from "../../src/reports/daily.mjs";

const at = (day, hour) => Date.parse(`${day}T${String(hour).padStart(2, "0")}:00:00Z`);

test("totals each day of the range, quiet days included", () => {
  const customer = { spent: 0 };
  const orders = [
    { at: at("2026-03-01", 9), customer, lines: [{ sku: "bag", qty: 1 }] },
    { at: at("2026-03-01", 17), customer, lines: [{ sku: "pen", qty: 2 }] },
    { at: at("2026-03-03", 8), customer, lines: [{ sku: "desk", qty: 1 }] },
  ];
  assert.deepEqual(dailyTotals(orders, "2026-03-01", "2026-03-03"), [
    { day: "2026-03-01", total: 45, orders: 2 },
    { day: "2026-03-02", total: 0, orders: 0 },
    { day: "2026-03-03", total: 250, orders: 1 },
  ]);
});
