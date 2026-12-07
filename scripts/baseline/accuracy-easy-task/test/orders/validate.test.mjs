import test from "node:test";
import assert from "node:assert/strict";
import { validateOrder } from "../../src/orders/validate.mjs";

test("accepts a good order and refuses bad ones", () => {
  const customer = { spent: 0 };
  assert.ok(validateOrder({ customer, lines: [{ sku: "pen", qty: 1 }] }));
  assert.throws(() => validateOrder({ customer, lines: [] }), /at least one line/);
  assert.throws(() => validateOrder({ customer, lines: [{ sku: "pen", qty: 0 }] }), /bad quantity/);
  assert.throws(() => validateOrder({ lines: [{ sku: "pen", qty: 1 }] }), /needs a customer/);
});
