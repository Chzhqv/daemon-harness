import test from "node:test";
import assert from "node:assert/strict";
import { check, isPositiveInt } from "../../src/util/assert.mjs";

test("check throws only when the condition fails", () => {
  check(true, "no");
  assert.throws(() => check(false, "boom"), /boom/);
});

test("isPositiveInt", () => {
  assert.equal(isPositiveInt(3), true);
  assert.equal(isPositiveInt(0), false);
  assert.equal(isPositiveInt(1.5), false);
});
