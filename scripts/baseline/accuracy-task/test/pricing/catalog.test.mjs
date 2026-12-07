import test from "node:test";
import assert from "node:assert/strict";
import { priceOf, skus } from "../../src/pricing/catalog.mjs";

test("knows its prices", () => {
  assert.equal(priceOf("pen"), 2.5);
  assert.equal(skus().length, 5);
  assert.throws(() => priceOf("yacht"), /unknown sku/);
});
