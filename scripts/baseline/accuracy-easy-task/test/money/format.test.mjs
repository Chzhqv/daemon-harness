import test from "node:test";
import assert from "node:assert/strict";
import { formatMoney } from "../../src/money/format.mjs";

test("formats with the code and two decimals", () => {
  assert.equal(formatMoney(12.3), "USD 12.30");
  assert.equal(formatMoney(7, "EUR"), "EUR 7.00");
});
