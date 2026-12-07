import test from "node:test";
import assert from "node:assert/strict";
import { topSkus } from "../../src/reports/top.mjs";

test("ranks skus by quantity, ties by name", () => {
  const orders = [{ lines: [{ sku: "pen", qty: 3 }, { sku: "bag", qty: 1 }] }, { lines: [{ sku: "lamp", qty: 3 }] }];
  assert.deepEqual(topSkus(orders, 2), [{ sku: "lamp", qty: 3 }, { sku: "pen", qty: 3 }]);
});
