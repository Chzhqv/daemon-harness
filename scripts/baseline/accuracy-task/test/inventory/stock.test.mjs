import test from "node:test";
import assert from "node:assert/strict";
import { createStock } from "../../src/inventory/stock.mjs";

test("takes and puts", () => {
  const stock = createStock({ pen: 3 });
  stock.take("pen", 2);
  assert.equal(stock.available("pen"), 1);
  assert.throws(() => stock.take("pen", 2), /not enough pen/);
  stock.put("pen", 5);
  assert.equal(stock.available("pen"), 6);
});
