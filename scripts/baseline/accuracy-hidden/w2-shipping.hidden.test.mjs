import test from "node:test";
import assert from "node:assert/strict";
import * as kit from "../src/index.mjs";
import { orderTotal, shippingCost } from "../src/orders/total.mjs";

const bags = (qty) => [{ sku: "bag", qty }];

test("w2: shipping is added after tax, and standard is free from 100 of goods", () => {
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1), shipping: "standard" }), 46);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1), shipping: "express" }), 55);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(3), shipping: "standard" }), 120);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(3), shipping: "express" }), 135);
  assert.equal(orderTotal({ customer: { spent: 0, region: "north" }, lines: bags(1), shipping: "standard" }), 49.2);
  // 102.40 of goods, 92.16 after the gold discount: under 100, so shipping is charged.
  assert.equal(orderTotal({ customer: { spent: 2500 }, lines: [{ sku: "lamp", qty: 1 }, { sku: "bag", qty: 1 }], shipping: "standard" }), 98.16);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: bags(1) }), 40);
  assert.equal(shippingCost({ customer: { spent: 0 }, lines: bags(1), shipping: "express" }), 15);
  assert.equal(shippingCost({ customer: { spent: 0 }, lines: bags(3), shipping: "standard" }), 0);
  assert.equal(kit.shippingCost, shippingCost);
  assert.throws(() => orderTotal({ customer: { spent: 0 }, lines: bags(1), shipping: "drone" }), /unknown shipping: drone/);
});
