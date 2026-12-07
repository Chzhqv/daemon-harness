import test from "node:test";
import assert from "node:assert/strict";
import { regions, taxFor } from "../../src/pricing/tax.mjs";

test("taxes by region", () => {
  assert.equal(taxFor("none", 100), 0);
  assert.equal(taxFor("north", 100), 8);
  assert.deepEqual(regions(), ["none", "north", "south"]);
  assert.throws(() => taxFor("moon", 1), /unknown region/);
});
