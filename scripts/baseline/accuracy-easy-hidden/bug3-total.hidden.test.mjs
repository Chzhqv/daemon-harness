import test from "node:test";
import assert from "node:assert/strict";
import { orderTotal } from "../src/orders/total.mjs";
import { invoiceLines } from "../src/orders/invoice.mjs";
import { discountFor } from "../src/pricing/discount.mjs";

test("bug 3: the discount is a fraction, and the total takes it off as one", () => {
  // The contract of discountFor did not change.
  assert.equal(discountFor({ spent: 2500 }, 100), 0.1);
  assert.equal(discountFor({ spent: 600 }, 100), 0.05);
  assert.equal(discountFor({ spent: 600 }, 500), 0.07);
  assert.equal(discountFor({ spent: 0 }, 499), 0);
  assert.equal(orderTotal({ customer: { spent: 2500 }, lines: [{ sku: "bag", qty: 5 }] }), 180);
  assert.equal(orderTotal({ customer: { spent: 600 }, lines: [{ sku: "bag", qty: 5 }] }), 190);
  assert.equal(orderTotal({ customer: { spent: 2500, region: "north" }, lines: [{ sku: "bag", qty: 5 }] }), 194.4);
  assert.equal(orderTotal({ customer: { spent: 0 }, lines: [{ sku: "desk", qty: 2 }] }), 490);
  assert.equal(orderTotal({ customer: { spent: 2500, region: "south" }, lines: [{ sku: "desk", qty: 2 }] }), 528);
  assert.deepEqual(invoiceLines({ customer: { spent: 2500 }, lines: [{ sku: "bag", qty: 5 }] }), ["5 x bag: USD 200.00", "Subtotal: USD 200.00", "Discount (10%): -USD 20.00", "Total: USD 180.00"]);
});
