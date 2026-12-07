import test from "node:test";
import assert from "node:assert/strict";
import { orderTotal } from "../src/orders/total.mjs";

const bags = (qty) => [{ sku: "bag", qty }];

test("w1: a coupon comes off after the discount and before tax, never below zero", () => {
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(3), coupon: 15 }), 105);
  assert.equal(orderTotal({ customer: { spent: 2500 }, lines: bags(5), coupon: 15 }), 165);
  assert.equal(orderTotal({ customer: { spent: 2500, region: "north" }, lines: bags(5), coupon: 15 }), 178.2);
  assert.equal(orderTotal({ customer: { spent: 0, region: "south" }, lines: bags(1), coupon: 10 }), 36);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1), coupon: 50 }), 0);
  assert.equal(orderTotal({ customer: { spent: 0, region: "north" }, lines: bags(1), coupon: 50 }), 0);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1), coupon: 0 }), 40);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1) }), 40);
});
