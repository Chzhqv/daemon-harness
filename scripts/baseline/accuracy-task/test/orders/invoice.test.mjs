import test from "node:test";
import assert from "node:assert/strict";
import { invoiceLines } from "../../src/orders/invoice.mjs";

test("lists lines, subtotal and total", () => {
  const lines = invoiceLines({ customer: { spent: 0 }, lines: [{ sku: "notebook", qty: 2 }, { sku: "pen", qty: 2 }] });
  assert.deepEqual(lines, ["2 x notebook: USD 14.50", "2 x pen: USD 5.00", "Subtotal: USD 19.50", "Total: USD 19.50"]);
});
