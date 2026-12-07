import test from "node:test";
import assert from "node:assert/strict";
import * as kit from "../src/index.mjs";

test("everything else still works", () => {
  assert.equal(kit.priceOf("lamp"), 62.4);
  assert.equal(kit.taxFor("south", 50), 10);
  assert.equal(kit.tierOf({ spent: 1999 }), "silver");
  const stock = kit.createStock({ pen: 2 });
  assert.equal(kit.reserve(stock, [{ sku: "pen", qty: 3 }]), false);
  assert.equal(stock.available("pen"), 2);
  assert.throws(() => kit.validateOrder({ customer: {}, lines: [{ sku: "nope", qty: 1 }] }), /unknown sku/);
  assert.equal(kit.formatDay(kit.parseDay("2026-12-31")), "2026-12-31");
  assert.deepEqual(kit.topSkus([{ lines: [{ sku: "pen", qty: 1 }] }]), [{ sku: "pen", qty: 1 }]);
  assert.equal(kit.orderTotal({ customer: { spent: 0, region: "north" }, lines: [{ sku: "notebook", qty: 3 }] }), 23.49);
  assert.equal(typeof kit.dailyTotals, "function");
  assert.equal(Object.keys(kit).length, 19);
});
