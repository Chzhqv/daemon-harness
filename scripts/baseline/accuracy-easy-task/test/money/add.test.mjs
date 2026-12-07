import test from "node:test";
import assert from "node:assert/strict";
import { sum } from "../../src/money/add.mjs";

test("adds and rounds once", () => {
  assert.equal(sum([0.1, 0.2]), 0.3);
  assert.equal(sum([]), 0);
  assert.equal(sum([1.25, 2.5, 3]), 6.75);
});
