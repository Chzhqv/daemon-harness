import test from "node:test";
import assert from "node:assert/strict";
import * as kit from "../src/index.mjs";
import { savings } from "../src/orders/savings.mjs";

const bags = (qty) => [{ sku: "bag", qty }];

test("w3: savings is the money the customer's discount took off", () => {
  assert.equal(savings({ customer: { spent: 2500 }, lines: bags(5) }), 20);
  assert.equal(savings({ customer: { spent: 600 }, lines: bags(5) }), 10);
  assert.equal(savings({ customer: { spent: 0 }, lines: bags(5) }), 0);
  // Orders of 500 or more get 0.02 on top: docs/pricing.md.
  assert.equal(savings({ customer: { spent: 2500 }, lines: [{ sku: "desk", qty: 3 }] }), 90);
  assert.equal(savings({ customer: { spent: 600 }, lines: [{ sku: "desk", qty: 2 }] }), 35);
  assert.equal(savings({ customer: { spent: 0 }, lines: [{ sku: "desk", qty: 2 }] }), 10);
  assert.equal(savings({ customer: { spent: 2500 }, lines: [{ sku: "lamp", qty: 1 }] }), 6.24);
  assert.equal(savings({ customer: { spent: 600 }, lines: [{ sku: "notebook", qty: 1 }] }), 0.36);
  assert.equal(kit.savings, savings);
});
