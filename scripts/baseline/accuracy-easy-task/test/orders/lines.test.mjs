import test from "node:test";
import assert from "node:assert/strict";
import { lineTotal, subtotal } from "../../src/orders/lines.mjs";

test("prices lines and adds them", () => {
  assert.equal(lineTotal({ sku: "bag", qty: 2 }), 80);
  assert.equal(subtotal([{ sku: "bag", qty: 2 }, { sku: "pen", qty: 4 }]), 90);
});
