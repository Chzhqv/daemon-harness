import test from "node:test";
import assert from "node:assert/strict";
import { orderTotal } from "../src/orders/total.mjs";

const bags = (qty) => [{ sku: "bag", qty }];

test("together: free shipping is judged on the goods after the coupon", () => {
  // 120 of goods, 90 after the coupon: under 100, so standard shipping is charged.
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(3), coupon: 30, shipping: "standard" }), 96);
  assert.equal(orderTotal({ customer: { spent: 0, region: "north" }, lines: bags(3), coupon: 30, shipping: "standard" }), 103.2);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(3), coupon: 15, shipping: "standard" }), 105);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(3), coupon: 30, shipping: "express" }), 105);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1), coupon: 50, shipping: "standard" }), 6);
});
