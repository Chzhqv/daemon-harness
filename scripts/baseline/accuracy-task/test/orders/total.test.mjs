import test from "node:test";
import assert from "node:assert/strict";
import { orderTotal } from "../../src/orders/total.mjs";

test("a bronze customer pays the subtotal", () => {
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: [{ sku: "bag", qty: 1 }] }), 40);
});

test("a gold customer gets ten percent off", () => {
  assert.equal(orderTotal({ customer: { spent: 2500 }, lines: [{ sku: "bag", qty: 5 }] }), 180);
});
