import test from "node:test";
import assert from "node:assert/strict";
import { discountFor } from "../../src/pricing/discount.mjs";

test("gives each tier its share", () => {
  assert.equal(discountFor({ spent: 0 }, 100), 0);
  assert.equal(discountFor({ spent: 600 }, 100), 0.05);
  assert.equal(discountFor({ spent: 2500 }, 100), 0.1);
});
