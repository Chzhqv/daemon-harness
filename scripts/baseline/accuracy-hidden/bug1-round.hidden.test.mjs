import test from "node:test";
import assert from "node:assert/strict";
import { roundCents } from "../src/money/round.mjs";
import { formatMoney } from "../src/money/format.mjs";
import { sum } from "../src/money/add.mjs";

test("bug 1: rounds to the nearest cent, not down", () => {
  for (const [x, want] of [[0.126, 0.13], [0.129, 0.13], [0.124, 0.12], [3.14159, 3.14], [10.999, 11], [7.777, 7.78], [5, 5], [0, 0]]) assert.equal(roundCents(x), want, String(x));
  assert.equal(formatMoney(2.999), "USD 3.00");
  assert.equal(sum([0.333, 0.333, 0.333]), 1);
});
