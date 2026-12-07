import test from "node:test";
import assert from "node:assert/strict";
import { tierOf } from "../../src/customers/tiers.mjs";

test("tiers by spend", () => {
  assert.equal(tierOf({ spent: 0 }), "bronze");
  assert.equal(tierOf({ spent: 500 }), "silver");
  assert.equal(tierOf({ spent: 2000 }), "gold");
  assert.equal(tierOf(undefined), "bronze");
});
