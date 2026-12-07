import test from "node:test";
import assert from "node:assert/strict";
import { roundCents } from "../../src/money/round.mjs";

test("rounds to the nearest cent", () => {
  assert.equal(roundCents(0.124), 0.12);
  assert.equal(roundCents(0.126), 0.13);
  assert.equal(roundCents(10.999), 11);
});

test("leaves whole cents alone", () => {
  assert.equal(roundCents(5), 5);
  assert.equal(roundCents(2.5), 2.5);
});
