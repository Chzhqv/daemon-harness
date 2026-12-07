import test from "node:test";
import assert from "node:assert/strict";
import { reserve } from "../../src/inventory/reserve.mjs";
import { createStock } from "../../src/inventory/stock.mjs";

test("takes every line or none", () => {
  const stock = createStock({ pen: 3, bag: 1 });
  assert.equal(reserve(stock, [{ sku: "pen", qty: 2 }, { sku: "bag", qty: 2 }]), false);
  assert.equal(stock.available("pen"), 3);
  assert.equal(reserve(stock, [{ sku: "pen", qty: 2 }, { sku: "bag", qty: 1 }]), true);
  assert.equal(stock.available("bag"), 0);
});
